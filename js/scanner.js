/**
 * 手機掃描端主控程式（index.html）
 * 支援：即時相機掃描框、系統相機/相簿拍照上傳、雙引擎辨識、一鍵確認修正、連續掃描模式
 */
(function () {
  const $ = (id) => document.getElementById(id);

  let cfg = WOY.loadConfig();
  let mediaStream = null;
  let cameraActive = false;
  let scanBoxSize = 'wide'; // 'sm' | 'md' | 'wide' | 'lg'
  let lastEngineUsed = 'manual';
  let localHistory = [];
  let uploadedImageEl = null; // 若使用系統相機或相簿匯入圖片

  // DOM References
  const videoEl = $('cameraVideo');
  const uploadedPreviewEl = $('uploadedPreview');
  const cameraPlaceholder = $('cameraPlaceholder');
  const scanOverlay = $('scanOverlay');
  const scanBox = $('scanBox');
  const ocrLoading = $('ocrLoading');
  const ocrLoadingText = $('ocrLoadingText');
  const btnStartCamera = $('btnStartCamera');
  const btnCapture = $('btnCapture');
  const btnPhotoInput = $('photoFileInput');
  const btnManualQuick = $('btnManualQuick');
  const confirmCard = $('confirmCard');
  const cropPreviewImg = $('cropPreviewImg');
  const wordInput = $('wordInput');
  const candidatesRow = $('candidatesRow');
  const engineBadge = $('engineBadge');
  const studentInput = $('studentInput');
  const reasonInput = $('reasonInput');
  const btnSubmitWord = $('btnSubmitWord');
  const btnRescan = $('btnRescan');
  const rapidToggle = $('rapidModeToggle');
  const historyCard = $('historyCard');
  const historyList = $('historyList');

  function init() {
    applyConfigToUI();
    bindEvents();
    // 自動嘗試啟動後置鏡頭（行動裝置 HTTPS 或 localhost 環境）
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      startCamera(true);
    }
  }

  function applyConfigToUI() {
    cfg = WOY.loadConfig();
    const isCloud = WOY.isCloudMode(cfg);

    $('connectionBadge').textContent = isCloud ? '☁️ 已連線班級文字牆' : '💻 本機試用模式';
    $('connectionBadge').className = 'badge ' + (isCloud ? 'badge-cloud' : 'badge-local');
    $('roomDisplay').textContent = '班級：' + (cfg.room || '801');

    const engineNames = {
      auto: 'AI 優先（自動降級離線）',
      gemini: 'Gemini Vision AI',
      tesseract: '純離線 OCR'
    };
    $('engineModeBadge').textContent = engineNames[cfg.enginePreference] || engineNames.auto;

    // 同步文字牆與 PDF 整批連結帶上相同參數（使用預設雲端 GAS 網址時免帶長參數）
    const wallUrl = new URL('wall.html', window.location.href);
    const batchUrl = new URL('batch.html', window.location.href);
    if (cfg.gasUrl && cfg.gasUrl !== WOY.DEFAULT_CONFIG.gasUrl) {
      wallUrl.searchParams.set('gas', cfg.gasUrl);
      batchUrl.searchParams.set('gas', cfg.gasUrl);
    }
    if (cfg.room) {
      wallUrl.searchParams.set('room', cfg.room);
      batchUrl.searchParams.set('room', cfg.room);
    }
    $('linkToWall').href = wallUrl.toString();
    if ($('linkToBatch')) $('linkToBatch').href = batchUrl.toString();

    rapidToggle.checked = Boolean(cfg.rapidMode);
    const isSingleOnly = Number(cfg.maxChars) === 1;
    $('btnToggleWordMode').textContent = isSingleOnly ? '目前：僅限單字' : '目前：不限字數';
    updateScanBoxStyle();

    // 填入設定彈窗欄位
    $('cfgGasUrl').value = cfg.gasUrl || '';
    $('cfgRoom').value = cfg.room || '801';
    $('cfgGeminiKey').value = cfg.geminiApiKey || '';
    $('cfgEngine').value = cfg.enginePreference || 'auto';
    $('cfgMaxChars').value = String(cfg.maxChars === undefined || cfg.maxChars === null ? 0 : cfg.maxChars);
  }

  function updateScanBoxStyle() {
    scanBox.className = 'scan-box';
    if (scanBoxSize === 'wide') {
      scanBox.classList.add('mode-word');
      $('scanHintText').textContent = '將學習單上的「年度代表字／詞語」對準黃框內';
    } else {
      scanBox.classList.add('size-' + scanBoxSize);
      $('scanHintText').textContent = Number(cfg.maxChars) === 1
        ? '將學習單上的「單一年度代表字」對準黃框內'
        : '將學習單上的「年度代表字／詞語」對準黃框內';
    }
  }

  function adjustWordInputSize() {
    const len = (wordInput.value || '').trim().length;
    if (len <= 2) {
      wordInput.style.fontSize = '44px';
    } else if (len <= 4) {
      wordInput.style.fontSize = '30px';
    } else if (len <= 8) {
      wordInput.style.fontSize = '22px';
    } else {
      wordInput.style.fontSize = '16px';
    }
  }

  function bindEvents() {
    btnStartCamera.addEventListener('click', () => startCamera(false));
    btnCapture.addEventListener('click', handleCaptureFromViewport);
    btnPhotoInput.addEventListener('change', handleFileUpload);
    btnManualQuick.addEventListener('click', openManualEntry);

    // 掃描框大小切換
    document.querySelectorAll('[data-box-size]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('[data-box-size]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        scanBoxSize = btn.dataset.boxSize;
        updateScanBoxStyle();
      });
    });

    // 不限字數 / 僅限單字快速切換
    $('btnToggleWordMode').addEventListener('click', () => {
      const next = Number(cfg.maxChars) === 1 ? 0 : 1;
      cfg = WOY.saveConfig({ maxChars: next });
      $('btnToggleWordMode').textContent = next === 1 ? '目前：僅限單字' : '目前：不限字數';
      updateScanBoxStyle();
      WOY.showToast(next === 1 ? '已切換為「僅限單字」模式' : '已切換為「不限字數」模式（單字、2字、3字以上皆完整辨識）');
    });

    rapidToggle.addEventListener('change', () => {
      cfg = WOY.saveConfig({ rapidMode: rapidToggle.checked });
      if (rapidToggle.checked) {
        WOY.showToast('已開啟教師連續掃描模式：送出後自動準備拍下一張');
      }
    });

    btnSubmitWord.addEventListener('click', handleSubmit);
    btnRescan.addEventListener('click', () => {
      confirmCard.classList.add('hidden');
      if (uploadedImageEl) {
        uploadedImageEl = null;
        uploadedPreviewEl.classList.add('hidden');
        if (cameraActive) videoEl.classList.remove('hidden');
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    wordInput.addEventListener('input', adjustWordInputSize);
    wordInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') handleSubmit();
    });

    // 設定彈窗
    $('btnOpenSettings').addEventListener('click', () => {
      applyConfigToUI();
      $('settingsModal').classList.add('open');
    });
    $('btnCloseSettings').addEventListener('click', () => $('settingsModal').classList.remove('open'));
    $('settingsModal').addEventListener('click', (e) => {
      if (e.target === $('settingsModal')) $('settingsModal').classList.remove('open');
    });

    $('btnSaveSettings').addEventListener('click', () => {
      cfg = WOY.saveConfig({
        gasUrl: $('cfgGasUrl').value.trim(),
        room: $('cfgRoom').value.trim() || '801',
        geminiApiKey: $('cfgGeminiKey').value.trim(),
        enginePreference: $('cfgEngine').value,
        maxChars: Number($('cfgMaxChars').value) === 1 ? 1 : 0
      });
      applyConfigToUI();
      $('settingsModal').classList.remove('open');
      WOY.showToast('設定已儲存！');
    });

    $('btnTestGas').addEventListener('click', async () => {
      const url = $('cfgGasUrl').value.trim();
      if (!url) {
        WOY.showToast('請先貼上 Google Apps Script 網址');
        return;
      }
      $('btnTestGas').disabled = true;
      $('btnTestGas').textContent = '測試中…';
      try {
        const res = await WOY.pingGas(url);
        if (res.ok) {
          const aiTip = res.hasGeminiKey ? '（後端已設定 Gemini AI 金鑰 ✅）' : '（後端尚未設定 Gemini 金鑰，可於 Apps Script 補上或填本機 Key）';
          WOY.showToast('連線成功！' + aiTip, 4000);
        } else {
          WOY.showToast('連線回傳異常：' + (res.error || '未知錯誤'), 3500);
        }
      } catch (err) {
        WOY.showToast('連線失敗：' + err.message, 4000);
      } finally {
        $('btnTestGas').disabled = false;
        $('btnTestGas').textContent = '測試連線';
      }
    });
  }

  async function startCamera(silent) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      if (!silent) {
        WOY.showToast('此瀏覽器不支援即時鏡頭，請使用「拍照／選圖」按鈕（或確認網址為 HTTPS）', 4000);
      }
      return;
    }

    stopCamera();
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 960 }
        },
        audio: false
      });
      videoEl.srcObject = mediaStream;
      await videoEl.play();
      cameraActive = true;
      uploadedImageEl = null;
      uploadedPreviewEl.classList.add('hidden');
      videoEl.classList.remove('hidden');
      cameraPlaceholder.classList.add('hidden');
      scanOverlay.classList.remove('hidden');
      btnCapture.disabled = false;
      btnCapture.innerHTML = '📸 拍攝並辨識代表字';
    } catch (err) {
      cameraActive = false;
      cameraPlaceholder.classList.remove('hidden');
      if (!silent) {
        const isInsecure = location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1';
        const tip = isInsecure
          ? '手機開啟即時鏡頭需要 HTTPS 網址；您仍可直接點右下角「拍照／選圖」使用系統相機！'
          : '無法開啟相機（請允許相機權限，或改用「拍照／選圖」按鈕）';
        WOY.showToast(tip, 4500);
      }
    }
  }

  function stopCamera() {
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
    }
    cameraActive = false;
  }

  function getScanBoxNormRect() {
    const vpRect = $('cameraViewport').getBoundingClientRect();
    const boxRect = scanBox.getBoundingClientRect();
    if (!vpRect.width || !vpRect.height || !boxRect.width) {
      return { x: 0.2, y: 0.2, w: 0.6, h: 0.6 };
    }
    return {
      x: (boxRect.left - vpRect.left) / vpRect.width,
      y: (boxRect.top - vpRect.top) / vpRect.height,
      w: boxRect.width / vpRect.width,
      h: boxRect.height / vpRect.height
    };
  }

  async function handleCaptureFromViewport() {
    if (uploadedImageEl) {
      await runRecognition(uploadedImageEl, getScanBoxNormRect());
      return;
    }
    if (!cameraActive || !videoEl.videoWidth) {
      await startCamera(false);
      return;
    }
    await runRecognition(videoEl, getScanBoxNormRect());
  }

  function handleFileUpload(ev) {
    const file = ev.target.files && ev.target.files[0];
    if (!file) return;
    ev.target.value = '';

    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = async () => {
        uploadedImageEl = img;
        uploadedPreviewEl.src = reader.result;
        uploadedPreviewEl.classList.remove('hidden');
        videoEl.classList.add('hidden');
        cameraPlaceholder.classList.add('hidden');
        scanOverlay.classList.remove('hidden');
        btnCapture.disabled = false;
        btnCapture.innerHTML = '🔍 重新辨識此照片';

        // 針對系統相機／相簿拍整張字的照片，取較寬鬆的中央框（或直接整張辨識）
        await runRecognition(img, { x: 0.08, y: 0.08, w: 0.84, h: 0.84 });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  async function runRecognition(sourceEl, cropNormRect) {
    setOcrLoading(true, '擷取並強化學習單字跡中…');
    try {
      const images = WOY_OCR.cropAndPreprocess(sourceEl, cropNormRect);
      cropPreviewImg.src = images.jpegDataUrl;

      const result = await WOY_OCR.recognize(images, cfg, (msg) => {
        setOcrLoading(true, msg);
      });

      lastEngineUsed = result.engine || 'ocr';
      showConfirmPanel(result);
      if (result.note) {
        WOY.showToast(result.note, 3800);
      }
    } catch (err) {
      console.error(err);
      lastEngineUsed = 'manual';
      showConfirmPanel({
        word: '',
        candidates: [],
        engineLabel: '請手動輸入確認'
      });
      WOY.showToast('辨識未成功：' + err.message + '，請直接點字框輸入！', 4200);
    } finally {
      setOcrLoading(false);
    }
  }

  function openManualEntry() {
    lastEngineUsed = 'manual';
    cropPreviewImg.src = 'data:image/svg+xml;utf8,' + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120"><rect width="120" height="120" fill="#faf6ee"/><text x="60" y="68" text-anchor="middle" font-size="38" fill="#b83227">✍️</text><text x="60" y="98" text-anchor="middle" font-size="13" fill="#64748b">手動輸入</text></svg>'
    );
    showConfirmPanel({
      word: '',
      candidates: [],
      engineLabel: '手動快速輸入'
    });
    wordInput.focus();
  }

  function showConfirmPanel(result) {
    confirmCard.classList.remove('hidden');
    wordInput.value = result.word || '';
    adjustWordInputSize();
    engineBadge.textContent = result.engineLabel || 'AI 辨識';

    candidatesRow.innerHTML = '';
    const cands = Array.isArray(result.candidates) ? result.candidates : [];
    if (cands.length > 0) {
      const lbl = document.createElement('span');
      lbl.className = 'candidates-label';
      lbl.textContent = '辨識候選字（點選可替換）：';
      candidatesRow.appendChild(lbl);

      cands.forEach((c) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'candidate-chip' + (c === wordInput.value ? ' active' : '');
        chip.textContent = c;
        chip.addEventListener('click', () => {
          wordInput.value = c;
          adjustWordInputSize();
          candidatesRow.querySelectorAll('.candidate-chip').forEach((el) => el.classList.remove('active'));
          chip.classList.add('active');
        });
        candidatesRow.appendChild(chip);
      });
      candidatesRow.classList.remove('hidden');
    } else {
      candidatesRow.classList.add('hidden');
    }

    confirmCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function handleSubmit() {
    const word = WOY.sanitizeWord(wordInput.value);
    if (!word) {
      WOY.showToast('請輸入或掃描有效的年度代表字');
      wordInput.focus();
      return;
    }

    btnSubmitWord.disabled = true;
    const origText = btnSubmitWord.textContent;
    btnSubmitWord.textContent = '送出中…';

    try {
      await WOY.submitWord(cfg, {
        word,
        room: cfg.room,
        student: studentInput.value.trim(),
        reason: reasonInput.value.trim(),
        engine: lastEngineUsed
      });

      // 加入本次已掃描紀錄
      localHistory.unshift({
        word,
        student: studentInput.value.trim(),
        time: new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' })
      });
      renderHistory();

      WOY.showToast(`✨ 已送出【${word}】到班級文字牆！`, 2600);

      // 重設表單
      wordInput.value = '';
      studentInput.value = '';
      reasonInput.value = '';

      if (rapidToggle.checked) {
        confirmCard.classList.add('hidden');
        if (uploadedImageEl) {
          uploadedImageEl = null;
          uploadedPreviewEl.classList.add('hidden');
          if (cameraActive) videoEl.classList.remove('hidden');
        }
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } else {
        confirmCard.classList.add('hidden');
      }
    } catch (err) {
      WOY.showToast('送出失敗：' + err.message, 4000);
    } finally {
      btnSubmitWord.disabled = false;
      btnSubmitWord.textContent = origText;
    }
  }

  function renderHistory() {
    if (localHistory.length === 0) {
      historyCard.classList.add('hidden');
      return;
    }
    historyCard.classList.remove('hidden');
    historyList.innerHTML = '';
    localHistory.slice(0, 15).forEach((item) => {
      const pill = document.createElement('div');
      pill.className = 'history-pill';
      pill.innerHTML = `<strong>${escapeHtml(item.word)}</strong><span>${escapeHtml(item.student || item.time)}</span>`;
      historyList.appendChild(pill);
    });
  }

  function setOcrLoading(show, text) {
    if (show) {
      ocrLoading.classList.remove('hidden');
      ocrLoadingText.textContent = text || '辨識中…';
    } else {
      ocrLoading.classList.add('hidden');
    }
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  window.addEventListener('beforeunload', stopCamera);
  document.addEventListener('DOMContentLoaded', init);
})();
