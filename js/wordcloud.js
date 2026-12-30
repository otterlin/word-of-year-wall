/**
 * 等比例無重疊阿基米德螺旋文字牆排版引擎（js/wordcloud.js）
 * 核心原則：出現次數越多的字，字體越大、越居畫面中心；無重疊、自動適應螢幕尺寸、支援高解析 PNG 匯出
 */
(function (global) {
  const THEME_PALETTES = {
    paper: {
      bg: '#f7f3ea',
      bgAccent: 'rgba(184, 50, 39, 0.05)',
      titleColor: '#1f2428',
      subColor: '#5a626d',
      colors: ['#b83227', '#1f2937', '#1d4ed8', '#2d6a4f', '#9a3412', '#6b21a8', '#0f766e', '#a16207'],
      topGlow: '0 4px 16px rgba(184, 50, 39, 0.16)'
    },
    neon: {
      bg: '#0b1120',
      bgAccent: 'rgba(56, 189, 248, 0.09)',
      titleColor: '#f8fafc',
      subColor: '#94a3b8',
      colors: ['#fbbf24', '#38bdf8', '#fb7185', '#34d399', '#c084fc', '#f472b6', '#2dd4bf', '#fde047'],
      topGlow: '0 0 26px rgba(251, 191, 36, 0.45)'
    },
    festival: {
      bg: '#450a0a',
      bgAccent: 'rgba(251, 191, 36, 0.08)',
      titleColor: '#fef3c7',
      subColor: '#fcd34d',
      colors: ['#fde047', '#fef3c7', '#fb923c', '#fda4af', '#6ee7b7', '#facc15', '#fed7aa', '#fca5a5'],
      topGlow: '0 0 24px rgba(253, 224, 71, 0.42)'
    }
  };

  function hashWord(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return Math.abs(h);
  }

  function createMeasureCtx() {
    const c = document.createElement('canvas');
    return c.getContext('2d');
  }

  function measureBox(ctx, word, fontSize) {
    ctx.font = `900 ${fontSize}px "Noto Serif TC", "LXGW WenKai TC", "DFKai-SB", serif`;
    const m = ctx.measureText(word);
    const padX = Math.max(12, fontSize * 0.18);
    const padY = Math.max(8, fontSize * 0.14);
    const w = Math.max(fontSize * word.length * 0.92, m.width) + padX * 2;
    const h = fontSize * 1.12 + padY * 2;
    return { w, h };
  }

  function intersects(a, b) {
    return !(
      a.x + a.w / 2 <= b.x - b.w / 2 ||
      a.x - a.w / 2 >= b.x + b.w / 2 ||
      a.y + a.h / 2 <= b.y - b.h / 2 ||
      a.y - a.h / 2 >= b.y + b.h / 2
    );
  }

  /**
   * 計算所有字詞在 (width, height) 內的無重疊座標與字體大小
   */
  function computeLayout(words, width, height, themeName) {
    if (!words || words.length === 0 || width < 80 || height < 80) return [];

    const palette = (THEME_PALETTES[themeName] || THEME_PALETTES.paper).colors;
    const sorted = words.slice().sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.word.localeCompare(b.word, 'zh-Hant');
    });

    const maxCount = sorted[0].count;
    const minSide = Math.min(width, height);
    const ctx = createMeasureCtx();

    // 依字數多寡動態估算基準字級
    const n = sorted.length;
    const densityBoost = n <= 6 ? 1.18 : n <= 15 ? 1.04 : n <= 35 ? 0.92 : 0.78;
    const baseMaxFont = Math.min(220, Math.max(72, minSide * 0.30 * densityBoost));
    const baseMinFont = Math.max(24, Math.min(46, baseMaxFont * 0.22));

    // 多階段自動縮放重試，確保所有字（含大於 2 個字的多字詞與成語）都完整落於畫面內不重疊、絕不遺漏
    const scaleAttempts = [1.0, 0.88, 0.76, 0.65, 0.55, 0.45, 0.36, 0.28];
    let bestPlaced = [];

    for (let attemptIdx = 0; attemptIdx < scaleAttempts.length; attemptIdx++) {
      const scale = scaleAttempts[attemptIdx];
      const isLastAttempt = attemptIdx === scaleAttempts.length - 1;
      const maxFont = baseMaxFont * scale;
      const minFont = Math.max(16, baseMinFont * scale);
      const placed = [];
      let allFit = true;

      const cx = width / 2;
      const cy = height / 2;
      const aspect = Math.max(0.75, Math.min(2.1, width / height));
      const safeMarginX = 18;
      const safeMarginY = 16;

      for (let i = 0; i < sorted.length; i++) {
        const item = sorted[i];
        let fontSize;
        if (maxCount <= 1) {
          // 全部都是 1 票時維持適中偏大
          fontSize = Math.round(minFont + (maxFont - minFont) * 0.38);
        } else {
          // 次數越多，字體顯著越大（指數 0.78 讓前幾名極具視覺張力，中段也有清晰層次）
          const norm = (item.count - 1) / (maxCount - 1);
          fontSize = Math.round(minFont + Math.pow(norm, 0.78) * (maxFont - minFont));
        }

        // 多字詞（大於 2 個字以上）依字數平滑調整字級，同時限制最大寬度不超出畫面比例
        const charLen = item.word.length;
        if (charLen >= 6) {
          fontSize = Math.round(fontSize * 0.48);
        } else if (charLen >= 4) {
          fontSize = Math.round(fontSize * 0.58);
        } else if (charLen === 3) {
          fontSize = Math.round(fontSize * 0.68);
        } else if (charLen === 2) {
          fontSize = Math.round(fontSize * 0.84);
        }

        // 依容器寬度自動夾限字級，避免長詞寬度超出螢幕而放不下
        const maxAllowedW = (width - safeMarginX * 2) * (i === 0 ? 0.72 : 0.54);
        const estW = fontSize * Math.max(1, charLen) * 1.05 + 24;
        if (estW > maxAllowedW) {
          fontSize = Math.floor((maxAllowedW - 24) / (Math.max(1, charLen) * 1.05));
        }
        fontSize = Math.max(15, fontSize);

        let box = measureBox(ctx, item.word, fontSize);
        if (box.w > width - safeMarginX * 2) {
          const shrink = (width - safeMarginX * 2) / box.w;
          fontSize = Math.max(14, Math.floor(fontSize * shrink));
          box = measureBox(ctx, item.word, fontSize);
        }

        const h = hashWord(item.word);
        const startAngle = i === 0 ? 0 : ((h % 360) * Math.PI) / 180;

        let chosen = null;
        const maxSteps = 1200;
        const stepRadius = Math.max(3.0, minSide * 0.0058);

        for (let step = 0; step < maxSteps; step++) {
          const r = step === 0 && i === 0 ? 0 : step * stepRadius * 0.30;
          const angle = startAngle + step * 0.31;
          const x = cx + Math.cos(angle) * r * aspect;
          const y = cy + Math.sin(angle) * r;

          if (
            x - box.w / 2 < safeMarginX ||
            x + box.w / 2 > width - safeMarginX ||
            y - box.h / 2 < safeMarginY ||
            y + box.h / 2 > height - safeMarginY
          ) {
            continue;
          }

          const candidate = { x, y, w: box.w, h: box.h };
          let hit = false;
          for (let j = 0; j < placed.length; j++) {
            if (intersects(candidate, placed[j])) {
              hit = true;
              break;
            }
          }

          if (!hit) {
            chosen = candidate;
            break;
          }
        }

        if (!chosen) {
          allFit = false;
          if (!isLastAttempt) {
            break;
          }
          // 最後一輪保底：絕不遺漏任何字詞（包含超過兩個字的長詞），微縮後找畫面內最適位置
          fontSize = Math.max(14, Math.round(fontSize * 0.8));
          box = measureBox(ctx, item.word, fontSize);
          const fallbackX = Math.max(safeMarginX + box.w / 2, Math.min(width - safeMarginX - box.w / 2, cx + Math.cos(startAngle) * (width * 0.34)));
          const fallbackY = Math.max(safeMarginY + box.h / 2, Math.min(height - safeMarginY - box.h / 2, cy + Math.sin(startAngle) * (height * 0.36)));
          chosen = { x: fallbackX, y: fallbackY, w: box.w, h: box.h };
        }

        const color = i === 0 ? palette[0] : palette[(h % (palette.length - 1)) + 1];
        placed.push({
          word: item.word,
          count: item.count,
          entries: item.entries || [],
          rank: i + 1,
          x: chosen.x,
          y: chosen.y,
          w: chosen.w,
          h: chosen.h,
          fontSize,
          color,
          isTop: i === 0
        });
      }

      if (placed.length > bestPlaced.length) {
        bestPlaced = placed;
      }
      if (allFit) {
        bestPlaced = placed;
        break;
      }
    }

    return bestPlaced;
  }

  /**
   * 將計算好的文字牆渲染至 DOM 容器（保留既有節點以呈現平滑位移與放大動畫）
   */
  function renderToDom(container, layout, prevCountMap, onWordClick) {
    const existingMap = new Map();
    container.querySelectorAll('.wc-word').forEach((el) => {
      existingMap.set(el.dataset.word, el);
    });

    const activeWords = new Set(layout.map((d) => d.word));
    // 移除已不存在的字
    existingMap.forEach((el, w) => {
      if (!activeWords.has(w)) {
        el.remove();
      }
    });

    const themeName = document.body.dataset.theme || 'paper';
    const theme = THEME_PALETTES[themeName] || THEME_PALETTES.paper;

    layout.forEach((item) => {
      let el = existingMap.get(item.word);
      const prevCount = prevCountMap.get(item.word) || 0;
      const isNew = prevCount === 0 && prevCountMap.size > 0;
      const isBoosted = prevCount > 0 && item.count > prevCount;

      if (!el) {
        el = document.createElement('div');
        el.className = 'wc-word';
        el.dataset.word = item.word;
        el.innerHTML = `<span class="wc-text"></span><span class="wc-count-badge"></span>`;
        el.addEventListener('click', () => {
          if (onWordClick) onWordClick(item.word);
        });
        container.appendChild(el);
      }

      el.querySelector('.wc-text').textContent = item.word;
      el.querySelector('.wc-count-badge').textContent = item.count + '票';
      el.style.left = `${item.x}px`;
      el.style.top = `${item.y}px`;
      el.style.fontSize = `${item.fontSize}px`;
      el.style.color = item.color;
      el.style.transform = 'translate(-50%, -50%)';
      el.style.zIndex = String(Math.max(1, 40 - item.rank));
      el.style.textShadow = item.isTop ? theme.topGlow : 'none';
      el.title = `【${item.word}】共 ${item.count} 票（點擊檢視同學感言）`;

      el.classList.remove('is-new', 'is-boosted');
      if (isNew) {
        void el.offsetWidth;
        el.classList.add('is-new');
      } else if (isBoosted) {
        void el.offsetWidth;
        el.classList.add('is-boosted');
      }
    });
  }

  /**
   * 匯出高解析度 PNG 文字牆海報（2400 × 1500）
   */
  function exportPosterPng(words, options) {
    const W = 2400;
    const H = 1500;
    const themeName = (options && options.theme) || 'paper';
    const theme = THEME_PALETTES[themeName] || THEME_PALETTES.paper;
    const title = (options && options.title) || '年度代表字文字牆';
    const subtitle = (options && options.subtitle) || '';

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');

    // 背景底色與柔光
    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, W, H);

    const grad = ctx.createRadialGradient(W / 2, H / 2, 100, W / 2, H / 2, W * 0.55);
    grad.addColorStop(0, theme.bgAccent);
    grad.addColorStop(1, 'transparent');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

    // 標題列
    ctx.fillStyle = theme.titleColor;
    ctx.font = '900 58px "Noto Serif TC", "DFKai-SB", serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(title, W / 2, 92);

    if (subtitle) {
      ctx.fillStyle = theme.subColor;
      ctx.font = '700 28px "Noto Sans TC", sans-serif';
      ctx.fillText(subtitle, W / 2, 148);
    }

    // 計算高解析文字牆排版（保留上下邊距）
    const stageTop = 190;
    const stageHeight = H - 280;
    const layout = computeLayout(words, W - 120, stageHeight, themeName);

    layout.forEach((item) => {
      ctx.save();
      ctx.font = `900 ${item.fontSize}px "Noto Serif TC", "LXGW WenKai TC", "DFKai-SB", serif`;
      ctx.fillStyle = item.color;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      if (item.isTop) {
        ctx.shadowColor = item.color;
        ctx.shadowBlur = themeName === 'paper' ? 14 : 28;
      }
      ctx.fillText(item.word, item.x + 60, item.y + stageTop);
      ctx.restore();
    });

    // 底部前三名摘要
    const top3 = words.slice(0, 3).map((w, idx) => `No.${idx + 1}【${w.word}】${w.count}票`).join('   ・   ');
    if (top3) {
      ctx.fillStyle = theme.subColor;
      ctx.font = '700 26px "Noto Sans TC", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(top3, W / 2, H - 50);
    }

    const link = document.createElement('a');
    const safeName = title.replace(/[\\/:*?"<>|]/g, '_');
    link.download = `${safeName}_${new Date().toISOString().slice(0, 10)}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
  }

  global.WOY_CLOUD = {
    THEME_PALETTES,
    computeLayout,
    renderToDom,
    exportPosterPng
  };
})(window);
