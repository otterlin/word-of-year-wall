/**
 * 教室大螢幕即時文字牆主控程式（wall.html）
 * 功能：即時輪詢 Google 試算表 / 本機 BroadcastChannel 同步、新投稿浮現播報、
 *       QR Code 產生、點擊字詞看全班感言、教師管理（刪除、合併異體字、清空、匯出 PNG/CSV）
 */
(function () {
  const $ = (id) => document.getElementById(id);

  let cfg = WOY.loadConfig();
  const isPublicView = WOY.isPublicViewMode();
  let shareScope = 'current'; // 'current' | 'ALL'
  let currentData = { words: [], entries: [], totalSubmissions: 0, uniqueWords: 0, rooms: [] };
  let prevCountMap = new Map();
  let hasLoadedOnce = false;
  let pollTimer = null;
  let spotlightTimer = null;
  let resizeTimer = null;

  const stageWrap = $('wallStageWrap');
  const stageEl = $('wordCloudStage');
  const emptyWall = $('emptyWall');
  const podiumStrip = $('podiumStrip');

  function saveWallCfg(patch) {
    if (isPublicView) {
      cfg = Object.assign({}, cfg, patch);
      return cfg;
    }
    cfg = WOY.saveConfig(patch);
    return cfg;
  }

  function init() {
    if (isPublicView) {
      document.body.classList.add('public-view');
    }
    applyConfigToUI();
    bindEvents();

    // 監聽同瀏覽器本機分頁即時同步
    WOY.onLocalUpdate(() => {
      if (!WOY.isCloudMode(cfg)) {
        refreshData(false);
      }
    });

    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => renderWall(false), 160);
    });

    refreshData(true);
    restartPolling();
  }

  const FILTER_LABELS = {
    all: '全部字數',
    '1': '單字（1字）',
    '2': '2字詞（剛好2字）',
    '2+': '2字以上（≥2字）',
    '3+': '大於2字（3字以上）'
  };

  function getFilteredWords() {
    const allWords = currentData.words || [];
    const mode = cfg.charLenFilter || 'all';
    if (mode === 'all') return allWords;
    return allWords.filter((item) => {
      const len = Array.from(String(item.word || '')).length;
      if (mode === '1') return len === 1;
      if (mode === '2') return len === 2;
      if (mode === '2+') return len >= 2;
      if (mode === '3+') return len > 2;
      return true;
    });
  }

  function updateStatCounters() {
    const filtered = getFilteredWords();
    const filteredVotes = filtered.reduce((sum, w) => sum + (w.count || 0), 0);
    $('totalVotesVal').textContent = String(filteredVotes);
    $('uniqueWordsVal').textContent = String(filtered.length);
  }

  function applyConfigToUI() {
    if (!isPublicView) {
      cfg = WOY.loadConfig();
    }
    document.body.dataset.theme = cfg.theme || 'paper';
    $('wallTitleDisplay').textContent = cfg.wallTitle || '年度代表字文字牆';
    const isAllMode = String(cfg.room || '').toUpperCase() === 'ALL';
    $('roomChipVal').textContent = isAllMode ? '全校 (ALL)' : (cfg.room || '801');
    if ($('btnSchoolStats')) {
      $('btnSchoolStats').textContent = isAllMode ? '🏫 全校統計（檢視中）' : '🏫 全校統計';
      $('btnSchoolStats').classList.toggle('wall-btn-school-active', isAllMode);
    }
    if ($('charLenFilter')) {
      $('charLenFilter').value = cfg.charLenFilter || 'all';
    }

    const isCloud = WOY.isCloudMode(cfg);
    $('syncDot').className = 'pulse-dot' + (isCloud ? '' : ' local');
    $('syncStatusText').textContent = isPublicView
      ? '唯讀統計檢視（自動即時更新）'
      : (isCloud ? '雲端試算表即時同步中' : '本機試用模式（可開啟設定串接試算表）');

    // 同步掃描頁與 PDF 整批連結
    const scanUrl = buildScannerJoinUrl();
    $('linkToScanner').href = scanUrl;
    if ($('linkToBatch')) {
      const batchUrl = new URL('batch.html', window.location.href);
      if (cfg.gasUrl && cfg.gasUrl !== WOY.DEFAULT_CONFIG.gasUrl) {
        batchUrl.searchParams.set('gas', cfg.gasUrl);
      }
      if (cfg.room) batchUrl.searchParams.set('room', cfg.room);
      $('linkToBatch').href = batchUrl.toString();
    }

    // 填入設定欄
    $('cfgWallTitle').value = cfg.wallTitle || '年度代表字文字牆';
    $('cfgGasUrl').value = cfg.gasUrl || '';
    $('cfgRoom').value = cfg.room || '801';
    $('cfgTheme').value = cfg.theme || 'paper';
    $('cfgPollSec').value = String(Math.round((cfg.pollIntervalMs || 3500) / 1000));
    $('cfgTeacherPin').value = cfg.teacherPin || '1234';
  }

  function buildScannerJoinUrl() {
    const u = new URL('index.html', window.location.href);
    // 若使用雲端內建預設 GAS 網址，免帶長參數讓 QR Code 更精簡好掃描
    if (cfg.gasUrl && cfg.gasUrl !== WOY.DEFAULT_CONFIG.gasUrl) {
      u.searchParams.set('gas', cfg.gasUrl);
    }
    const targetRoom = String(cfg.room || '').toUpperCase() === 'ALL'
      ? (cfg.lastSingleRoom || '801')
      : (cfg.room || '801');
    if (targetRoom) u.searchParams.set('room', targetRoom);
    if (Number(cfg.maxChars) === 1) u.searchParams.set('maxChars', '1');
    return u.toString();
  }

  function bindEvents() {
    // 字數篩選
    $('charLenFilter').addEventListener('change', () => {
      const val = $('charLenFilter').value || 'all';
      saveWallCfg({ charLenFilter: val });
      updateStatCounters();
      renderWall(false);
      renderPodium();
      WOY.showToast('文字牆字數篩選：' + (FILTER_LABELS[val] || '全部字數'));
    });

    $('btnResetFilter').addEventListener('click', () => {
      saveWallCfg({ charLenFilter: 'all' });
      $('charLenFilter').value = 'all';
      updateStatCounters();
      renderWall(false);
      renderPodium();
    });

    // 主題快速循環切換
    $('btnCycleTheme').addEventListener('click', () => {
      const order = ['paper', 'neon', 'festival'];
      const labels = { paper: '書法宣紙', neon: '星夜霓虹', festival: '慶典紅金' };
      const idx = order.indexOf(cfg.theme || 'paper');
      const next = order[(idx + 1) % order.length];
      saveWallCfg({ theme: next });
      document.body.dataset.theme = next;
      renderWall(false);
      WOY.showToast('已切換主題：' + labels[next]);
    });

    // 顯示／隱藏票數標籤
    $('btnToggleCounts').addEventListener('click', () => {
      stageWrap.classList.toggle('show-counts');
      const on = stageWrap.classList.contains('show-counts');
      $('btnToggleCounts').textContent = on ? '🏷️ 隱藏票數' : '🏷️ 顯示票數';
    });

    // 全螢幕投影
    $('btnFullscreen').addEventListener('click', () => {
      if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen?.().catch(() => {});
        document.body.classList.add('presentation-mode');
      } else {
        document.exitFullscreen?.().catch(() => {});
        document.body.classList.remove('presentation-mode');
      }
    });

    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement) {
        document.body.classList.remove('presentation-mode');
      }
    });

    // QR Code 學生加入彈窗
    $('btnShowQr').addEventListener('click', openQrModal);
    $('btnEmptyQr').addEventListener('click', openQrModal);
    $('btnCloseQr').addEventListener('click', () => $('qrModal').classList.remove('open'));
    $('qrModal').addEventListener('click', (e) => {
      if (e.target === $('qrModal')) $('qrModal').classList.remove('open');
    });
    $('btnCopyJoinUrl').addEventListener('click', async () => {
      const url = buildScannerJoinUrl();
      try {
        await navigator.clipboard.writeText(url);
        WOY.showToast('已複製學生掃描網址！');
      } catch (_) {
        WOY.showToast('請手動選取上方網址複製');
      }
    });

    // 示範資料按鈕
    $('btnLoadDemo').addEventListener('click', loadDemoAndRender);
    $('btnAdminLoadDemo').addEventListener('click', () => {
      loadDemoAndRender();
      $('adminModal').classList.remove('open');
    });

    // 匯出 PNG 海報
    $('btnExportPng').addEventListener('click', () => {
      const wordsToExport = getFilteredWords();
      if (!wordsToExport || wordsToExport.length === 0) {
        WOY.showToast('目前篩選條件下尚無文字資料可匯出');
        return;
      }
      const totalVotes = wordsToExport.reduce((s, w) => s + (w.count || 0), 0);
      const filterSuffix = cfg.charLenFilter && cfg.charLenFilter !== 'all'
        ? ` ・ 篩選：${FILTER_LABELS[cfg.charLenFilter] || cfg.charLenFilter}`
        : '';
      WOY_CLOUD.exportPosterPng(wordsToExport, {
        theme: cfg.theme || 'paper',
        title: cfg.wallTitle || '年度代表字文字牆',
        subtitle: `班級：${cfg.room || 'ALL'} ｜ 共 ${totalVotes} 人次參與・${wordsToExport.length} 個代表字${filterSuffix}`
      });
      WOY.showToast('已下載高解析度文字牆 PNG 海報！');
    });

    // 匯出 CSV
    $('btnExportCsv').addEventListener('click', exportCsv);

    // 設定彈窗
    $('btnWallSettings').addEventListener('click', () => {
      applyConfigToUI();
      $('wallSettingsModal').classList.add('open');
    });
    $('btnCloseWallSettings').addEventListener('click', () => $('wallSettingsModal').classList.remove('open'));
    $('wallSettingsModal').addEventListener('click', (e) => {
      if (e.target === $('wallSettingsModal')) $('wallSettingsModal').classList.remove('open');
    });
    $('btnSaveWallSettings').addEventListener('click', () => {
      const sec = Math.max(2, Math.min(30, Number($('cfgPollSec').value) || 3));
      const newRoom = $('cfgRoom').value.trim() || '801';
      const patch = {
        wallTitle: $('cfgWallTitle').value.trim() || '年度代表字文字牆',
        gasUrl: $('cfgGasUrl').value.trim(),
        room: newRoom,
        theme: $('cfgTheme').value,
        pollIntervalMs: sec * 1000,
        teacherPin: $('cfgTeacherPin').value.trim() || '1234'
      };
      if (newRoom.toUpperCase() !== 'ALL') {
        patch.lastSingleRoom = newRoom;
      }
      cfg = WOY.saveConfig(patch);
      applyConfigToUI();
      prevCountMap = new Map();
      hasLoadedOnce = false;
      $('wallSettingsModal').classList.remove('open');
      refreshData(true);
      restartPolling();
      WOY.showToast('文字牆設定已更新！');
    });

    // 立即重新整理
    $('btnRefreshNow').addEventListener('click', () => {
      refreshData(false);
      WOY.showToast('已同步最新資料');
    });

    // 字詞詳情彈窗
    $('btnCloseWordDetail').addEventListener('click', () => $('wordDetailModal').classList.remove('open'));
    $('wordDetailModal').addEventListener('click', (e) => {
      if (e.target === $('wordDetailModal')) $('wordDetailModal').classList.remove('open');
    });

    // 教師管理後台彈窗
    $('btnOpenAdmin').addEventListener('click', () => {
      renderAdminList();
      $('adminModal').classList.add('open');
    });
    $('btnCloseAdmin').addEventListener('click', () => $('adminModal').classList.remove('open'));
    $('adminModal').addEventListener('click', (e) => {
      if (e.target === $('adminModal')) $('adminModal').classList.remove('open');
    });

    // 全校統計彈窗
    $('btnSchoolStats').addEventListener('click', openSchoolStatsModal);
    $('btnCloseSchoolStats').addEventListener('click', () => $('schoolStatsModal').classList.remove('open'));
    $('schoolStatsModal').addEventListener('click', (e) => {
      if (e.target === $('schoolStatsModal')) $('schoolStatsModal').classList.remove('open');
    });
    $('btnSwitchToAllWall').addEventListener('click', () => {
      switchWallRoom('ALL');
      $('schoolStatsModal').classList.remove('open');
    });
    $('btnSwitchBackClass').addEventListener('click', () => {
      switchWallRoom(cfg.lastSingleRoom || '801');
      $('schoolStatsModal').classList.remove('open');
    });
    $('btnExportSchoolCsv').addEventListener('click', exportSchoolCsv);

    // 公開分享連結彈窗
    if ($('btnPublicShare')) {
      $('btnPublicShare').addEventListener('click', () => openPublicShareModal('current'));
    }
    if ($('btnCopySchoolPublicLink')) {
      $('btnCopySchoolPublicLink').addEventListener('click', async () => {
        const url = buildPublicShareUrl('ALL');
        try {
          await navigator.clipboard.writeText(url);
          WOY.showToast('已複製「全校公開分享連結」（唯讀統計結果）！');
        } catch (_) {
          $('schoolStatsModal').classList.remove('open');
          openPublicShareModal('ALL');
        }
      });
    }
    $('btnClosePublicShare').addEventListener('click', () => $('publicShareModal').classList.remove('open'));
    $('publicShareModal').addEventListener('click', (e) => {
      if (e.target === $('publicShareModal')) $('publicShareModal').classList.remove('open');
    });
    $('shareScopeCurrent').addEventListener('click', () => {
      shareScope = 'current';
      refreshPublicShareModalUI();
    });
    $('shareScopeAll').addEventListener('click', () => {
      shareScope = 'ALL';
      refreshPublicShareModalUI();
    });
    $('btnCopyPublicUrl').addEventListener('click', async () => {
      const isAllNow = String(cfg.room || '').toUpperCase() === 'ALL';
      const targetRoom = shareScope === 'ALL' ? 'ALL' : (isAllNow ? (cfg.lastSingleRoom || '801') : (cfg.room || '801'));
      const url = buildPublicShareUrl(targetRoom);
      try {
        await navigator.clipboard.writeText(url);
        WOY.showToast('已複製公開分享連結！可直接貼給家長、同學或校網');
      } catch (_) {
        WOY.showToast('請手動選取上方連結複製');
      }
    });

    // 教師合併字詞
    $('btnMergeWords').addEventListener('click', async () => {
      const fromWord = $('mergeFromInput').value.trim();
      const toWord = $('mergeToInput').value.trim();
      if (!fromWord || !toWord) {
        WOY.showToast('請輸入要合併的來源字與目標字');
        return;
      }
      try {
        const res = await WOY.mergeWords(cfg, fromWord, toWord, cfg.teacherPin);
        $('mergeFromInput').value = '';
        $('mergeToInput').value = '';
        WOY.showToast(`已將【${fromWord}】合併至【${toWord}】（更新 ${res.updated || 0} 筆）`);
        await refreshData(false);
        renderAdminList();
      } catch (err) {
        WOY.showToast('合併失敗：' + err.message, 3800);
      }
    });

    // 教師清空本班級資料
    $('btnClearRoom').addEventListener('click', async () => {
      const ok = window.confirm(`確定要清空班級「${cfg.room}」目前文字牆上的所有紀錄嗎？（Google 試算表內會標記為 deleted 保留備查）`);
      if (!ok) return;
      try {
        await WOY.clearRoom(cfg, cfg.teacherPin);
        prevCountMap = new Map();
        WOY.showToast('已清空本班級文字牆');
        await refreshData(false);
        renderAdminList();
      } catch (err) {
        WOY.showToast('清空失敗：' + err.message, 3800);
      }
    });
  }

  function loadDemoAndRender() {
    if (WOY.isCloudMode(cfg)) {
      const goLocal = window.confirm('目前為雲端試算表連線模式，是否暫時切回「本機試用模式」來預覽示範班級文字牆？（您可隨時在設定貼回試算表網址）');
      if (!goLocal) return;
      cfg = WOY.saveConfig({ gasUrl: '' });
      applyConfigToUI();
    }
    WOY.seedDemoData(cfg.room || '801');
    prevCountMap = new Map();
    hasLoadedOnce = false;
    refreshData(true);
    WOY.showToast('已載入 65 筆模擬班級年度代表字！點擊任意字可看感言');
  }

  function restartPolling() {
    if (pollTimer) clearInterval(pollTimer);
    const interval = Math.max(2000, Number(cfg.pollIntervalMs) || 3500);
    pollTimer = setInterval(() => {
      refreshData(false);
    }, interval);
  }

  async function refreshData(isInitial) {
    try {
      const data = await WOY.fetchWallData(cfg);
      const changedWords = detectChanges(data.words || []);
      currentData = data;

      updateStatCounters();

      const timeStr = new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const modeLabel = isPublicView ? '公開統計檢視' : (WOY.isCloudMode(cfg) ? '雲端同步' : '本機即時同步');
      $('syncStatusText').textContent = `${modeLabel}｜更新於 ${timeStr}`;

      renderWall(true);
      renderPodium();

      if (!isInitial && hasLoadedOnce && changedWords.length > 0) {
        const latest = changedWords[0];
        showLiveSpotlight(latest.word, latest.count);
      }

      // 更新 prevCountMap
      prevCountMap = new Map();
      (data.words || []).forEach((w) => prevCountMap.set(w.word, w.count));
      hasLoadedOnce = true;
    } catch (err) {
      $('syncStatusText').textContent = '連線暫時中斷：' + err.message;
    }
  }

  function detectChanges(words) {
    const updates = [];
    words.forEach((w) => {
      const old = prevCountMap.get(w.word) || 0;
      if (w.count > old) {
        updates.push({ word: w.word, count: w.count, delta: w.count - old });
      }
    });
    return updates;
  }

  function renderWall(useAnimationDiff) {
    const words = getFilteredWords();
    const totalAll = (currentData.words || []).length;
    if (words.length === 0) {
      stageEl.innerHTML = '';
      emptyWall.classList.remove('hidden');
      const isFilteredEmpty = totalAll > 0 && (cfg.charLenFilter || 'all') !== 'all';
      $('btnResetFilter').classList.toggle('hidden', !isFilteredEmpty);
      $('btnEmptyQr').classList.toggle('hidden', isFilteredEmpty || isPublicView);
      $('btnLoadDemo').classList.toggle('hidden', isFilteredEmpty || isPublicView);
      if (isFilteredEmpty) {
        const label = FILTER_LABELS[cfg.charLenFilter] || cfg.charLenFilter;
        $('emptyWallTitle').textContent = `目前沒有符合「${label}」的文字`;
        $('emptyWallDesc').textContent = `班級目前已有 ${totalAll} 個不同詞語，可點下方按鈕恢復顯示全部字數。`;
      } else if (isPublicView) {
        $('emptyWallTitle').textContent = '目前尚無年度代表字統計資料';
        $('emptyWallDesc').textContent = '待班級完成掃描投稿後，此頁面會自動更新顯示文字牆結果。';
      } else {
        $('emptyWallTitle').textContent = '等待全班掃描年度代表字…';
        $('emptyWallDesc').textContent = '出現越多次的字，畫面上的字體就會越大！點選下方「顯示學生掃碼 QR Code」讓同學用手機掃描學習單，或先載入示範資料預覽效果。';
      }
      return;
    }
    emptyWall.classList.add('hidden');

    const rect = stageEl.getBoundingClientRect();
    const layout = WOY_CLOUD.computeLayout(words, rect.width, rect.height, cfg.theme || 'paper');
    const diffMap = useAnimationDiff ? prevCountMap : new Map(words.map((w) => [w.word, w.count]));
    WOY_CLOUD.renderToDom(stageEl, layout, diffMap, openWordDetail);
  }

  function renderPodium() {
    const top = getFilteredWords().slice(0, 5);
    podiumStrip.innerHTML = '';
    if (top.length === 0) {
      const msg = (currentData.words || []).length > 0 && (cfg.charLenFilter || 'all') !== 'all'
        ? '目前篩選條件無符合字詞'
        : '等待同學掃描學習單送出第一個年度代表字…';
      podiumStrip.innerHTML = `<span style="font-size:13px;opacity:0.75;">${msg}</span>`;
      return;
    }
    const medals = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣'];
    top.forEach((item, idx) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'podium-item';
      chip.innerHTML = `<span class="podium-rank">${medals[idx] || ''}</span><span class="podium-word">${escapeHtml(item.word)}</span><span class="podium-count">${item.count} 票</span>`;
      chip.addEventListener('click', () => openWordDetail(item.word));
      podiumStrip.appendChild(chip);
    });
  }

  function showLiveSpotlight(word, count) {
    const el = $('liveSpotlight');
    $('spotWord').textContent = `【${word}】`;
    $('spotDetail').textContent = `最新投稿！目前累計 ${count} 票`;
    el.classList.add('show');
    clearTimeout(spotlightTimer);
    spotlightTimer = setTimeout(() => {
      el.classList.remove('show');
    }, 3200);
  }

  function openWordDetail(word, customData) {
    const src = customData || currentData;
    const isSchoolView = Boolean(customData) || String(cfg.room || '').toUpperCase() === 'ALL';
    const found = (src.words || []).find((w) => w.word === word);
    if (!found) return;

    const total = Math.max(1, src.totalSubmissions || 1);
    const pct = Math.round((found.count / total) * 100);
    const rank = (src.words || []).findIndex((w) => w.word === word) + 1;

    $('detailChar').textContent = found.word;
    $('detailMeta').textContent = `第 ${rank} 名 ・ 共 ${found.count} 票（佔${isSchoolView ? '全校' : '全班'} ${pct}%）`;

    const list = $('detailEntryList');
    list.innerHTML = '';
    const entries = (found.entries || []).slice().reverse();

    if (entries.length === 0) {
      list.innerHTML = '<div class="entry-item">尚無詳細紀錄</div>';
    } else {
      entries.forEach((e) => {
        const row = document.createElement('div');
        row.className = 'entry-item';
        const roomTag = isSchoolView && e.room
          ? `<span style="display:inline-block;background:#e2e8f0;color:#334155;font-size:11px;padding:1px 6px;border-radius:6px;margin-right:5px;">${escapeHtml(e.room)}</span>`
          : '';
        const who = e.student ? escapeHtml(e.student) : '匿名同學';
        const reason = e.reason ? escapeHtml(e.reason) : '<span style="color:#94a3b8;">（未填寫理由）</span>';
        const timeStr = e.timestamp ? new Date(e.timestamp).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' }) : '';
        row.innerHTML = `
          <div>
            <div style="font-weight:700;margin-bottom:2px;">${roomTag}${who} <span class="entry-meta">${timeStr}</span></div>
            <div>${reason}</div>
          </div>
        `;
        list.appendChild(row);
      });
    }

    $('wordDetailModal').classList.add('open');
  }

  function openQrModal() {
    const joinUrl = buildScannerJoinUrl();
    $('qrUrlText').textContent = joinUrl;
    $('qrRoomBadge').textContent = '班級代碼：' + (cfg.room || '801');

    const isFileProto = window.location.protocol === 'file:';
    $('qrLocalWarning').classList.toggle('hidden', !isFileProto);

    const holder = $('qrCanvasHolder');
    holder.innerHTML = '';

    if (typeof window.QRCode === 'function') {
      try {
        new window.QRCode(holder, {
          text: joinUrl,
          width: 240,
          height: 240,
          colorDark: '#111827',
          colorLight: '#ffffff',
          correctLevel: window.QRCode.CorrectLevel ? window.QRCode.CorrectLevel.M : 0
        });
      } catch (_) {
        renderQrFallbackImg(holder, joinUrl);
      }
    } else {
      renderQrFallbackImg(holder, joinUrl);
    }

    $('qrModal').classList.add('open');
  }

  function renderQrFallbackImg(holder, url) {
    const img = document.createElement('img');
    img.width = 240;
    img.height = 240;
    img.alt = '學生掃描連線 QR Code';
    img.src = `https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=${encodeURIComponent(url)}`;
    holder.appendChild(img);
  }

  function renderAdminList() {
    const list = $('adminEntryList');
    list.innerHTML = '';
    const entries = (currentData.entries || []).slice(0, 80);

    if (entries.length === 0) {
      list.innerHTML = '<div class="entry-item">目前沒有任何投稿紀錄</div>';
      return;
    }

    entries.forEach((e) => {
      const row = document.createElement('div');
      row.className = 'entry-item';
      const who = e.student || '匿名';
      const timeStr = e.timestamp ? new Date(e.timestamp).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' }) : '';
      row.innerHTML = `
        <div>
          <strong style="font-family:var(--font-serif);font-size:20px;color:var(--primary);margin-right:8px;">${escapeHtml(e.word)}</strong>
          <span>${escapeHtml(who)}</span>
          <span class="entry-meta">・${timeStr}</span>
          ${e.reason ? `<div class="entry-meta" style="margin-top:2px;">${escapeHtml(e.reason)}</div>` : ''}
        </div>
        <button type="button" class="btn btn-danger btn-sm">刪除</button>
      `;
      row.querySelector('button').addEventListener('click', async () => {
        try {
          await WOY.deleteEntry(cfg, e.id, cfg.teacherPin);
          WOY.showToast(`已刪除【${e.word}】`);
          await refreshData(false);
          renderAdminList();
        } catch (err) {
          WOY.showToast('刪除失敗：' + err.message, 3600);
        }
      });
      list.appendChild(row);
    });
  }

  function exportCsv() {
    downloadEntriesCsv(currentData.entries || [], cfg.room || 'ALL');
  }

  let cachedSchoolData = null;

  function switchWallRoom(targetRoom) {
    const clean = String(targetRoom || '801').trim() || '801';
    const patch = { room: clean };
    if (String(cfg.room || '').toUpperCase() !== 'ALL' && clean.toUpperCase() === 'ALL') {
      patch.lastSingleRoom = cfg.room || '801';
    } else if (clean.toUpperCase() !== 'ALL') {
      patch.lastSingleRoom = clean;
    }
    saveWallCfg(patch);
    applyConfigToUI();
    prevCountMap = new Map();
    hasLoadedOnce = false;
    refreshData(true);
    WOY.showToast(clean.toUpperCase() === 'ALL' ? '🏫 已切換為「全校文字牆」即時投影！' : `已切換至班級「${clean}」文字牆`);
  }

  function buildPublicShareUrl(targetRoom) {
    const u = new URL('wall.html', window.location.href);
    u.searchParams.set('view', 'public');
    u.searchParams.set('room', targetRoom || cfg.room || '801');
    if (cfg.theme && cfg.theme !== 'paper') {
      u.searchParams.set('theme', cfg.theme);
    }
    if (cfg.charLenFilter && cfg.charLenFilter !== 'all') {
      u.searchParams.set('filter', cfg.charLenFilter);
    }
    if (cfg.wallTitle && cfg.wallTitle !== WOY.DEFAULT_CONFIG.wallTitle) {
      u.searchParams.set('title', cfg.wallTitle);
    }
    if (cfg.gasUrl && cfg.gasUrl !== WOY.DEFAULT_CONFIG.gasUrl) {
      u.searchParams.set('gas', cfg.gasUrl);
    }
    return u.toString();
  }

  function openPublicShareModal(initialScope) {
    const isAllNow = String(cfg.room || '').toUpperCase() === 'ALL';
    shareScope = initialScope === 'ALL' || isAllNow ? 'ALL' : 'current';
    const singleLabel = isAllNow ? (cfg.lastSingleRoom || '801') : (cfg.room || '801');
    $('shareScopeCurrent').textContent = `目前班級（${singleLabel}）`;
    refreshPublicShareModalUI();
    $('publicShareModal').classList.add('open');
  }

  function refreshPublicShareModalUI() {
    const isAllNow = String(cfg.room || '').toUpperCase() === 'ALL';
    const singleRoom = isAllNow ? (cfg.lastSingleRoom || '801') : (cfg.room || '801');
    const targetRoom = shareScope === 'ALL' ? 'ALL' : singleRoom;

    $('shareScopeCurrent').classList.toggle('active', shareScope !== 'ALL');
    $('shareScopeAll').classList.toggle('active', shareScope === 'ALL');

    const url = buildPublicShareUrl(targetRoom);
    $('publicShareUrlText').textContent = url;
    $('btnPreviewPublicUrl').href = url;

    const holder = $('publicShareQrHolder');
    holder.innerHTML = '';
    if (typeof window.QRCode === 'function') {
      try {
        new window.QRCode(holder, {
          text: url,
          width: 220,
          height: 220,
          colorDark: '#111827',
          colorLight: '#ffffff',
          correctLevel: window.QRCode.CorrectLevel ? window.QRCode.CorrectLevel.M : 0
        });
      } catch (_) {
        renderQrFallbackImg(holder, url);
      }
    } else {
      renderQrFallbackImg(holder, url);
    }
  }

  async function openSchoolStatsModal() {
    $('schoolStatsModal').classList.add('open');
    $('schoolStatsLoading').classList.remove('hidden');
    $('schoolStatsBody').classList.add('hidden');
    $('schoolStatsLoading').textContent = '正在彙整全校各班資料…';

    try {
      const allCfg = Object.assign({}, cfg, { room: 'ALL' });
      const data = await WOY.fetchWallData(allCfg);
      cachedSchoolData = data;
      renderSchoolStats(data);
      $('schoolStatsLoading').classList.add('hidden');
      $('schoolStatsBody').classList.remove('hidden');
    } catch (err) {
      $('schoolStatsLoading').textContent = '讀取全校資料失敗：' + err.message;
    }
  }

  function renderSchoolStats(data) {
    const words = data.words || [];
    const totalVotes = data.totalSubmissions || 0;
    const rooms = data.rooms || [];

    // 依各班彙整統計（利用每個字的 entries 精準統計，不受 entries 筆數截斷影響）
    const classMap = {};
    rooms.forEach((r) => {
      classMap[r] = { room: r, total: 0, wordCounts: {} };
    });
    words.forEach((w) => {
      (w.entries || []).forEach((e) => {
        const r = String(e.room || '未分類').trim();
        if (!classMap[r]) classMap[r] = { room: r, total: 0, wordCounts: {} };
        classMap[r].total += 1;
        classMap[r].wordCounts[w.word] = (classMap[r].wordCounts[w.word] || 0) + 1;
      });
    });

    const classList = Object.values(classMap).sort((a, b) => b.total - a.total || a.room.localeCompare(b.room, 'zh-Hant'));

    $('kpiTotalVotes').textContent = String(totalVotes);
    $('kpiTotalRooms').textContent = String(classList.length);
    $('kpiUniqueWords').textContent = String(words.length);
    $('kpiTopWord').textContent = words.length > 0 ? words[0].word : '—';

    const isAllMode = String(cfg.room || '').toUpperCase() === 'ALL';
    $('btnSwitchToAllWall').classList.toggle('hidden', isAllMode);
    $('btnSwitchBackClass').classList.toggle('hidden', !isAllMode);
    $('btnSwitchBackClass').textContent = `🔙 切回單班（${cfg.lastSingleRoom || '801'}）`;

    // 渲染全校 Top 10 橫條圖
    const barsEl = $('schoolTopBars');
    barsEl.innerHTML = '';
    if (words.length === 0) {
      barsEl.innerHTML = '<div class="entry-item">目前全校尚無任何投稿紀錄</div>';
    } else {
      const top10 = words.slice(0, 10);
      const maxC = Math.max(1, top10[0].count);
      top10.forEach((w, idx) => {
        const pct = totalVotes > 0 ? Math.round((w.count / totalVotes) * 100) : 0;
        const barWidth = Math.max(6, Math.round((w.count / maxC) * 100));
        const row = document.createElement('div');
        row.className = 'school-bar-row';
        row.title = '點擊切換至全校文字牆並查看感言';
        row.innerHTML = `
          <span class="sb-rank">${idx + 1}</span>
          <span class="sb-word">${escapeHtml(w.word)}</span>
          <div class="sb-track"><div class="sb-fill" style="width:${barWidth}%;"></div></div>
          <span class="sb-num"><strong>${w.count}</strong> 票 (${pct}%)</span>
        `;
        row.addEventListener('click', () => {
          $('schoolStatsModal').classList.remove('open');
          openWordDetail(w.word, cachedSchoolData);
        });
        barsEl.appendChild(row);
      });
    }

    // 渲染各班級統計列表
    const clsEl = $('schoolClassList');
    clsEl.innerHTML = '';
    if (classList.length === 0) {
      clsEl.innerHTML = '<div class="entry-item">目前尚無班級紀錄</div>';
    } else {
      classList.forEach((c) => {
        const sortedW = Object.entries(c.wordCounts).sort((a, b) => b[1] - a[1]);
        const topW = sortedW.length > 0 ? `${sortedW[0][0]}（${sortedW[0][1]}票）` : '—';
        const isCurrent = String(cfg.room || '') === c.room;
        const row = document.createElement('div');
        row.className = 'school-class-item';
        row.innerHTML = `
          <div>
            <strong style="font-size:15px;">${escapeHtml(c.room)}</strong>
            ${isCurrent ? '<span class="badge badge-ai" style="margin-left:6px;">目前檢視</span>' : ''}
            <div class="entry-meta">共 ${c.total} 票 ・ ${sortedW.length} 個不同字詞 ・ 班級第一名：<strong style="color:var(--primary);">${escapeHtml(topW)}</strong></div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm">切換此班</button>
        `;
        row.querySelector('button').addEventListener('click', () => {
          switchWallRoom(c.room);
          $('schoolStatsModal').classList.remove('open');
        });
        clsEl.appendChild(row);
      });
    }
  }

  function exportSchoolCsv() {
    if (!cachedSchoolData) {
      WOY.showToast('尚無全校資料可匯出');
      return;
    }
    // 優先從所有字的 entries 還原全校完整明細（不受 300 筆預覽限制）
    const allRows = [];
    (cachedSchoolData.words || []).forEach((w) => {
      (w.entries || []).forEach((e) => {
        allRows.push({
          timestamp: e.timestamp || '',
          room: e.room || '',
          word: w.word || '',
          student: e.student || '',
          reason: e.reason || '',
          engine: ''
        });
      });
    });
    allRows.sort((a, b) => (a.room || '').localeCompare(b.room || '', 'zh-Hant') || (b.timestamp > a.timestamp ? 1 : -1));
    downloadEntriesCsv(allRows.length > 0 ? allRows : (cachedSchoolData.entries || []), '全校統計');
  }

  function downloadEntriesCsv(entries, label) {
    if (!entries || entries.length === 0) {
      WOY.showToast('目前無資料可匯出');
      return;
    }
    const header = ['時間', '班級代碼', '年度代表字', '座號姓名', '選擇理由', '辨識方式'];
    const rows = entries.map((e) => [
      e.timestamp || '',
      e.room || '',
      e.word || '',
      e.student || '',
      e.reason || '',
      e.engine || ''
    ]);
    const csvBody = [header, ...rows]
      .map((r) => r.map((cell) => '"' + String(cell).replace(/"/g, '""') + '"').join(','))
      .join('\r\n');

    const blob = new Blob(['\uFEFF' + csvBody], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `年度代表字_${label}_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    WOY.showToast(`已下載「${label}」CSV 統計資料！`);
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  document.addEventListener('DOMContentLoaded', init);
})();
