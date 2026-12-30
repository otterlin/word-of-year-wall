/**
 * 雙引擎手寫繁體中文辨識模組
 * - 引擎一：Gemini Vision AI（支援透過 Google Apps Script 代理讓學生免填 Key，或使用本機 API Key 直連）
 * - 引擎二：離線瀏覽器 OCR（Tesseract.js chi_tra，含自動對比強化、二值化與留白前處理）
 */
(function (global) {
  const GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash'];
  const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';

  let tesseractWorker = null;
  let tesseractLoadingPromise = null;

  /**
   * 從 <video> 或 <img> 依掃描框比例裁切出目標區域，回傳：
   * - jpegDataUrl: 給 Gemini AI 的清晰強化 JPEG（<= 640px）
   * - binaryDataUrl: 給 Tesseract.js 的高對比黑白留白 PNG
   */
  function cropAndPreprocess(sourceEl, cropNormRect) {
    const srcW = sourceEl.videoWidth || sourceEl.naturalWidth || sourceEl.width;
    const srcH = sourceEl.videoHeight || sourceEl.naturalHeight || sourceEl.height;
    if (!srcW || !srcH) {
      throw new Error('尚未取得影像畫面');
    }

    // 計算物件 object-fit: cover 對應的實際裁切範圍
    const rect = sourceEl.getBoundingClientRect();
    let sx, sy, sw, sh;

    if (rect.width > 0 && rect.height > 0 && cropNormRect) {
      const containerRatio = rect.width / rect.height;
      const mediaRatio = srcW / srcH;

      let visibleW = srcW;
      let visibleH = srcH;
      let offsetX = 0;
      let offsetY = 0;

      if (mediaRatio > containerRatio) {
        visibleW = srcH * containerRatio;
        offsetX = (srcW - visibleW) / 2;
      } else {
        visibleH = srcW / containerRatio;
        offsetY = (srcH - visibleH) / 2;
      }

      sx = offsetX + cropNormRect.x * visibleW;
      sy = offsetY + cropNormRect.y * visibleH;
      sw = cropNormRect.w * visibleW;
      sh = cropNormRect.h * visibleH;
    } else {
      // 預設裁切中央 65%
      sw = srcW * 0.65;
      sh = srcH * 0.65;
      sx = (srcW - sw) / 2;
      sy = (srcH - sh) / 2;
    }

    sx = Math.max(0, Math.min(srcW - 10, sx));
    sy = Math.max(0, Math.min(srcH - 10, sy));
    sw = Math.max(10, Math.min(srcW - sx, sw));
    sh = Math.max(10, Math.min(srcH - sy, sh));

    // 限制輸出解析度（最大邊 640px，兼顧清晰度與手機上傳速度）
    const maxDim = 640;
    const scale = Math.min(1, maxDim / Math.max(sw, sh));
    const outW = Math.max(64, Math.round(sw * scale));
    const outH = Math.max(64, Math.round(sh * scale));

    const colorCanvas = document.createElement('canvas');
    colorCanvas.width = outW;
    colorCanvas.height = outH;
    const ctx = colorCanvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(sourceEl, sx, sy, sw, sh, 0, 0, outW, outH);

    // 輕微提升對比度，讓鉛筆字更清晰
    enhanceContrast_(ctx, outW, outH, 1.28);
    const jpegDataUrl = colorCanvas.toDataURL('image/jpeg', 0.88);

    // 製作給 Tesseract.js 用的白底黑字＋留白畫布（Otsu 自動閾值）
    const pad = Math.round(Math.max(outW, outH) * 0.16);
    const binCanvas = document.createElement('canvas');
    binCanvas.width = outW + pad * 2;
    binCanvas.height = outH + pad * 2;
    const bctx = binCanvas.getContext('2d', { willReadFrequently: true });
    bctx.fillStyle = '#ffffff';
    bctx.fillRect(0, 0, binCanvas.width, binCanvas.height);
    bctx.drawImage(colorCanvas, pad, pad);
    binarizeOtsu_(bctx, binCanvas.width, binCanvas.height);
    const binaryDataUrl = binCanvas.toDataURL('image/png');

    return { jpegDataUrl, binaryDataUrl };
  }

  function enhanceContrast_(ctx, w, h, factor) {
    const imgData = ctx.getImageData(0, 0, w, h);
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = clamp255_((d[i] - 128) * factor + 128);
      d[i + 1] = clamp255_((d[i + 1] - 128) * factor + 128);
      d[i + 2] = clamp255_((d[i + 2] - 128) * factor + 128);
    }
    ctx.putImageData(imgData, 0, 0);
  }

  function binarizeOtsu_(ctx, w, h) {
    const imgData = ctx.getImageData(0, 0, w, h);
    const d = imgData.data;
    const hist = new Uint32Array(256);
    const total = w * h;

    for (let i = 0; i < d.length; i += 4) {
      const gray = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
      hist[gray]++;
      d[i] = d[i + 1] = d[i + 2] = gray;
    }

    let sum = 0;
    for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sumB = 0;
    let wB = 0;
    let maxVar = 0;
    let threshold = 140;

    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (wB === 0) continue;
      const wF = total - wB;
      if (wF === 0) break;
      sumB += t * hist[t];
      const mB = sumB / wB;
      const mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > maxVar) {
        maxVar = between;
        threshold = t;
      }
    }

    // 避免紙張過暗時閾值太高，稍微收緊讓筆畫更乾淨
    const finalT = Math.min(200, Math.max(70, threshold - 6));
    for (let i = 0; i < d.length; i += 4) {
      const v = d[i] < finalT ? 0 : 255;
      d[i] = d[i + 1] = d[i + 2] = v;
    }
    ctx.putImageData(imgData, 0, 0);
  }

  function clamp255_(v) {
    return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
  }

  /**
   * 從任意 Canvas 裁切（可選）並前處理，供 PDF 整批匯入辨識使用
   * - normRect: { x, y, w, h } 範圍 0~1；若為 null 則使用整頁（最大邊 1024px 讓整頁字跡清楚）
   */
  function preprocessCanvas(sourceCanvas, normRect) {
    const srcW = sourceCanvas.width;
    const srcH = sourceCanvas.height;
    let sx = 0, sy = 0, sw = srcW, sh = srcH;
    if (normRect && normRect.w > 0.02 && normRect.h > 0.02) {
      sx = Math.max(0, Math.round(normRect.x * srcW));
      sy = Math.max(0, Math.round(normRect.y * srcH));
      sw = Math.max(16, Math.min(srcW - sx, Math.round(normRect.w * srcW)));
      sh = Math.max(16, Math.min(srcH - sy, Math.round(normRect.h * srcH)));
    }

    const maxDim = normRect ? 680 : 1080;
    const scale = Math.min(1, maxDim / Math.max(sw, sh));
    const outW = Math.max(64, Math.round(sw * scale));
    const outH = Math.max(64, Math.round(sh * scale));

    const colorCanvas = document.createElement('canvas');
    colorCanvas.width = outW;
    colorCanvas.height = outH;
    const ctx = colorCanvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, outW, outH);

    enhanceContrast_(ctx, outW, outH, normRect ? 1.24 : 1.16);
    const jpegDataUrl = colorCanvas.toDataURL('image/jpeg', 0.86);

    const pad = Math.round(Math.max(outW, outH) * 0.12);
    const binCanvas = document.createElement('canvas');
    binCanvas.width = outW + pad * 2;
    binCanvas.height = outH + pad * 2;
    const bctx = binCanvas.getContext('2d', { willReadFrequently: true });
    bctx.fillStyle = '#ffffff';
    bctx.fillRect(0, 0, binCanvas.width, binCanvas.height);
    bctx.drawImage(colorCanvas, pad, pad);
    binarizeOtsu_(bctx, binCanvas.width, binCanvas.height);
    const binaryDataUrl = binCanvas.toDataURL('image/png');

    return { jpegDataUrl, binaryDataUrl };
  }

  /**
   * Gemini Vision AI 直連呼叫（使用前端設定的 API Key）
   */
  async function recognizeWithGeminiDirect(jpegDataUrl, apiKey, maxChars, fullPage) {
    const base64 = jpegDataUrl.split(',')[1];
    let promptText = '';
    if (fullPage) {
      promptText = maxChars === 1
        ? '這是一張掃描的臺灣學生「年度代表字」作業學習單整頁圖片。請從整張學習單中找出學生手寫的「年度代表字」（通常是畫面中最醒目、最大或寫在代表字格子裡的 1 個繁體中文字，忽略印刷題目），若看得到也一併擷取「座號/姓名」與「選擇理由摘要（30字內）」。請只回傳純 JSON：{"word":"單一繁體中文字","candidates":["第1可能","第2可能","第3可能"],"student":"座號或姓名，沒有則空字串","reason":"理由摘要，沒有則空字串","confidence":0.95}。若空白則 word 回傳空字串。'
        : '這是一張掃描的臺灣學生「年度代表字」作業學習單整頁圖片。請從整張學習單中找出學生手寫的「年度代表字或代表詞語」（可能是 1 字、2 字、或 3 字以上的成語短詞，請完整辨識不要截斷成單字，忽略印刷題目），若看得到也一併擷取「座號/姓名」與「選擇理由摘要（30字內）」。請只回傳純 JSON：{"word":"完整辨識出的繁體中文","candidates":["第1可能","第2可能","第3可能"],"student":"座號或姓名，沒有則空字串","reason":"理由摘要，沒有則空字串","confidence":0.95}。若空白則 word 回傳空字串。';
    } else {
      promptText = maxChars === 1
        ? '這張圖片是臺灣學生在學習單上手寫的「年度代表字」（通常是 1 個繁體中文字，也可能是鉛筆、原子筆或毛筆手寫字；請專注辨識畫面中央最醒目的手寫字，忽略周圍印刷說明文字或格線）。請只回傳純 JSON，格式：{"word":"單一繁體中文字","candidates":["第1可能字","第2可能字","第3可能字"],"confidence":0.95}。若看不出文字，word 回傳空字串。'
        : '這張圖片是臺灣學生在學習單上手寫的「年度代表字或代表詞語」（可能是 1 個字、2 個字，也可能是 3 個字以上的詞語、四字成語或短句；請完整辨識畫面中央最醒目的所有手寫字，不要截斷成單字，並忽略周圍印刷說明文字或格線）。請只回傳純 JSON，格式：{"word":"完整辨識出的繁體中文","candidates":["最可能完整結果","第2可能結果","第3可能結果"],"confidence":0.95}。若看不出文字，word 回傳空字串。';
    }

    const payload = {
      contents: [
        {
          parts: [
            { text: promptText },
            { inline_data: { mime_type: 'image/jpeg', data: base64 } }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json'
      }
    };

    let lastErr = '';
    for (const model of GEMINI_MODELS) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok) {
          lastErr = (data && data.error && data.error.message) || ('HTTP ' + res.status);
          continue;
        }
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        const cleaned = text.replace(/```json|```/gi, '').trim();
        const parsed = JSON.parse(cleaned);
        const word = global.WOY.sanitizeWord(parsed.word || '');
        const candidates = Array.isArray(parsed.candidates)
          ? parsed.candidates.map(global.WOY.sanitizeWord).filter(Boolean)
          : (word ? [word] : []);

        return {
          word,
          candidates: dedupe_(word ? [word, ...candidates] : candidates).slice(0, 4),
          student: String(parsed.student || '').trim(),
          reason: String(parsed.reason || '').trim(),
          confidence: Number(parsed.confidence || 0.9),
          engine: 'gemini-direct',
          engineLabel: `Gemini AI (${model})`
        };
      } catch (err) {
        lastErr = String(err.message || err);
      }
    }
    throw new Error('Gemini API 辨識失敗：' + lastErr);
  }

  /**
   * 透過 Google Apps Script 代理呼叫 Gemini Vision（全班學生免填 API Key）
   */
  async function recognizeWithGasProxy(jpegDataUrl, gasUrl, maxChars, fullPage) {
    const res = await global.WOY.postGas(gasUrl, {
      action: 'recognize',
      imageBase64: jpegDataUrl,
      mimeType: 'image/jpeg',
      maxChars: maxChars === undefined || maxChars === null ? 0 : maxChars,
      fullPage: Boolean(fullPage)
    });
    if (!res.ok) {
      const err = new Error(res.error || '後端 AI 辨識失敗');
      err.code = res.code || 'GAS_AI_ERROR';
      throw err;
    }
    const word = global.WOY.sanitizeWord(res.word || '');
    const candidates = Array.isArray(res.candidates)
      ? res.candidates.map(global.WOY.sanitizeWord).filter(Boolean)
      : (word ? [word] : []);
    return {
      word,
      candidates: dedupe_(word ? [word, ...candidates] : candidates).slice(0, 4),
      student: String(res.student || '').trim(),
      reason: String(res.reason || '').trim(),
      confidence: Number(res.confidence || 0.88),
      engine: 'gemini-cloud',
      engineLabel: 'Gemini AI（雲端班級金鑰）'
    };
  }

  /**
   * 動態載入 Tesseract.js 並進行離線繁體中文辨識
   */
  function loadTesseractScript_() {
    if (global.Tesseract) return Promise.resolve();
    if (tesseractLoadingPromise) return tesseractLoadingPromise;

    tesseractLoadingPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = TESSERACT_CDN;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('無法載入離線 OCR 引擎 (Tesseract.js)，請確認網路連線'));
      document.head.appendChild(s);
    });
    return tesseractLoadingPromise;
  }

  async function recognizeWithTesseract(binaryDataUrl, maxChars, onProgress) {
    if (onProgress) onProgress('載入離線繁體中文 OCR 引擎…');
    await loadTesseractScript_();

    if (!tesseractWorker) {
      tesseractWorker = await global.Tesseract.createWorker('chi_tra', 1, {
        logger: (m) => {
          if (onProgress && m.status) {
            const pct = typeof m.progress === 'number' ? ` ${Math.round(m.progress * 100)}%` : '';
            const statusMap = {
              'loading tesseract core': '載入 OCR 核心',
              'initializing tesseract': '初始化離線辨識器',
              'loading language traineddata': '下載繁體中文語言包（首次較久）',
              'initializing api': '準備中',
              'recognizing text': '辨識手寫文字中'
            };
            onProgress((statusMap[m.status] || m.status) + pct);
          }
        }
      });
      await tesseractWorker.setParameters({
        tessedit_pageseg_mode: maxChars === 1 ? '10' : '6' // 10=Single character, 6=Multi-character block/line
      });
    } else {
      await tesseractWorker.setParameters({
        tessedit_pageseg_mode: maxChars === 1 ? '10' : '6'
      });
    }

    const { data } = await tesseractWorker.recognize(binaryDataUrl);
    const rawText = (data && data.text) ? data.text : '';
    let word = global.WOY.sanitizeWord(rawText);
    if (maxChars === 1 && word.length > 1) {
      // 強制單字模式才取第一個中文字
      const zh = word.match(/[\u4e00-\u9fff]/);
      word = zh ? zh[0] : word.charAt(0);
    }

    const candidates = [];
    if (word) candidates.push(word);
    if (maxChars === 1 && data && Array.isArray(data.symbols)) {
      data.symbols.forEach((sym) => {
        if (sym && Array.isArray(sym.choices)) {
          sym.choices.forEach((c) => {
            const cw = global.WOY.sanitizeWord(c.text);
            if (cw && cw.length === 1) candidates.push(cw);
          });
        }
      });
    }

    return {
      word,
      candidates: dedupe_(candidates).slice(0, 4),
      confidence: data && typeof data.confidence === 'number' ? data.confidence / 100 : 0.5,
      engine: 'tesseract-offline',
      engineLabel: '離線瀏覽器 OCR'
    };
  }

  /**
   * 統一雙引擎辨識入口：
   * - preference = 'auto': 優先雲端 GAS Gemini -> 本機 Gemini Key -> 離線 Tesseract.js
   * - preference = 'gemini': 強制使用 Gemini（雲端或本機 Key）
   * - preference = 'tesseract': 直接使用離線 OCR
   */
  async function recognize(images, cfg, onProgress, options) {
    const pref = cfg.enginePreference || 'auto';
    const maxChars = cfg.maxChars === undefined || cfg.maxChars === null ? 0 : Number(cfg.maxChars);
    const fullPage = Boolean(options && options.fullPage);
    const hasCloud = global.WOY.isCloudMode(cfg);
    const hasLocalKey = Boolean((cfg.geminiApiKey || '').trim());

    if (pref === 'tesseract') {
      return recognizeWithTesseract(images.binaryDataUrl, maxChars, onProgress);
    }

    let geminiError = null;

    // 1) 若使用者於本機設定了 Gemini API Key，直接呼叫（速度最快）
    if (hasLocalKey) {
      try {
        if (onProgress) onProgress('Gemini Vision AI 辨識手寫字中…');
        return await recognizeWithGeminiDirect(images.jpegDataUrl, cfg.geminiApiKey.trim(), maxChars, fullPage);
      } catch (err) {
        geminiError = err;
      }
    }

    // 2) 若有連接 Google Apps Script，嘗試呼叫後端共享的 Gemini AI 金鑰
    if (hasCloud) {
      try {
        if (onProgress) onProgress('透過班級雲端 Gemini AI 辨識中…');
        return await recognizeWithGasProxy(images.jpegDataUrl, cfg.gasUrl.trim(), maxChars, fullPage);
      } catch (err) {
        geminiError = err;
      }
    }

    if (pref === 'gemini') {
      throw geminiError || new Error('尚未設定 Gemini API Key，請於「設定」填入免費 API Key 或設定 GAS 後端金鑰');
    }

    // 3) 自動降級至離線 Tesseract.js
    if (onProgress) onProgress('切換離線 OCR 引擎辨識中…');
    const fallbackRes = await recognizeWithTesseract(images.binaryDataUrl, maxChars, onProgress);
    if (geminiError && !fallbackRes.note) {
      fallbackRes.note = '已自動使用離線 OCR（若要大幅提升手寫準確率，建議設定免費 Gemini API Key）';
    }
    return fallbackRes;
  }

  function dedupe_(arr) {
    const seen = new Set();
    return arr.filter((x) => {
      if (!x || seen.has(x)) return false;
      seen.add(x);
      return true;
    });
  }

  global.WOY_OCR = {
    cropAndPreprocess,
    preprocessCanvas,
    recognize
  };
})(window);
