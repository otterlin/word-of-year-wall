/**
 * PDF 掃描作業整批辨識主控程式（batch.html）
 * 支援：多頁 PDF / 多張圖片匯入、全體旋轉 90°、整頁 AI 智慧辨識或拖曳統一框選區域、
 *       逐頁速率保護佇列（含暫停與 429 自動重試）、可編輯檢核卡片、一鍵整批寫入文字牆
 */
(function () {
  const $ = (id) => document.getElementById(id);

  const PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  if (window.pdfjsLib && window.pdfjsLib.GlobalWorkerOptions) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
  }

  let cfg = WOY.loadConfig();
  let pages = []; // [{ id, label, sourceName, pageNo, origCanvas, rotation, thumbUrl, word, candidates, student, reason, engine, status, checked, error }]
  let previewIndex = 0;
  let cropMode = 'full'; // 'full' | 'crop'
  let cropRect = null; // { x, y, w, h } normalized 0..1
  let isDraggingCrop = false;
  let dragStart = null;
  let isRunningBatch = false;
  let isPaused = false;

  // DOM
  const dropZone = $('dropZone');
  const fileInput = $('batchFileInput');
  const parseProgressWrap = $('parseProgressWrap');
  const parseProgressText = $('parseProgressText');
  const parseProgressPct = $('parseProgressPct');
  const parseProgressBar = $('parseProgressBar');
  const setupSection = $('setupSection');
  const reviewSection = $('reviewSection');
  const reviewGrid = $('reviewGrid');
  const previewCanvas = $('previewCanvas');
  const cropStage = $('cropStage');
  const cropRectOverlay = $('cropRectOverlay');
  const stickySubmitBar = $('stickySubmitBar');

  function init() {
    applyConfigToUI();
    bindEvents();
  }

  function applyConfigToUI() {
    cfg = WOY.loadConfig();
    const isCloud = WOY.isCloudMode(cfg);
    $('connectionBadge').textContent = isCloud ? '☁️ 已連線班級文字牆' : '💻 本機試用模式';
    $('connectionBadge').className = 'badge ' + (isCloud ? 'badge-cloud' : 'badge-local');
    $('batchRoomInput').value = cfg.room || '801';
    $('stickyRoomVal').textContent = cfg.room || '801';
    $('batchMaxChars').value = Number(cfg.maxChars) === 1 ? '1' : '0';

    const engineNames = {
      auto: 'Gemini AI 優先（自動降級離線）',
      gemini: 'Gemini Vision AI',
      tesseract: '純離線 OCR'
    };
    $('engineBadgeTop').textContent = engineNames[cfg.enginePreference] || engineNames.auto;

    updateNavLinks();
  }

  function updateNavLinks() {
    const wallUrl = new URL('wall.html', window.location.href);
    const scanUrl = new URL('index.html', window.location.href);
    if (cfg.gasUrl && cfg.gasUrl !== WOY.DEFAULT_CONFIG.gasUrl) {
      wallUrl.searchParams.set('gas', cfg.gasUrl);
      scanUrl.searchParams.set('gas', cfg.gasUrl);
    }
    if (cfg.room) {
      wallUrl.searchParams.set('room', cfg.room);
      scanUrl.searchParams.set('room', cfg.room);
    }
    $('linkToWall').href = wallUrl.toString();
    $('linkToScanner').href = scanUrl.toString();
  }

  function bindEvents() {
    // 班級代碼與字數設定即時同步
    $('batchRoomInput').addEventListener('change', () => {
      const r = $('batchRoomInput').value.trim() || '801';
      cfg = WOY.saveConfig({ room: r });
      $('stickyRoomVal').textContent = r;
      updateNavLinks();
    });

    $('batchMaxChars').addEventListener('change', () => {
      const mc = Number($('batchMaxChars').value) === 1 ? 1 : 0;
      cfg = WOY.saveConfig({ maxChars: mc });
    });

    // 檔案選取 & 拖曳
    fileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length > 0) {
        handleFiles(Array.from(e.target.files));
        e.target.value = '';
      }
    });

    ['dragenter', 'dragover'].forEach((evt) => {
      dropZone.addEventListener(evt, (e) => {
        e.preventDefault();
        dropZone.classList.add('is-dragover');
      });
    });

    ['dragleave', 'drop'].forEach((evt) => {
      dropZone.addEventListener(evt, (e) => {
        e.preventDefault();
        dropZone.classList.remove('is-dragover');
      });
    });

    dropZone.addEventListener('drop', (e) => {
      const files = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
      if (files.length > 0) handleFiles(files);
    });

    // 預覽頁切換
    $('btnPrevPreview').addEventListener('click', () => {
      if (pages.length === 0) return;
      previewIndex = (previewIndex - 1 + pages.length) % pages.length;
      renderPreview();
    });

    $('btnNextPreview').addEventListener('click', () => {
      if (pages.length === 0) return;
      previewIndex = (previewIndex + 1) % pages.length;
      renderPreview();
    });

    // 全體旋轉 90°
    $('btnRotateAll').addEventListener('click', () => {
      if (pages.length === 0) return;
      pages.forEach((p) => {
        p.rotation = (p.rotation + 90) % 360;
        p.thumbUrl = null;
      });
      renderPreview();
      refreshAllThumbnails();
      WOY.showToast('已將全部頁面順時針旋轉 90°');
    });

    // 清空檔案
    $('btnClearFiles').addEventListener('click', () => {
      if (isRunningBatch) {
        isPaused = true;
        isRunningBatch = false;
      }
      pages = [];
      cropRect = null;
      previewIndex = 0;
      setupSection.classList.add('hidden');
      reviewSection.classList.add('hidden');
      stickySubmitBar.classList.add('hidden');
      reviewGrid.innerHTML = '';
      updateCropOverlayUI();
    });

    // 辨識範圍模式切換
    document.querySelectorAll('input[name="cropMode"]').forEach((radio) => {
      radio.addEventListener('change', () => {
        cropMode = radio.value;
        $('modeFullCard').classList.toggle('active', cropMode === 'full');
        $('modeCropCard').classList.toggle('active', cropMode === 'crop');
        $('cropBoxActions').classList.toggle('hidden', cropMode !== 'crop');
        cropStage.classList.toggle('crop-enabled', cropMode === 'crop');
        $('cropTipText').textContent = cropMode === 'crop'
          ? '請在上方預覽圖「按住並拖曳」框出年度代表字欄位（套用至全部頁面）'
          : '目前為「整頁 AI 智慧辨識」模式（如需精準框選特定格子，請點右側「框選固定區域」）';
        updateCropOverlayUI();
      });
    });

    $('btnResetCrop').addEventListener('click', () => {
      cropRect = null;
      updateCropOverlayUI();
    });

    // 拖曳框選事件（支援滑鼠與觸控 Pointer Events）
    cropStage.addEventListener('pointerdown', (e) => {
      if (cropMode !== 'crop' || pages.length === 0) return;
      const pos = getPointerNormPos(e);
      if (!pos) return;
      isDraggingCrop = true;
      dragStart = pos;
      cropRect = { x: pos.x, y: pos.y, w: 0, h: 0 };
      cropStage.setPointerCapture(e.pointerId);
      updateCropOverlayUI();
    });

    cropStage.addEventListener('pointermove', (e) => {
      if (!isDraggingCrop || !dragStart) return;
      const pos = getPointerNormPos(e);
      if (!pos) return;
      cropRect = {
        x: Math.min(dragStart.x, pos.x),
        y: Math.min(dragStart.y, pos.y),
        w: Math.abs(pos.x - dragStart.x),
        h: Math.abs(pos.y - dragStart.y)
      };
      updateCropOverlayUI();
    });

    cropStage.addEventListener('pointerup', () => {
      if (!isDraggingCrop) return;
      isDraggingCrop = false;
      dragStart = null;
      if (cropRect && (cropRect.w < 0.03 || cropRect.h < 0.03)) {
        cropRect = null;
      }
      updateCropOverlayUI();
    });

    // 開始整批辨識 / 暫停 / 重試失敗頁
    $('btnStartBatchOcr').addEventListener('click', () => runBatchOcr(false));
    $('btnRetryFailed').addEventListener('click', () => runBatchOcr(true));
    $('btnPauseBatch').addEventListener('click', () => {
      if (!isRunningBatch) return;
      isPaused = !isPaused;
      $('btnPauseBatch').textContent = isPaused ? '▶️ 繼續辨識' : '⏸ 暫停';
      if (!isPaused) {
        resumeBatchLoop();
      } else {
        WOY.showToast('已暫停整批辨識');
      }
    });

    // 全選有字頁 / 全部取消
    $('btnSelectValid').addEventListener('click', () => {
      pages.forEach((p) => {
        if (WOY.sanitizeWord(p.word)) p.checked = true;
      });
      renderReviewGrid();
      updateSelectedSummary();
    });

    $('btnSelectNone').addEventListener('click', () => {
      pages.forEach((p) => { p.checked = false; });
      renderReviewGrid();
      updateSelectedSummary();
    });

    // 整批送出到文字牆
    $('btnBatchSubmit').addEventListener('click', handleBatchSubmit);

    // 放大預覽彈窗
    $('btnCloseZoom').addEventListener('click', () => $('zoomModal').classList.remove('open'));
    $('zoomModal').addEventListener('click', (e) => {
      if (e.target === $('zoomModal')) $('zoomModal').classList.remove('open');
    });
  }

  function getPointerNormPos(e) {
    const rect = previewCanvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return { x, y };
  }

  function updateCropOverlayUI() {
    if (cropMode !== 'crop' || !cropRect || cropRect.w < 0.01 || cropRect.h < 0.01) {
      cropRectOverlay.classList.add('hidden');
      $('cropStatusText').textContent = '尚未框選，請在左側圖上按住拖曳';
      return;
    }
    const cRect = previewCanvas.getBoundingClientRect();
    const sRect = cropStage.getBoundingClientRect();
    const offsetL = cRect.left - sRect.left;
    const offsetT = cRect.top - sRect.top;

    cropRectOverlay.classList.remove('hidden');
    cropRectOverlay.style.left = `${offsetL + cropRect.x * cRect.width}px`;
    cropRectOverlay.style.top = `${offsetT + cropRect.y * cRect.height}px`;
    cropRectOverlay.style.width = `${cropRect.w * cRect.width}px`;
    cropRectOverlay.style.height = `${cropRect.h * cRect.height}px`;
    $('cropStatusText').textContent = `已框選固定區域（寬 ${Math.round(cropRect.w * 100)}% × 高 ${Math.round(cropRect.h * 100)}%），將套用至全部 ${pages.length} 頁`;
  }

  /**
   * 讀取 PDF 與圖片檔案
   */
  async function handleFiles(fileList) {
    parseProgressWrap.classList.remove('hidden');
    setParseProgress(0, '準備解析檔案…');

    let added = 0;
    try {
      for (let fIdx = 0; fIdx < fileList.length; fIdx++) {
        const file = fileList[fIdx];
        const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
        const isImg = file.type.startsWith('image/');

        if (isPdf) {
          if (!window.pdfjsLib) {
            throw new Error('PDF 解析元件尚未載入完成，請確認網路連線後重試');
          }
          setParseProgress(5, `讀取 PDF：${file.name}…`);
          const arrayBuf = await file.arrayBuffer();
          const pdfDoc = await window.pdfjsLib.getDocument({ data: arrayBuf }).promise;
          const numPages = pdfDoc.numPages;

          for (let pNo = 1; pNo <= numPages; pNo++) {
            const pct = Math.round(((pNo - 1) / numPages) * 100);
            setParseProgress(pct, `解析 ${file.name}：第 ${pNo} / ${numPages} 頁…`);
            const page = await pdfDoc.getPage(pNo);
            const baseVp = page.getViewport({ scale: 1 });
            const maxDim = 1280;
            const scale = Math.min(2.2, maxDim / Math.max(baseVp.width, baseVp.height));
            const vp = page.getViewport({ scale });

            const canvas = document.createElement('canvas');
            canvas.width = Math.round(vp.width);
            canvas.height = Math.round(vp.height);
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            await page.render({ canvasContext: ctx, viewport: vp }).promise;

            pages.push(createPageItem(file.name, pNo, canvas));
            added++;
          }
        } else if (isImg) {
          setParseProgress(Math.round(((fIdx + 1) / fileList.length) * 100), `載入圖片：${file.name}…`);
          const canvas = await loadImageToCanvas(file);
          pages.push(createPageItem(file.name, 1, canvas));
          added++;
        }
      }

      setParseProgress(100, `解析完成！共載入 ${pages.length} 頁作業`);
      setTimeout(() => parseProgressWrap.classList.add('hidden'), 1200);

      if (added === 0) {
        WOY.showToast('未偵測到支援的 PDF 或圖片檔案');
        return;
      }

      setupSection.classList.remove('hidden');
      reviewSection.classList.remove('hidden');
      stickySubmitBar.classList.remove('hidden');
      $('loadedPageCount').textContent = String(pages.length);
      $('btnStartCount').textContent = String(pages.length);
      if (previewIndex >= pages.length) previewIndex = 0;

      renderPreview();
      renderReviewGrid();
      updateSelectedSummary();
      WOY.showToast(`已成功載入 ${added} 頁！可直接點「開始整批辨識」`);
    } catch (err) {
      console.error(err);
      parseProgressWrap.classList.add('hidden');
      WOY.showToast('檔案解析失敗：' + err.message, 4500);
    }
  }

  function createPageItem(sourceName, pageNo, canvas) {
    const idx = pages.length + 1;
    return {
      id: 'P' + Date.now() + '-' + idx + '-' + Math.floor(Math.random() * 1000),
      label: `第 ${idx} 頁`,
      sourceName,
      pageNo,
      origCanvas: canvas,
      rotation: 0,
      thumbUrl: null,
      word: '',
      candidates: [],
      student: '',
      reason: '',
      engine: '',
      status: 'pending', // 'pending' | 'running' | 'done' | 'empty' | 'error' | 'submitted'
      checked: false,
      error: ''
    };
  }

  function loadImageToCanvas(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const maxDim = 1280;
          const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
          const c = document.createElement('canvas');
          c.width = Math.max(64, Math.round(img.naturalWidth * scale));
          c.height = Math.max(64, Math.round(img.naturalHeight * scale));
          const ctx = c.getContext('2d', { willReadFrequently: true });
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, c.width, c.height);
          ctx.drawImage(img, 0, 0, c.width, c.height);
          resolve(c);
        };
        img.onerror = () => reject(new Error('圖片讀取失敗：' + file.name));
        img.src = reader.result;
      };
      reader.onerror = () => reject(new Error('檔案讀取失敗'));
      reader.readAsDataURL(file);
    });
  }

  function getRotatedCanvas(pageItem) {
    const src = pageItem.origCanvas;
    const rot = ((pageItem.rotation % 360) + 360) % 360;
    if (rot === 0) return src;
    const c = document.createElement('canvas');
    if (rot === 90 || rot === 270) {
      c.width = src.height;
      c.height = src.width;
    } else {
      c.width = src.width;
      c.height = src.height;
    }
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate((rot * Math.PI) / 180);
    ctx.drawImage(src, -src.width / 2, -src.height / 2);
    return c;
  }

  function getThumbnailUrl(pageItem) {
    if (pageItem.thumbUrl) return pageItem.thumbUrl;
    const rotCanvas = getRotatedCanvas(pageItem);
    const maxThumb = 280;
    const scale = Math.min(1, maxThumb / Math.max(rotCanvas.width, rotCanvas.height));
    const tc = document.createElement('canvas');
    tc.width = Math.max(40, Math.round(rotCanvas.width * scale));
    tc.height = Math.max(40, Math.round(rotCanvas.height * scale));
    const ctx = tc.getContext('2d');
    ctx.drawImage(rotCanvas, 0, 0, tc.width, tc.height);
    pageItem.thumbUrl = tc.toDataURL('image/jpeg', 0.8);
    return pageItem.thumbUrl;
  }

  function renderPreview() {
    if (pages.length === 0) return;
    const item = pages[previewIndex];
    const rotCanvas = getRotatedCanvas(item);
    previewCanvas.width = rotCanvas.width;
    previewCanvas.height = rotCanvas.height;
    const ctx = previewCanvas.getContext('2d');
    ctx.drawImage(rotCanvas, 0, 0);
    $('previewPageLabel').textContent = `第 ${previewIndex + 1} / ${pages.length} 頁（${item.sourceName}）`;
    requestAnimationFrame(updateCropOverlayUI);
  }

  function refreshAllThumbnails() {
    pages.forEach((p, idx) => {
      const imgEl = document.querySelector(`[data-thumb-idx="${idx}"]`);
      if (imgEl) imgEl.src = getThumbnailUrl(p);
    });
  }

  /**
   * 整批辨識流程（循序執行 + 速率友善間隔 + 429 自動重試）
   */
  let batchQueueIndices = [];
  let batchQueueCursor = 0;

  async function runBatchOcr(onlyFailedOrPending) {
    if (pages.length === 0) return;
    if (cropMode === 'crop' && (!cropRect || cropRect.w < 0.03 || cropRect.h < 0.03)) {
      WOY.showToast('您已選取「框選固定區域」，請先在左側預覽圖拖曳框出代表字位置！', 3800);
      return;
    }

    batchQueueIndices = [];
    pages.forEach((p, idx) => {
      if (!onlyFailedOrPending) {
        if (p.status !== 'submitted') batchQueueIndices.push(idx);
      } else {
        if (p.status === 'pending' || p.status === 'error' || p.status === 'empty') {
          batchQueueIndices.push(idx);
        }
      }
    });

    if (batchQueueIndices.length === 0) {
      WOY.showToast('沒有需要辨識的頁面');
      return;
    }

    batchQueueCursor = 0;
    isRunningBatch = true;
    isPaused = false;
    $('btnStartBatchOcr').disabled = true;
    $('ocrControlRow').classList.remove('hidden');
    $('btnPauseBatch').textContent = '⏸ 暫停';
    $('batchOcrProgressWrap').classList.remove('hidden');

    await resumeBatchLoop();
  }

  async function resumeBatchLoop() {
    const total = batchQueueIndices.length;

    while (batchQueueCursor < total && isRunningBatch && !isPaused) {
      const idx = batchQueueIndices[batchQueueCursor];
      const pct = Math.round((batchQueueCursor / total) * 100);
      setOcrProgress(pct, `正在辨識第 ${idx + 1} 頁（進度 ${batchQueueCursor + 1} / ${total}）…`);

      await recognizeSinglePage(idx);
      batchQueueCursor++;

      // 禮貌性間隔 450ms，避免短時間大量呼叫觸發免費額度限流
      if (batchQueueCursor < total && isRunningBatch && !isPaused) {
        await sleep(450);
      }
    }

    if (batchQueueCursor >= total) {
      isRunningBatch = false;
      $('btnStartBatchOcr').disabled = false;
      setOcrProgress(100, `整批辨識完成！（共處理 ${total} 頁）`);
      updateSelectedSummary();
      const validCount = pages.filter((p) => p.checked && WOY.sanitizeWord(p.word)).length;
      WOY.showToast(`🎉 整批辨識完成！已自動勾選 ${validCount} 筆有效代表字，請檢視後點下方送出`, 4200);
    }
  }

  async function recognizeSinglePage(idx) {
    const p = pages[idx];
    if (!p) return;
    p.status = 'running';
    p.error = '';
    updateReviewCard(idx);

    const rotCanvas = getRotatedCanvas(p);
    const activeCrop = cropMode === 'crop' ? cropRect : null;
    const isFullPage = cropMode === 'full';
    const images = WOY_OCR.preprocessCanvas(rotCanvas, activeCrop);

    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await WOY_OCR.recognize(images, cfg, null, { fullPage: isFullPage });
        p.word = WOY.sanitizeWord(res.word || '');
        p.candidates = Array.isArray(res.candidates) ? res.candidates : [];
        if (res.student && !p.student) p.student = res.student;
        if (res.reason && !p.reason) p.reason = res.reason;
        p.engine = res.engine || 'pdf-batch';
        p.status = p.word ? 'done' : 'empty';
        p.checked = Boolean(p.word);
        updateReviewCard(idx);
        updateSelectedSummary();
        return;
      } catch (err) {
        lastErr = err;
        const msg = String(err && err.message ? err.message : err);
        const isRateLimit = /429|quota|rate|resource_exhausted/i.test(msg);
        if (isRateLimit && attempt < 2) {
          await sleep(2200 * (attempt + 1));
          continue;
        }
        break;
      }
    }

    p.status = 'error';
    p.error = lastErr ? String(lastErr.message || lastErr) : '辨識失敗';
    p.checked = false;
    updateReviewCard(idx);
    updateSelectedSummary();
  }

  function renderReviewGrid() {
    reviewGrid.innerHTML = '';
    pages.forEach((_, idx) => {
      const card = document.createElement('div');
      card.className = 'review-card';
      card.id = `reviewCard-${idx}`;
      reviewGrid.appendChild(card);
      updateReviewCard(idx);
    });
  }

  function updateReviewCard(idx) {
    const p = pages[idx];
    const card = document.getElementById(`reviewCard-${idx}`);
    if (!p || !card) return;

    const statusMap = {
      pending: { text: '待辨識', cls: 'st-pending' },
      running: { text: '⏳ 辨識中…', cls: 'st-running' },
      done: { text: '✅ 已辨識', cls: 'st-done' },
      empty: { text: '⚠️ 未偵測到字', cls: 'st-empty' },
      error: { text: '❌ 失敗', cls: 'st-error' },
      submitted: { text: '🚀 已送出', cls: 'st-submitted' }
    };
    const st = statusMap[p.status] || statusMap.pending;
    card.className = `review-card ${st.cls}` + (p.checked ? ' is-checked' : '');

    const wordLen = (p.word || '').length;
    const inputFont = wordLen <= 2 ? '30px' : wordLen <= 4 ? '22px' : '16px';

    card.innerHTML = `
      <div class="rc-top">
        <label class="rc-check-label">
          <input type="checkbox" class="rc-checkbox" ${p.checked ? 'checked' : ''} ${p.status === 'submitted' ? 'disabled' : ''} />
          <strong>第 ${idx + 1} 頁</strong>
        </label>
        <span class="rc-status ${st.cls}">${st.text}</span>
      </div>
      <div class="rc-body">
        <div class="rc-thumb-wrap" title="點擊放大檢視原稿">
          <img data-thumb-idx="${idx}" src="${getThumbnailUrl(p)}" alt="第 ${idx + 1} 頁縮圖" />
        </div>
        <div class="rc-fields">
          <div class="rc-word-row">
            <input type="text" class="rc-word-input" maxlength="20" placeholder="代表字" value="${escapeAttr(p.word)}" style="font-size:${inputFont};" />
            <div class="rc-mini-actions">
              <button type="button" class="btn btn-secondary btn-sm rc-btn-rot" title="旋轉此頁 90°">🔄</button>
              <button type="button" class="btn btn-secondary btn-sm rc-btn-rerun" title="重新辨識此頁">🔍</button>
            </div>
          </div>
          <div class="rc-cands"></div>
          <input type="text" class="input-field rc-student" maxlength="30" placeholder="座號／姓名（選填）" value="${escapeAttr(p.student)}" />
          <input type="text" class="input-field rc-reason" maxlength="120" placeholder="選擇理由（選填）" value="${escapeAttr(p.reason)}" />
          ${p.error ? `<div class="rc-error">${escapeHtml(p.error)}</div>` : ''}
        </div>
      </div>
    `;

    // 候選字 chips
    const candsEl = card.querySelector('.rc-cands');
    if (p.candidates && p.candidates.length > 1) {
      p.candidates.forEach((c) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'rc-cand-chip' + (c === p.word ? ' active' : '');
        chip.textContent = c;
        chip.addEventListener('click', () => {
          p.word = c;
          p.checked = true;
          updateReviewCard(idx);
          updateSelectedSummary();
        });
        candsEl.appendChild(chip);
      });
    }

    // 綁定卡片互動
    card.querySelector('.rc-checkbox').addEventListener('change', (e) => {
      p.checked = e.target.checked;
      card.classList.toggle('is-checked', p.checked);
      updateSelectedSummary();
    });

    const wordEl = card.querySelector('.rc-word-input');
    wordEl.addEventListener('input', () => {
      p.word = wordEl.value;
      const l = p.word.trim().length;
      wordEl.style.fontSize = l <= 2 ? '30px' : l <= 4 ? '22px' : '16px';
      if (l > 0 && !p.checked && p.status !== 'submitted') {
        p.checked = true;
        card.querySelector('.rc-checkbox').checked = true;
        card.classList.add('is-checked');
      }
      updateSelectedSummary();
    });

    card.querySelector('.rc-student').addEventListener('input', (e) => {
      p.student = e.target.value;
    });
    card.querySelector('.rc-reason').addEventListener('input', (e) => {
      p.reason = e.target.value;
    });

    card.querySelector('.rc-thumb-wrap').addEventListener('click', () => {
      const rotC = getRotatedCanvas(p);
      $('zoomModalTitle').textContent = `第 ${idx + 1} 頁原稿預覽（${p.sourceName}）`;
      $('zoomModalImg').src = rotC.toDataURL('image/jpeg', 0.9);
      $('zoomModal').classList.add('open');
    });

    card.querySelector('.rc-btn-rot').addEventListener('click', () => {
      p.rotation = (p.rotation + 90) % 360;
      p.thumbUrl = null;
      updateReviewCard(idx);
      if (previewIndex === idx) renderPreview();
    });

    card.querySelector('.rc-btn-rerun').addEventListener('click', async () => {
      await recognizeSinglePage(idx);
    });
  }

  function updateSelectedSummary() {
    const valid = pages.filter((p) => p.checked && p.status !== 'submitted' && WOY.sanitizeWord(p.word));
    $('selectedCountVal').textContent = String(valid.length);
    $('btnBatchSubmit').disabled = valid.length === 0;
  }

  async function handleBatchSubmit() {
    const room = $('batchRoomInput').value.trim() || cfg.room || '801';
    cfg = WOY.saveConfig({ room });
    $('stickyRoomVal').textContent = room;

    const toSubmit = pages.filter((p) => p.checked && p.status !== 'submitted' && WOY.sanitizeWord(p.word));
    if (toSubmit.length === 0) {
      WOY.showToast('請至少勾選一筆有效的年度代表字');
      return;
    }

    const btn = $('btnBatchSubmit');
    btn.disabled = true;
    const origText = btn.textContent;
    btn.textContent = '送出中…';

    try {
      const res = await WOY.submitBatchWords(
        cfg,
        toSubmit.map((p) => ({
          word: p.word,
          room,
          student: p.student,
          reason: p.reason,
          engine: p.engine || 'pdf-batch'
        })),
        (msg) => {
          $('submitProgressLabel').textContent = msg;
        }
      );

      toSubmit.forEach((p) => {
        p.status = 'submitted';
        p.checked = false;
      });
      renderReviewGrid();
      updateSelectedSummary();
      $('submitProgressLabel').textContent = `✅ 已送出 ${res.inserted} 筆！`;
      WOY.showToast(`🎉 已整批送出 ${res.inserted} 筆年度代表字到「${room}」文字牆！`, 4500);
    } catch (err) {
      WOY.showToast('整批送出失敗：' + err.message, 4500);
      $('submitProgressLabel').textContent = '';
    } finally {
      btn.textContent = origText;
      updateSelectedSummary();
    }
  }

  function setParseProgress(pct, text) {
    parseProgressPct.textContent = `${pct}%`;
    parseProgressBar.style.width = `${pct}%`;
    parseProgressText.textContent = text;
  }

  function setOcrProgress(pct, text) {
    $('batchOcrProgressPct').textContent = `${pct}%`;
    $('batchOcrProgressBar').style.width = `${pct}%`;
    $('batchOcrProgressText').textContent = text;
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function escapeAttr(s) {
    return escapeHtml(s).replace(/'/g, '&#39;');
  }

  window.addEventListener('resize', () => {
    if (cropMode === 'crop') updateCropOverlayUI();
  });

  document.addEventListener('DOMContentLoaded', init);
})();
