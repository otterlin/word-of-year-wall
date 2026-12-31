/**
 * 年度代表字文字牆 — Google Apps Script 後端程式
 * 
 * 功能：
 * 1. 接收全班多支手機掃描上傳的「年度代表字」，自動寫入 Google 試算表（含 LockService 防併發衝突）
 * 2. 提供文字牆即時統計 API（GET ?action=list&room=班級代碼）
 * 3. 內建 Gemini Vision AI 辨識代理（POST action=recognize），全班學生免填 API Key 即可使用高準確率 AI 手寫辨識
 * 4. 支援教師管理（刪除異常投稿、合併異體/同義字、清空班級資料，附教師 PIN 碼保護）
 * 
 * 快速設定：
 * 1. 建立一份新的 Google 試算表 -> 上方選單「擴充功能」->「Apps Script」
 * 2. 將本檔案全部貼上並儲存
 * 3. （強烈建議）點選左側「專案設定（齒輪）」->「指令碼屬性」-> 新增：
 *    - GEMINI_API_KEY：您的免費 Google AI Studio Gemini API Key（讓全班手機皆可用 AI 辨識）
 *    - TEACHER_PIN：教師管理密碼（預設為 1234）
 * 4. 點選右上角「部署」->「新增部署作業」-> 類型選「網頁應用程式」
 *    - 執行身分：我
 *    - 誰可以存取：所有人
 * 5. 複製產生的網頁應用程式網址（結尾為 /exec），貼到文字牆設定中即可！
 */

const SHEET_NAME = '年度代表字紀錄';
const VOTE_SHEET_NAME = '年度代表字決選票選';
const VOTE_CANDIDATES = ['樂', '好', '安', '順', '新'];
const DEFAULT_TEACHER_PIN = '1234';
const DEFAULT_GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash'];

/**
 * 取得或自動初始化紀錄工作表
 */
function getOrCreateSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    const headers = ['ID', '時間', '班級代碼', '代表字', '座號姓名', '選擇理由', '辨識方式', '狀態'];
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.getRange(1, 1, 1, headers.length)
      .setFontWeight('bold')
      .setBackground('#2c3e50')
      .setFontColor('#ffffff');
    sheet.setFrozenRows(1);
    sheet.setColumnWidths(1, 1, 140);
    sheet.setColumnWidths(2, 1, 170);
    sheet.setColumnWidths(3, 1, 100);
    sheet.setColumnWidths(4, 1, 90);
    sheet.setColumnWidths(5, 1, 110);
    sheet.setColumnWidths(6, 1, 260);
    sheet.setColumnWidths(7, 1, 100);
    sheet.setColumnWidths(8, 1, 80);
  }
  return sheet;
}

/**
 * 回傳 JSON Response
 */
function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * 取得教師 PIN 碼
 */
function getTeacherPin_() {
  const props = PropertiesService.getScriptProperties();
  return (props.getProperty('TEACHER_PIN') || DEFAULT_TEACHER_PIN).trim();
}

/**
 * 驗證教師 PIN 碼
 */
function verifyPin_(pin) {
  const expected = getTeacherPin_();
  if (!expected) return true;
  return String(pin || '').trim() === expected;
}

/**
 * 清理並標準化輸入字詞（預設保留繁體中文／英數，去除前後空白與標點）
 */
function sanitizeWord_(raw) {
  let s = String(raw || '').trim();
  // 移除常見引號、括號、標點與空白
  s = s.replace(/[\s「」『』《》〈〉【】()（）\[\]'".,。，、！？!?:：;；~～\-_]/g, '');
  // 限制長度（支援單字、2字、成語與多字短詞，最多 20 字）
  if (s.length > 20) {
    s = s.substring(0, 20);
  }
  return s;
}

/**
 * GET 請求：
 * - ?action=list&room=801  -> 取得指定班級（或全部）的文字統計與明細
 * - ?action=ping           -> 測試連線與檢查是否已設定 GEMINI_API_KEY
 */
function doGet(e) {
  try {
    const params = (e && e.parameter) ? e.parameter : {};
    const action = (params.action || 'list').toLowerCase();

    if (action === 'ping') {
      const hasGemini = Boolean(PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY'));
      return jsonResponse_({
        ok: true,
        service: 'word-of-year-wall',
        hasGeminiKey: hasGemini,
        serverTime: new Date().toISOString()
      });
    }

    if (action === 'list') {
      const room = String(params.room || '').trim();
      const result = buildWordStats_(room);
      return jsonResponse_(result);
    }

    if (action === 'vote_stats') {
      return jsonResponse_(buildVoteStats_());
    }

    return jsonResponse_({ ok: false, error: '不支援的 GET action: ' + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

/**
 * POST 請求（前端使用 Content-Type: text/plain;charset=utf-8 以避開 CORS preflight）
 * - action: "submit"    -> 新增一筆年度代表字
 * - action: "recognize" -> 呼叫 Gemini Vision AI 辨識手寫圖片
 * - action: "delete"    -> 教師刪除單筆紀錄（需 pin）
 * - action: "merge"     -> 教師合併字詞（例如將「台」合併為「臺」，需 pin）
 * - action: "clear"     -> 教師清空指定班級紀錄（需 pin）
 */
function doPost(e) {
  try {
    const rawBody = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const data = JSON.parse(rawBody);
    const action = String(data.action || 'submit').toLowerCase();

    if (action === 'recognize') {
      return jsonResponse_(handleRecognize_(data));
    }

    if (action === 'submit') {
      return jsonResponse_(handleSubmit_(data));
    }

    if (action === 'batch_submit') {
      return jsonResponse_(handleBatchSubmit_(data));
    }

    if (action === 'vote') {
      return jsonResponse_(handleVoteSubmit_(data));
    }

    if (action === 'vote_clear') {
      if (!verifyPin_(data.pin)) {
        return jsonResponse_({ ok: false, error: '教師管理密碼錯誤' });
      }
      return jsonResponse_(handleVoteClear_());
    }

    if (action === 'delete') {
      if (!verifyPin_(data.pin)) {
        return jsonResponse_({ ok: false, error: '教師管理密碼錯誤' });
      }
      return jsonResponse_(handleDelete_(data));
    }

    if (action === 'merge') {
      if (!verifyPin_(data.pin)) {
        return jsonResponse_({ ok: false, error: '教師管理密碼錯誤' });
      }
      return jsonResponse_(handleMerge_(data));
    }

    if (action === 'clear') {
      if (!verifyPin_(data.pin)) {
        return jsonResponse_({ ok: false, error: '教師管理密碼錯誤' });
      }
      return jsonResponse_(handleClear_(data));
    }

    return jsonResponse_({ ok: false, error: '不支援的 POST action: ' + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

/**
 * 統計工作表資料
 */
function buildWordStats_(roomFilter) {
  const sheet = getOrCreateSheet_();
  const lastRow = sheet.getLastRow();
  const hasGemini = Boolean(PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY'));

  if (lastRow <= 1) {
    return {
      ok: true,
      room: roomFilter || 'ALL',
      hasGeminiKey: hasGemini,
      totalSubmissions: 0,
      uniqueWords: 0,
      words: [],
      entries: [],
      rooms: [],
      serverTime: new Date().toISOString()
    };
  }

  const values = sheet.getRange(2, 1, lastRow - 1, 8).getValues();
  const wordMap = {};
  const entries = [];
  const roomSet = {};

  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    const id = String(row[0] || '');
    const timestamp = row[1] instanceof Date ? row[1].toISOString() : String(row[1] || '');
    const room = String(row[2] || '預設班級').trim();
    const word = sanitizeWord_(row[3]);
    const student = String(row[4] || '').trim();
    const reason = String(row[5] || '').trim();
    const engine = String(row[6] || '').trim();
    const status = String(row[7] || 'active').trim().toLowerCase();

    if (status === 'deleted' || !word) continue;
    roomSet[room] = true;

    if (roomFilter && roomFilter.toUpperCase() !== 'ALL' && room !== roomFilter) {
      continue;
    }

    const entry = { id, timestamp, room, word, student, reason, engine };
    entries.push(entry);

    if (!wordMap[word]) {
      wordMap[word] = {
        word: word,
        count: 0,
        lastTimestamp: timestamp,
        entries: []
      };
    }
    wordMap[word].count += 1;
    if (timestamp > wordMap[word].lastTimestamp) {
      wordMap[word].lastTimestamp = timestamp;
    }
    wordMap[word].entries.push({
      id: id,
      student: student,
      reason: reason,
      timestamp: timestamp,
      room: room
    });
  }

  const words = Object.keys(wordMap).map(function (k) {
    return wordMap[k];
  });
  words.sort(function (a, b) {
    if (b.count !== a.count) return b.count - a.count;
    return b.lastTimestamp > a.lastTimestamp ? 1 : -1;
  });

  // entries 依最新排在最前面
  entries.reverse();

  return {
    ok: true,
    room: roomFilter || 'ALL',
    hasGeminiKey: hasGemini,
    totalSubmissions: entries.length,
    uniqueWords: words.length,
    words: words,
    entries: entries.slice(0, 300),
    rooms: Object.keys(roomSet).sort(),
    serverTime: new Date().toISOString()
  };
}

/**
 * 處理新增投稿（使用 LockService 確保全班同時送出不遺漏）
 */
function handleSubmit_(data) {
  const word = sanitizeWord_(data.word);
  if (!word) {
    return { ok: false, error: '代表字不可為空' };
  }

  const room = String(data.room || '預設班級').trim().substring(0, 30) || '預設班級';
  const student = String(data.student || '').trim().substring(0, 30);
  const reason = String(data.reason || '').trim().substring(0, 150);
  const engine = String(data.engine || 'manual').trim().substring(0, 30);

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = getOrCreateSheet_();
    const id = 'W' + Date.now() + '-' + Math.floor(Math.random() * 1000);
    const now = new Date();
    sheet.appendRow([id, now, room, word, student, reason, engine, 'active']);
    return {
      ok: true,
      id: id,
      room: room,
      word: word,
      timestamp: now.toISOString()
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * 處理整批匯入投稿（一次寫入多筆，適合 PDF 整批掃描辨識）
 */
function handleBatchSubmit_(data) {
  const items = Array.isArray(data.items) ? data.items : [];
  if (items.length === 0) {
    return { ok: false, error: '沒有可寫入的資料' };
  }

  const defaultRoom = String(data.room || '預設班級').trim().substring(0, 30) || '預設班級';
  const rows = [];
  const now = new Date();
  const baseTs = Date.now();

  for (let i = 0; i < items.length; i++) {
    const it = items[i] || {};
    const word = sanitizeWord_(it.word);
    if (!word) continue;
    const room = String(it.room || defaultRoom).trim().substring(0, 30) || defaultRoom;
    const student = String(it.student || '').trim().substring(0, 30);
    const reason = String(it.reason || '').trim().substring(0, 150);
    const engine = String(it.engine || 'pdf-batch').trim().substring(0, 30);
    const id = 'B' + baseTs + '-' + i + '-' + Math.floor(Math.random() * 1000);
    rows.push([id, now, room, word, student, reason, engine, 'active']);
  }

  if (rows.length === 0) {
    return { ok: false, error: '沒有有效的年度代表字可寫入' };
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getOrCreateSheet_();
    const startRow = sheet.getLastRow() + 1;
    sheet.getRange(startRow, 1, rows.length, 8).setValues(rows);
    return {
      ok: true,
      inserted: rows.length,
      room: defaultRoom,
      timestamp: now.toISOString()
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * 軟刪除單筆紀錄
 */
function handleDelete_(data) {
  const targetId = String(data.id || '').trim();
  if (!targetId) return { ok: false, error: '缺少紀錄 ID' };

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = getOrCreateSheet_();
    const lastRow = sheet.getLastRow();
    if (lastRow <= 1) return { ok: false, error: '找不到資料' };

    const ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0]) === targetId) {
        sheet.getRange(i + 2, 8).setValue('deleted');
        return { ok: true, deletedId: targetId };
      }
    }
    return { ok: false, error: '找不到指定 ID' };
  } finally {
    lock.releaseLock();
  }
}

/**
 * 合併字詞（例如將某字全部改為目標字）
 */
function handleMerge_(data) {
  const fromWord = sanitizeWord_(data.fromWord);
  const toWord = sanitizeWord_(data.toWord);
  const roomFilter = String(data.room || '').trim();

  if (!fromWord || !toWord || fromWord === toWord) {
    return { ok: false, error: '來源字與目標字無效或相同' };
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = getOrCreateSheet_();
    const lastRow = sheet.getLastRow();
    if (lastRow <= 1) return { ok: true, updated: 0 };

    const range = sheet.getRange(2, 1, lastRow - 1, 8);
    const values = range.getValues();
    let updated = 0;

    for (let i = 0; i < values.length; i++) {
      const room = String(values[i][2] || '').trim();
      const word = sanitizeWord_(values[i][3]);
      const status = String(values[i][7] || 'active').toLowerCase();
      if (status === 'deleted') continue;
      if (roomFilter && roomFilter.toUpperCase() !== 'ALL' && room !== roomFilter) continue;

      if (word === fromWord) {
        values[i][3] = toWord;
        updated++;
      }
    }

    if (updated > 0) {
      range.setValues(values);
    }
    return { ok: true, updated: updated, fromWord: fromWord, toWord: toWord };
  } finally {
    lock.releaseLock();
  }
}

/**
 * 清空（軟刪除）指定班級的紀錄
 */
function handleClear_(data) {
  const roomFilter = String(data.room || '').trim();

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = getOrCreateSheet_();
    const lastRow = sheet.getLastRow();
    if (lastRow <= 1) return { ok: true, cleared: 0 };

    const range = sheet.getRange(2, 1, lastRow - 1, 8);
    const values = range.getValues();
    let cleared = 0;

    for (let i = 0; i < values.length; i++) {
      const room = String(values[i][2] || '').trim();
      const status = String(values[i][7] || 'active').toLowerCase();
      if (status === 'deleted') continue;
      if (!roomFilter || roomFilter.toUpperCase() === 'ALL' || room === roomFilter) {
        values[i][7] = 'deleted';
        cleared++;
      }
    }

    if (cleared > 0) {
      range.setValues(values);
    }
    return { ok: true, cleared: cleared };
  } finally {
    lock.releaseLock();
  }
}

/**
 * 透過 Gemini Vision API 辨識學習單上的手寫年度代表字
 * 需先在 Apps Script「專案設定 -> 指令碼屬性」新增 GEMINI_API_KEY
 */
function handleRecognize_(data) {
  const apiKey = (PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY') || '').trim();
  if (!apiKey) {
    return {
      ok: false,
      code: 'NO_SERVER_KEY',
      error: '後端尚未設定 GEMINI_API_KEY（請於 Apps Script 指令碼屬性設定，或改用本機 API Key／離線 OCR）'
    };
  }

  let base64Image = String(data.imageBase64 || '').trim();
  if (!base64Image) {
    return { ok: false, error: '未收到圖片資料' };
  }
  // 去掉 data:image/...;base64, 前綴
  const commaIdx = base64Image.indexOf(',');
  if (commaIdx !== -1) {
    base64Image = base64Image.substring(commaIdx + 1);
  }
  const mimeType = String(data.mimeType || 'image/jpeg');
  const maxChars = data.maxChars === undefined || data.maxChars === null ? 0 : Number(data.maxChars);
  const fullPage = Boolean(data.fullPage);

  let promptText = '';
  if (fullPage) {
    promptText = maxChars === 1
      ? '這是一張掃描的臺灣學生「年度代表字」作業學習單整頁圖片。請從整張學習單中找出學生手寫的「年度代表字」（通常是畫面中最醒目、最大或寫在代表字格子裡的 1 個繁體中文字，請忽略印刷題目），並若看得到，也一併擷取學生的「座號/姓名」與「選擇理由摘要（30字內）」。請只回傳純 JSON（不要 markdown）：{"word":"單一繁體中文字","candidates":["第1可能","第2可能","第3可能"],"student":"座號或姓名，沒有則空字串","reason":"理由摘要，沒有則空字串","confidence":0.95}。若該頁是空白或看不出代表字，word 回傳空字串。'
      : '這是一張掃描的臺灣學生「年度代表字」作業學習單整頁圖片。請從整張學習單中找出學生手寫的「年度代表字或代表詞語」（可能是 1 字、2 字、或 3 字以上的成語短詞，通常是畫面中最醒目或寫在代表字格子裡的手寫字，請勿截斷成單字並忽略印刷題目），並若看得到，也一併擷取學生的「座號/姓名」與「選擇理由摘要（30字內）」。請只回傳純 JSON（不要 markdown）：{"word":"完整辨識出的繁體中文","candidates":["第1可能","第2可能","第3可能"],"student":"座號或姓名，沒有則空字串","reason":"理由摘要，沒有則空字串","confidence":0.95}。若該頁是空白或看不出代表字，word 回傳空字串。';
  } else {
    promptText = maxChars === 1
      ? '這張圖片是臺灣學生在學習單上手寫的「年度代表字」（通常是 1 個繁體中文字，也可能是手寫毛筆字、原子筆或鉛筆字，畫面中央最大的那個手寫字就是目標，請忽略周圍印刷說明文字或格線）。請辨識這個手寫字，並只回傳純 JSON（不要 markdown 標記），格式為：{"word":"辨識出的單一繁體中文字","candidates":["最可能第1字","第2可能字","第3可能字"],"confidence":0.95}。如果完全看不出文字，word 請回傳空字串。'
      : '這張圖片是臺灣學生在學習單上手寫的「年度代表字或代表詞語」（可能是 1 個字、2 個字，也可能是 3 個字以上的詞語、四字成語或短句，請完整辨識畫面中央最醒目的所有手寫字，不要截斷成單字，並忽略周圍印刷說明文字或格線）。請辨識這個手寫字詞，並只回傳純 JSON（不要 markdown 標記），格式為：{"word":"完整辨識出的繁體中文","candidates":["最可能完整結果","第2可能結果","第3可能結果"],"confidence":0.95}。如果完全看不出文字，word 請回傳空字串。';
  }

  const payload = {
    contents: [
      {
        parts: [
          { text: promptText },
          {
            inline_data: {
              mime_type: mimeType,
              data: base64Image
            }
          }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json'
    }
  };

  let lastError = '';
  for (let i = 0; i < DEFAULT_GEMINI_MODELS.length; i++) {
    const model = DEFAULT_GEMINI_MODELS[i];
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + encodeURIComponent(apiKey);
    try {
      const resp = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      });
      const code = resp.getResponseCode();
      const bodyText = resp.getContentText();

      if (code === 200) {
        const parsed = JSON.parse(bodyText);
        const text = parsed &&
          parsed.candidates &&
          parsed.candidates[0] &&
          parsed.candidates[0].content &&
          parsed.candidates[0].content.parts &&
          parsed.candidates[0].content.parts[0] &&
          parsed.candidates[0].content.parts[0].text;

        if (text) {
          const cleanText = text.replace(/```json|```/gi, '').trim();
          const resultObj = JSON.parse(cleanText);
          const word = sanitizeWord_(resultObj.word || '');
          const candidates = Array.isArray(resultObj.candidates)
            ? resultObj.candidates.map(sanitizeWord_).filter(Boolean)
            : (word ? [word] : []);
          return {
            ok: true,
            word: word,
            candidates: candidates.slice(0, 4),
            student: String(resultObj.student || '').trim().substring(0, 30),
            reason: String(resultObj.reason || '').trim().substring(0, 150),
            confidence: Number(resultObj.confidence || 0.85),
            model: model
          };
        }
      } else {
        lastError = 'HTTP ' + code + ': ' + bodyText.substring(0, 200);
      }
    } catch (err) {
      lastError = String(err);
    }
  }

  return { ok: false, error: 'Gemini AI 辨識失敗：' + lastError };
}

/**
 * ============================================================
 * 最終年度代表字決選投票（獨立工作表，不影響原本文字牆 643 筆紀錄）
 * 候選字：樂、好、安、順、新
 * 班級：一年級(15班)、二年級(16班)、三年級(18班)
 * ============================================================
 */
function getOrCreateVoteSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(VOTE_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(VOTE_SHEET_NAME);
    const headers = ['ID', '投票時間', '年級', '班級', '座號', '票選代表字', '給2027的話', '狀態'];
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.getRange(1, 1, 1, headers.length)
      .setFontWeight('bold')
      .setBackground('#7f1d1d')
      .setFontColor('#ffffff');
    sheet.setFrozenRows(1);
    sheet.setColumnWidths(1, 1, 140);
    sheet.setColumnWidths(2, 1, 170);
    sheet.setColumnWidths(3, 1, 80);
    sheet.setColumnWidths(4, 1, 90);
    sheet.setColumnWidths(5, 1, 70);
    sheet.setColumnWidths(6, 1, 100);
    sheet.setColumnWidths(7, 1, 260);
    sheet.setColumnWidths(8, 1, 80);
  }
  return sheet;
}

function handleVoteSubmit_(data) {
  const choice = String(data.choice || '').trim();
  if (VOTE_CANDIDATES.indexOf(choice) === -1) {
    return { ok: false, error: '請從候選字（樂、好、安、順、新）擇一投票' };
  }
  const grade = String(data.grade || '').trim().substring(0, 12);
  const className = String(data.className || '').trim().substring(0, 20);
  if (!grade || !className) {
    return { ok: false, error: '請先選擇年級與班級' };
  }
  const seat = String(data.seat || '').trim().substring(0, 15);
  const note = String(data.note || '').trim().substring(0, 120);

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = getOrCreateVoteSheet_();
    const id = 'V' + Date.now() + '-' + Math.floor(Math.random() * 1000);
    const now = new Date();
    sheet.appendRow([id, now, grade, className, seat, choice, note, 'active']);
    return {
      ok: true,
      id: id,
      grade: grade,
      className: className,
      choice: choice,
      timestamp: now.toISOString()
    };
  } finally {
    lock.releaseLock();
  }
}

function buildVoteStats_() {
  const sheet = getOrCreateVoteSheet_();
  const lastRow = sheet.getLastRow();

  const counts = {};
  VOTE_CANDIDATES.forEach(function (c) { counts[c] = 0; });
  const byGrade = {};
  const byClass = {};
  const recentNotes = [];
  let totalVotes = 0;

  if (lastRow > 1) {
    const values = sheet.getRange(2, 1, lastRow - 1, 8).getValues();
    for (let i = 0; i < values.length; i++) {
      const row = values[i];
      const ts = row[1] instanceof Date ? row[1].toISOString() : String(row[1] || '');
      const grade = String(row[2] || '').trim();
      const className = String(row[3] || '').trim();
      const seat = String(row[4] || '').trim();
      const choice = String(row[5] || '').trim();
      const note = String(row[6] || '').trim();
      const status = String(row[7] || 'active').trim().toLowerCase();

      if (status === 'deleted' || VOTE_CANDIDATES.indexOf(choice) === -1) continue;
      totalVotes++;
      counts[choice] = (counts[choice] || 0) + 1;

      if (grade) {
        if (!byGrade[grade]) {
          byGrade[grade] = { total: 0, counts: {} };
          VOTE_CANDIDATES.forEach(function (c) { byGrade[grade].counts[c] = 0; });
        }
        byGrade[grade].total++;
        byGrade[grade].counts[choice]++;
      }

      if (className) {
        if (!byClass[className]) {
          byClass[className] = { grade: grade, className: className, total: 0, counts: {} };
          VOTE_CANDIDATES.forEach(function (c) { byClass[className].counts[c] = 0; });
        }
        byClass[className].total++;
        byClass[className].counts[choice]++;
      }

      if (note) {
        recentNotes.push({ timestamp: ts, grade: grade, className: className, seat: seat, choice: choice, note: note });
      }
    }
  }

  recentNotes.reverse();

  return {
    ok: true,
    candidates: VOTE_CANDIDATES,
    totalVotes: totalVotes,
    counts: counts,
    byGrade: byGrade,
    byClass: byClass,
    recentNotes: recentNotes.slice(0, 60),
    serverTime: new Date().toISOString()
  };
}

function handleVoteClear_() {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = getOrCreateVoteSheet_();
    const lastRow = sheet.getLastRow();
    if (lastRow <= 1) return { ok: true, cleared: 0 };
    const range = sheet.getRange(2, 8, lastRow - 1, 1);
    const vals = range.getValues();
    let cleared = 0;
    for (let i = 0; i < vals.length; i++) {
      if (String(vals[i][0] || 'active').toLowerCase() !== 'deleted') {
        vals[i][0] = 'deleted';
        cleared++;
      }
    }
    range.setValues(vals);
    return { ok: true, cleared: cleared };
  } finally {
    lock.releaseLock();
  }
}

/**
 * （選用功能）一鍵產生原生 Google 表單（含一年級15班、二年級16班、三年級18班與樂/好/安/順/新五選一）
 * 在 Apps Script 編輯器上方下拉選單選擇 createGoogleForm 並按「執行」，即可於執行紀錄取得表單網址！
 */
function createGoogleForm() {
  const form = FormApp.create('大雅國中 2026 年度代表字決選投票');
  form.setDescription('感謝全校同學熱情參與生命教育月！請選出最能代表今年校園與生活的「年度代表字」（五選一），並預祝大家 2027 年新年快樂！');

  const classList = [];
  for (let i = 1; i <= 15; i++) classList.push('一年' + i + '班 (1' + (i < 10 ? '0' + i : i) + ')');
  for (let i = 1; i <= 16; i++) classList.push('二年' + i + '班 (2' + (i < 10 ? '0' + i : i) + ')');
  for (let i = 1; i <= 18; i++) classList.push('三年' + i + '班 (3' + (i < 10 ? '0' + i : i) + ')');

  form.addListItem()
    .setTitle('請選擇你的班級')
    .setChoiceValues(classList)
    .setRequired(true);

  form.addTextItem()
    .setTitle('座號（選填，例如：05）')
    .setRequired(false);

  form.addMultipleChoiceItem()
    .setTitle('你心中的最終年度代表字是？（五選一）')
    .setChoiceValues(['樂', '好', '安', '順', '新'])
    .setRequired(true);

  form.addParagraphTextItem()
    .setTitle('給 2027 年自己或大雅國中的一句祝福（選填）')
    .setRequired(false);

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (ss) {
    form.setDestination(FormApp.DestinationType.SPREADSHEET, ss.getId());
  }

  Logger.log('填答網址（分享給學生）：' + form.getPublishedUrl());
  Logger.log('編輯網址（老師管理用）：' + form.getEditUrl());
  return {
    publishedUrl: form.getPublishedUrl(),
    editUrl: form.getEditUrl()
  };
}
