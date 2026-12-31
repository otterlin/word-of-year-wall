/**
 * 共用設定、Google Apps Script API 串接、本機即時同步 (BroadcastChannel) 與示範資料
 */
(function (global) {
  const STORAGE_KEY_CONFIG = 'woy_wall_config_v1';
  const STORAGE_KEY_LOCAL_ENTRIES = 'woy_wall_local_entries_v1';
  const CHANNEL_NAME = 'woy_wall_live_channel_v1';

  const DEFAULT_CONFIG = {
    gasUrl: 'https://script.google.com/macros/s/AKfycbwiXNcpEIaACJju-64ODDpk1scDBn_83E151cRu0PoFQ1FTr8UYLea760846V_wFzSWCg/exec',
    room: '801',
    lastSingleRoom: '801',
    geminiApiKey: '',
    enginePreference: 'auto', // 'auto' | 'gemini' | 'tesseract'
    maxChars: 0, // 0 = 自動（單字、2字、3字以上成語短詞皆完整辨識）, 1 = 強制單字
    wallTitle: '年度代表字文字牆',
    theme: 'paper', // 'paper' | 'neon' | 'festival'
    charLenFilter: 'all', // 'all' | '1' | '2' | '2+' | '3+'
    pollIntervalMs: 3500,
    teacherPin: '1234',
    rapidMode: false
  };

  let broadcastChannel = null;
  try {
    if ('BroadcastChannel' in global) {
      broadcastChannel = new BroadcastChannel(CHANNEL_NAME);
    }
  } catch (_) {
    broadcastChannel = null;
  }

  function sanitizeWord(raw) {
    let s = String(raw || '').trim();
    s = s.replace(/[\s「」『』《》〈〉【】()（）\[\]'".,。，、！？!?:：;；~～\-_]/g, '');
    if (s.length > 20) s = s.slice(0, 20);
    return s;
  }

  function isPublicViewMode() {
    const params = new URLSearchParams(global.location.search);
    const v = String(params.get('view') || '').toLowerCase();
    return v === 'public' || v === 'readonly' || params.get('public') === '1';
  }

  function loadConfig() {
    let saved = {};
    try {
      const raw = localStorage.getItem(STORAGE_KEY_CONFIG);
      if (raw) saved = JSON.parse(raw);
    } catch (_) {
      saved = {};
    }

    const cfg = Object.assign({}, DEFAULT_CONFIG, saved);
    const publicMode = isPublicViewMode();

    // 一次性平滑升級：保留使用者已填的 API Key 與設定，自動套用多字模式與雲端預設 GAS 網址
    let needSave = false;
    if (!saved._migratedMultiCharV2) {
      cfg.maxChars = 0;
      cfg._migratedMultiCharV2 = true;
      needSave = true;
    }
    if (!saved._migratedDefaultGasV3) {
      if (!saved.gasUrl) {
        cfg.gasUrl = DEFAULT_CONFIG.gasUrl;
      }
      cfg._migratedDefaultGasV3 = true;
      needSave = true;
    }

    // 支援網址參數自動綁定：?gas=...&room=...&title=...&maxChars=...&theme=...&filter=...
    const params = new URLSearchParams(global.location.search);
    if (params.has('gas')) {
      cfg.gasUrl = params.get('gas').trim();
      needSave = true;
    }
    if (params.has('room') && params.get('room').trim()) {
      cfg.room = params.get('room').trim();
      needSave = true;
    }
    if (params.has('title') && params.get('title').trim()) {
      cfg.wallTitle = params.get('title').trim();
      needSave = true;
    }
    if (params.has('theme') && ['paper', 'neon', 'festival'].includes(params.get('theme').trim())) {
      cfg.theme = params.get('theme').trim();
      needSave = true;
    }
    if (params.has('filter') && ['all', '1', '2', '2+', '3+'].includes(params.get('filter').trim())) {
      cfg.charLenFilter = params.get('filter').trim();
      needSave = true;
    }
    if (params.has('maxChars')) {
      const mc = Number(params.get('maxChars'));
      if (mc === 0 || mc === 1) {
        cfg.maxChars = mc;
        needSave = true;
      }
    }

    // 公開分享唯讀模式不覆蓋本機教師原本儲存的設定
    if (needSave && !publicMode) {
      saveConfig(cfg);
    }
    return cfg;
  }

  function saveConfig(partial) {
    const current = (() => {
      try {
        return JSON.parse(localStorage.getItem(STORAGE_KEY_CONFIG) || '{}');
      } catch (_) {
        return {};
      }
    })();
    const next = Object.assign({}, DEFAULT_CONFIG, current, partial);
    try {
      localStorage.setItem(STORAGE_KEY_CONFIG, JSON.stringify(next));
    } catch (_) {}
    return next;
  }

  function isCloudMode(cfg) {
    const url = (cfg && cfg.gasUrl ? cfg.gasUrl : '').trim();
    return /^https:\/\/script\.google\.com\/macros\/s\/.+\/exec/i.test(url) || /^https?:\/\/.+/i.test(url);
  }

  /**
   * 呼叫 Google Apps Script POST（使用 text/plain 避開 CORS preflight）
   */
  async function postGas(gasUrl, payload) {
    const res = await fetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      redirect: 'follow'
    });
    if (!res.ok) {
      throw new Error('伺服器回應錯誤 HTTP ' + res.status);
    }
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch (_) {
      throw new Error('後端回傳格式非 JSON，請確認 Apps Script 部署權限為「所有人」');
    }
  }

  async function getGas(gasUrl, queryObj) {
    const u = new URL(gasUrl);
    Object.keys(queryObj || {}).forEach((k) => {
      if (queryObj[k] !== undefined && queryObj[k] !== null) {
        u.searchParams.set(k, String(queryObj[k]));
      }
    });
    u.searchParams.set('_t', String(Date.now()));
    const res = await fetch(u.toString(), { method: 'GET', redirect: 'follow' });
    if (!res.ok) {
      throw new Error('無法讀取後端資料 HTTP ' + res.status);
    }
    return res.json();
  }

  // ========= 本機模式資料存取 =========
  function getLocalEntries() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_LOCAL_ENTRIES);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  }

  function setLocalEntries(entries) {
    try {
      localStorage.setItem(STORAGE_KEY_LOCAL_ENTRIES, JSON.stringify(entries));
    } catch (_) {}
    notifyLocalUpdate();
  }

  function notifyLocalUpdate() {
    if (broadcastChannel) {
      try {
        broadcastChannel.postMessage({ type: 'entries_updated', ts: Date.now() });
      } catch (_) {}
    }
  }

  function onLocalUpdate(callback) {
    if (broadcastChannel) {
      broadcastChannel.onmessage = (ev) => {
        if (ev && ev.data && ev.data.type === 'entries_updated') {
          callback();
        }
      };
    }
    global.addEventListener('storage', (ev) => {
      if (ev.key === STORAGE_KEY_LOCAL_ENTRIES) {
        callback();
      }
    });
  }

  function aggregateLocal(roomFilter) {
    const all = getLocalEntries().filter((e) => e.status !== 'deleted' && e.word);
    const roomSet = new Set();
    const filtered = [];
    const wordMap = {};

    all.forEach((e) => {
      const r = String(e.room || '801').trim();
      roomSet.add(r);
      if (roomFilter && roomFilter.toUpperCase() !== 'ALL' && r !== roomFilter) return;
      filtered.push(e);
      if (!wordMap[e.word]) {
        wordMap[e.word] = {
          word: e.word,
          count: 0,
          lastTimestamp: e.timestamp || '',
          entries: []
        };
      }
      wordMap[e.word].count += 1;
      if ((e.timestamp || '') > wordMap[e.word].lastTimestamp) {
        wordMap[e.word].lastTimestamp = e.timestamp || '';
      }
      wordMap[e.word].entries.push({
        id: e.id,
        student: e.student || '',
        reason: e.reason || '',
        timestamp: e.timestamp || '',
        room: r
      });
    });

    const words = Object.values(wordMap).sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return b.lastTimestamp > a.lastTimestamp ? 1 : -1;
    });

    return {
      ok: true,
      mode: 'local',
      room: roomFilter || 'ALL',
      totalSubmissions: filtered.length,
      uniqueWords: words.length,
      words,
      entries: filtered.slice().reverse(),
      rooms: Array.from(roomSet).sort(),
      serverTime: new Date().toISOString()
    };
  }

  // ========= 統一資料介面（雲端 GAS 或本機自動切換） =========
  async function fetchWallData(cfg) {
    if (isCloudMode(cfg)) {
      const data = await getGas(cfg.gasUrl, { action: 'list', room: cfg.room });
      if (!data.ok) throw new Error(data.error || '讀取雲端資料失敗');
      data.mode = 'cloud';
      return data;
    }
    return aggregateLocal(cfg.room);
  }

  async function submitWord(cfg, payload) {
    const word = sanitizeWord(payload.word);
    if (!word) throw new Error('請輸入或辨識至少一個字');

    const record = {
      action: 'submit',
      room: (payload.room || cfg.room || '801').trim(),
      word,
      student: String(payload.student || '').trim(),
      reason: String(payload.reason || '').trim(),
      engine: String(payload.engine || 'manual').trim()
    };

    if (isCloudMode(cfg)) {
      const res = await postGas(cfg.gasUrl, record);
      if (!res.ok) throw new Error(res.error || '上傳失敗');
      return res;
    }

    const entries = getLocalEntries();
    const id = 'L' + Date.now() + '-' + Math.floor(Math.random() * 1000);
    const ts = new Date().toISOString();
    entries.push({
      id,
      timestamp: ts,
      room: record.room,
      word: record.word,
      student: record.student,
      reason: record.reason,
      engine: record.engine,
      status: 'active'
    });
    setLocalEntries(entries);
    return { ok: true, id, word: record.word, room: record.room, timestamp: ts, mode: 'local' };
  }

  /**
   * 整批上傳多筆代表字（優先呼叫 GAS batch_submit；若舊版後端不支援則自動逐筆相容上傳）
   */
  async function submitBatchWords(cfg, items, onProgress) {
    const cleanItems = (items || [])
      .map((it) => ({
        word: sanitizeWord(it.word),
        room: (it.room || cfg.room || '801').trim(),
        student: String(it.student || '').trim(),
        reason: String(it.reason || '').trim(),
        engine: String(it.engine || 'pdf-batch').trim()
      }))
      .filter((it) => Boolean(it.word));

    if (cleanItems.length === 0) {
      throw new Error('沒有勾選任何有效的年度代表字');
    }

    if (isCloudMode(cfg)) {
      if (onProgress) onProgress(`正在整批寫入雲端試算表（共 ${cleanItems.length} 筆）…`);
      try {
        const res = await postGas(cfg.gasUrl, {
          action: 'batch_submit',
          room: cfg.room || '801',
          items: cleanItems
        });
        if (res && res.ok) {
          return { ok: true, inserted: res.inserted || cleanItems.length, mode: 'cloud-batch' };
        }
        // 若舊版 GAS 尚未更新 batch_submit，自動降級為逐筆上傳
        if (res && String(res.error || '').includes('不支援')) {
          let done = 0;
          for (const it of cleanItems) {
            if (onProgress) onProgress(`正在上傳至雲端（${done + 1} / ${cleanItems.length}）…`);
            await postGas(cfg.gasUrl, Object.assign({ action: 'submit' }, it));
            done++;
          }
          return { ok: true, inserted: done, mode: 'cloud-sequential' };
        }
        throw new Error((res && res.error) || '整批上傳失敗');
      } catch (err) {
        throw err;
      }
    }

    // 本機模式一次寫入
    const entries = getLocalEntries();
    const now = Date.now();
    cleanItems.forEach((it, idx) => {
      entries.push({
        id: 'LB' + now + '-' + idx + '-' + Math.floor(Math.random() * 1000),
        timestamp: new Date(now + idx).toISOString(),
        room: it.room,
        word: it.word,
        student: it.student,
        reason: it.reason,
        engine: it.engine,
        status: 'active'
      });
    });
    setLocalEntries(entries);
    return { ok: true, inserted: cleanItems.length, mode: 'local-batch' };
  }

  async function deleteEntry(cfg, id, pin) {
    if (isCloudMode(cfg)) {
      const res = await postGas(cfg.gasUrl, { action: 'delete', id, pin });
      if (!res.ok) throw new Error(res.error || '刪除失敗');
      return res;
    }
    const entries = getLocalEntries().map((e) => (e.id === id ? Object.assign({}, e, { status: 'deleted' }) : e));
    setLocalEntries(entries);
    return { ok: true, deletedId: id };
  }

  async function mergeWords(cfg, fromWord, toWord, pin) {
    const f = sanitizeWord(fromWord);
    const t = sanitizeWord(toWord);
    if (!f || !t || f === t) throw new Error('請輸入有效的來源字與合併目標字');

    if (isCloudMode(cfg)) {
      const res = await postGas(cfg.gasUrl, {
        action: 'merge',
        fromWord: f,
        toWord: t,
        room: cfg.room,
        pin
      });
      if (!res.ok) throw new Error(res.error || '合併失敗');
      return res;
    }

    let updated = 0;
    const entries = getLocalEntries().map((e) => {
      if (e.status === 'deleted') return e;
      if (cfg.room && cfg.room.toUpperCase() !== 'ALL' && e.room !== cfg.room) return e;
      if (e.word === f) {
        updated++;
        return Object.assign({}, e, { word: t });
      }
      return e;
    });
    setLocalEntries(entries);
    return { ok: true, updated };
  }

  async function clearRoom(cfg, pin) {
    if (isCloudMode(cfg)) {
      const res = await postGas(cfg.gasUrl, { action: 'clear', room: cfg.room, pin });
      if (!res.ok) throw new Error(res.error || '清空失敗');
      return res;
    }
    const entries = getLocalEntries().map((e) => {
      if (!cfg.room || cfg.room.toUpperCase() === 'ALL' || e.room === cfg.room) {
        return Object.assign({}, e, { status: 'deleted' });
      }
      return e;
    });
    setLocalEntries(entries);
    return { ok: true };
  }

  async function pingGas(gasUrl) {
    return getGas(gasUrl, { action: 'ping' });
  }

  /**
   * 載入一組真實感十足的國中／高中班級示範資料（僅寫入本機試用模式）
   */
  function seedDemoData(room) {
    const targetRoom = room || '801';
    const samplePool = [
      { word: '韌', count: 11, reasons: ['遇到困難還是撐過來了！', '段考前咬牙拼完，覺得自己變強韌', '練球受傷沒有放棄', '今年學會不輕易認輸'] },
      { word: '變', count: 8, reasons: ['升上新年級，生活變化好大', '學會用 AI 工具幫自己學習', '換了新班級認識很多好朋友'] },
      { word: '破繭而出', count: 7, reasons: ['突破自己的舒適圈，上台不再害怕', '克服數學弱科大幅進步！'] },
      { word: '穩', count: 6, reasons: ['心態比以前穩重許多', '希望明年成績穩穩進步', '每天規律唸書不熬夜'] },
      { word: '勇敢追夢', count: 5, reasons: ['參加科展與機器人比賽實現夢想', '朝理想的高中邁進'] },
      { word: '衝', count: 5, reasons: ['社團成果發表全力衝刺！', '大隊接力衝出班上最佳紀錄'] },
      { word: '樂', count: 4, reasons: ['跟同學一起做專題很快樂', '每天都要開開心心'] },
      { word: '腳踏實地', count: 4, reasons: ['不再臨時抱佛腳，每天累積實力'] },
      { word: '醒', count: 3, reasons: ['終於醒悟不能再拖延交作業了', '找到自己想努力的方向'] },
      { word: '順心如意', count: 3, reasons: ['希望全班與家人都平安順心'] },
      { word: '忙', count: 3, reasons: ['補習、社團跟段考忙翻了'] },
      { word: '暖', count: 2, reasons: ['感謝同學在我低潮時拉我一把'] },
      { word: '不放棄', count: 2, reasons: ['再難的實作題也要做到成功為止'] },
      { word: '創', count: 2, reasons: ['生科課做出了自己的雷切與機器人！'] },
      { word: '和', count: 1, reasons: ['希望家人同學平安和樂'] },
      { word: '靜', count: 1, reasons: ['學會靜下心閱讀'] },
      { word: '天天開心', count: 1, reasons: ['保持好心情迎接每一天'] },
      { word: '燃', count: 1, reasons: ['運動會全班燃起來了'] }
    ];

    const existing = getLocalEntries().filter((e) => e.room !== targetRoom);
    let seat = 1;
    const now = Date.now();
    samplePool.forEach((item) => {
      for (let i = 0; i < item.count; i++) {
        existing.push({
          id: 'DEMO-' + now + '-' + seat + '-' + i,
          timestamp: new Date(now - (80 - seat) * 60000).toISOString(),
          room: targetRoom,
          word: item.word,
          student: String(seat).padStart(2, '0') + '號',
          reason: item.reasons[i % item.reasons.length] || '',
          engine: 'gemini-ai',
          status: 'active'
        });
        seat++;
      }
    });
    setLocalEntries(existing);
  }

  function showToast(msg, durationMs) {
    let el = document.getElementById('globalToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'globalToast';
      el.className = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(el._timer);
    el._timer = setTimeout(() => {
      el.classList.remove('show');
    }, durationMs || 2600);
  }

  global.WOY = {
    DEFAULT_CONFIG,
    sanitizeWord,
    isPublicViewMode,
    loadConfig,
    saveConfig,
    isCloudMode,
    postGas,
    getGas,
    fetchWallData,
    submitWord,
    submitBatchWords,
    deleteEntry,
    mergeWords,
    clearRoom,
    pingGas,
    seedDemoData,
    onLocalUpdate,
    showToast
  };
})(window);
