/**
 * 最終年度代表字決選投票與即時開票系統（vote.html）
 * 候選字：樂、好、安、順、新
 * 班級：一年級(15班: 101~115)、二年級(16班: 201~216)、三年級(18班: 301~318)
 */
(function () {
  const $ = (id) => document.getElementById(id);

  const CANDIDATES = ['樂', '好', '安', '順', '新'];
  const GRADE_CONFIG = [
    { name: '一年級', prefix: 1, count: 15 },
    { name: '二年級', prefix: 2, count: 16 },
    { name: '三年級', prefix: 3, count: 18 }
  ];
  const LOCAL_VOTE_KEY = 'woy_final_votes_local_v1';
  const LOCAL_VOTED_FLAG_KEY = 'woy_final_voted_receipt_v1';

  const cfg = WOY.loadConfig();
  const urlParams = new URLSearchParams(window.location.search);
  const initialView = String(urlParams.get('view') || '').toLowerCase();
  const isPublicResultsOnly = initialView === 'public' || initialView === 'readonly';

  let selectedGrade = '一年級';
  let selectedChoice = '';
  let activeClassFilter = '一年級';
  let useLocalFallback = !WOY.isCloudMode(cfg);
  let lastStats = null;
  let pollTimer = null;

  function buildGradeClasses(gradeName) {
    const g = GRADE_CONFIG.find((x) => x.name === gradeName) || GRADE_CONFIG[0];
    const list = [];
    for (let i = 1; i <= g.count; i++) {
      const code = String(g.prefix) + String(i).padStart(2, '0');
      list.push({
        code,
        grade: g.name,
        label: `${code}（${g.name.replace('年級', '年')}${i}班）`
      });
    }
    return list;
  }

  function getAll49Classes() {
    return GRADE_CONFIG.flatMap((g) => buildGradeClasses(g.name));
  }

  function init() {
    if (isPublicResultsOnly) {
      document.body.classList.add('public-vote-view');
    }
    populateClassSelect(selectedGrade);
    bindEvents();

    // 檢查上次是否已於此裝置投票
    checkExistingReceipt();

    // 依據網址決定初始畫面
    if (initialView === 'results' || initialView === 'result' || isPublicResultsOnly) {
      switchTab('results');
    } else {
      switchTab('form');
    }

    refreshStats();
    pollTimer = setInterval(refreshStats, 5000);
  }

  function populateClassSelect(gradeName) {
    const sel = $('classSelect');
    const items = buildGradeClasses(gradeName);
    sel.innerHTML = '<option value="">-- 請選擇班級 --</option>';
    items.forEach((it) => {
      const opt = document.createElement('option');
      opt.value = it.code;
      opt.textContent = it.label;
      sel.appendChild(opt);
    });
  }

  function checkExistingReceipt() {
    if (isPublicResultsOnly) return;
    try {
      const raw = localStorage.getItem(LOCAL_VOTED_FLAG_KEY);
      if (!raw) return;
      const receipt = JSON.parse(raw);
      if (receipt && receipt.choice) {
        showVotedSuccess(receipt);
      }
    } catch (_) {}
  }

  function showVotedSuccess(receipt) {
    $('voteForm').classList.add('hidden');
    $('votedSuccessCard').classList.remove('hidden');
    $('votedStampChar').textContent = receipt.choice;
    const seatTxt = receipt.seat ? ` ${receipt.seat}號` : '';
    $('votedSuccessDesc').textContent = `${receipt.className}${seatTxt} 已完成投票，你投給了「${receipt.choice}」！祝你 2027 年新年快樂！`;
  }

  function resetFormForNextPerson() {
    try {
      localStorage.removeItem(LOCAL_VOTED_FLAG_KEY);
    } catch (_) {}
    selectedChoice = '';
    document.querySelectorAll('.cand-card').forEach((el) => el.classList.remove('selected'));
    $('seatInput').value = '';
    $('noteInput').value = '';
    $('votedSuccessCard').classList.add('hidden');
    $('voteForm').classList.remove('hidden');
  }

  function switchTab(tab) {
    const showRes = tab === 'results';
    $('tabForm').classList.toggle('active', !showRes);
    $('tabResults').classList.toggle('active', showRes);
    $('voteFormPanel').classList.toggle('hidden', showRes);
    $('voteResultsPanel').classList.toggle('hidden', !showRes);
    if (showRes) {
      refreshStats();
    }
  }

  function bindEvents() {
    $('tabForm').addEventListener('click', () => {
      if (isPublicResultsOnly) return;
      switchTab('form');
    });
    $('tabResults').addEventListener('click', () => switchTab('results'));
    $('btnGoResults').addEventListener('click', () => switchTab('results'));
    $('btnVoteNextPerson').addEventListener('click', resetFormForNextPerson);

    // 年級切換
    document.querySelectorAll('.grade-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.grade-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        selectedGrade = btn.dataset.grade;
        populateClassSelect(selectedGrade);
      });
    });

    // 五選一卡片點擊
    document.querySelectorAll('.cand-card').forEach((card) => {
      card.addEventListener('click', () => {
        document.querySelectorAll('.cand-card').forEach((c) => c.classList.remove('selected'));
        card.classList.add('selected');
        selectedChoice = card.dataset.choice;
      });
    });

    // 送出投票
    $('voteForm').addEventListener('submit', handleVoteSubmit);

    // 開票頁操作
    $('btnRefreshResults').addEventListener('click', () => {
      refreshStats();
      WOY.showToast('已更新最新開票數據');
    });

    $('btnCopyResultLink').addEventListener('click', async () => {
      const u = new URL('vote.html', window.location.href);
      u.searchParams.set('view', 'public');
      if (cfg.gasUrl && cfg.gasUrl !== WOY.DEFAULT_CONFIG.gasUrl) {
        u.searchParams.set('gas', cfg.gasUrl);
      }
      try {
        await navigator.clipboard.writeText(u.toString());
        WOY.showToast('已複製「公開開票結果連結」！');
      } catch (_) {
        WOY.showToast('請複製網址：' + u.toString(), 4000);
      }
    });

    $('btnExportVoteCsv').addEventListener('click', exportVoteCsv);

    // 49 班分組篩選
    document.querySelectorAll('#classGridFilter button').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#classGridFilter button').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        activeClassFilter = btn.dataset.gfilter;
        if (lastStats) renderClassMatrix(lastStats);
      });
    });

    // QR 彈窗
    if ($('btnVoteQr')) {
      $('btnVoteQr').addEventListener('click', openVoteQrModal);
    }
    $('btnCloseVoteQr').addEventListener('click', () => $('voteQrModal').classList.remove('open'));
    $('voteQrModal').addEventListener('click', (e) => {
      if (e.target === $('voteQrModal')) $('voteQrModal').classList.remove('open');
    });
    $('btnCopyVoteUrl').addEventListener('click', async () => {
      const url = buildVoteFormUrl();
      try {
        await navigator.clipboard.writeText(url);
        WOY.showToast('已複製全校投票表單網址！');
      } catch (_) {
        WOY.showToast('請手動複製上方網址');
      }
    });
  }

  function buildVoteFormUrl() {
    const u = new URL('vote.html', window.location.href);
    if (cfg.gasUrl && cfg.gasUrl !== WOY.DEFAULT_CONFIG.gasUrl) {
      u.searchParams.set('gas', cfg.gasUrl);
    }
    return u.toString();
  }

  function openVoteQrModal() {
    const url = buildVoteFormUrl();
    $('voteQrUrlText').textContent = url;
    const holder = $('voteQrHolder');
    holder.innerHTML = '';
    if (typeof window.QRCode === 'function') {
      try {
        new window.QRCode(holder, {
          text: url,
          width: 230,
          height: 230,
          colorDark: '#111827',
          colorLight: '#ffffff',
          correctLevel: window.QRCode.CorrectLevel ? window.QRCode.CorrectLevel.M : 0
        });
      } catch (_) {
        renderQrFallback(holder, url);
      }
    } else {
      renderQrFallback(holder, url);
    }
    $('voteQrModal').classList.add('open');
  }

  function renderQrFallback(holder, url) {
    const img = document.createElement('img');
    img.width = 230;
    img.height = 230;
    img.src = `https://api.qrserver.com/v1/create-qr-code/?size=230x230&data=${encodeURIComponent(url)}`;
    holder.appendChild(img);
  }

  async function handleVoteSubmit(e) {
    e.preventDefault();
    const classCode = $('classSelect').value.trim();
    if (!classCode) {
      WOY.showToast('請先選擇你的班級！');
      $('classSelect').focus();
      return;
    }
    if (!selectedChoice) {
      WOY.showToast('請點選一個年度代表字（樂、好、安、順、新）！');
      return;
    }

    const payload = {
      action: 'vote',
      grade: selectedGrade,
      className: classCode,
      seat: $('seatInput').value.trim(),
      choice: selectedChoice,
      note: $('noteInput').value.trim()
    };

    const btn = $('btnSubmitVote');
    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = '投票送出中…';

    try {
      let submittedToCloud = false;
      if (WOY.isCloudMode(cfg) && !useLocalFallback) {
        const res = await WOY.postGas(cfg.gasUrl, payload);
        if (res && res.ok) {
          submittedToCloud = true;
        } else if (res && String(res.error || '').includes('不支援')) {
          useLocalFallback = true;
          $('gasUpgradeBanner').classList.remove('hidden');
        } else {
          throw new Error((res && res.error) || '投票送出失敗');
        }
      }

      if (!submittedToCloud) {
        saveLocalVote(payload);
      }

      const receipt = {
        grade: payload.grade,
        className: payload.className,
        seat: payload.seat,
        choice: payload.choice,
        ts: Date.now()
      };
      try {
        localStorage.setItem(LOCAL_VOTED_FLAG_KEY, JSON.stringify(receipt));
      } catch (_) {}

      showVotedSuccess(receipt);
      WOY.showToast(`🎉 投票成功！你選擇了「${payload.choice}」`, 3000);
      await refreshStats();
    } catch (err) {
      WOY.showToast('投票失敗：' + err.message, 4000);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }

  // ========= 本機暫存模式 =========
  function getLocalVotes() {
    try {
      const arr = JSON.parse(localStorage.getItem(LOCAL_VOTE_KEY) || '[]');
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  }

  function saveLocalVote(v) {
    const arr = getLocalVotes();
    arr.push({
      id: 'LV' + Date.now() + '-' + Math.floor(Math.random() * 1000),
      timestamp: new Date().toISOString(),
      grade: v.grade,
      className: v.className,
      seat: v.seat,
      choice: v.choice,
      note: v.note
    });
    try {
      localStorage.setItem(LOCAL_VOTE_KEY, JSON.stringify(arr));
    } catch (_) {}
  }

  function buildLocalVoteStats() {
    const rows = getLocalVotes();
    const counts = {};
    CANDIDATES.forEach((c) => { counts[c] = 0; });
    const byGrade = {};
    const byClass = {};
    const recentNotes = [];

    rows.forEach((r) => {
      if (!CANDIDATES.includes(r.choice)) return;
      counts[r.choice]++;
      if (r.grade) {
        if (!byGrade[r.grade]) {
          byGrade[r.grade] = { total: 0, counts: {} };
          CANDIDATES.forEach((c) => { byGrade[r.grade].counts[c] = 0; });
        }
        byGrade[r.grade].total++;
        byGrade[r.grade].counts[r.choice]++;
      }
      if (r.className) {
        if (!byClass[r.className]) {
          byClass[r.className] = { grade: r.grade, className: r.className, total: 0, counts: {} };
          CANDIDATES.forEach((c) => { byClass[r.className].counts[c] = 0; });
        }
        byClass[r.className].total++;
        byClass[r.className].counts[r.choice]++;
      }
      if (r.note) recentNotes.push(r);
    });

    recentNotes.reverse();
    return {
      ok: true,
      mode: 'local',
      candidates: CANDIDATES,
      totalVotes: rows.length,
      counts,
      byGrade,
      byClass,
      recentNotes: recentNotes.slice(0, 60)
    };
  }

  // ========= 抓取並渲染即時開票 =========
  async function refreshStats() {
    try {
      let stats = null;
      if (WOY.isCloudMode(cfg) && !useLocalFallback) {
        const res = await WOY.getGas(cfg.gasUrl, { action: 'vote_stats' });
        if (res && res.ok) {
          stats = res;
          stats.mode = 'cloud';
          $('gasUpgradeBanner').classList.add('hidden');
        } else if (res && String(res.error || '').includes('不支援')) {
          useLocalFallback = true;
          $('gasUpgradeBanner').classList.remove('hidden');
          stats = buildLocalVoteStats();
        } else {
          throw new Error((res && res.error) || '讀取失敗');
        }
      } else {
        stats = buildLocalVoteStats();
      }

      lastStats = stats;
      renderStats(stats);
    } catch (err) {
      $('resultsSyncInfo').textContent = '連線暫時中斷：' + err.message;
    }
  }

  function renderStats(stats) {
    const total = stats.totalVotes || 0;
    const counts = stats.counts || {};
    const byClass = stats.byClass || {};
    const activeClasses = Object.keys(byClass).filter((k) => byClass[k] && byClass[k].total > 0).length;

    $('tabTotalVotes').textContent = String(total);
    $('resTotalVotes').textContent = String(total);
    $('resActiveClasses').textContent = `${activeClasses} / 49`;

    const ranked = CANDIDATES.map((c) => ({ word: c, count: Number(counts[c] || 0) }))
      .sort((a, b) => b.count - a.count);

    const top = ranked[0];
    if (total > 0 && top.count > 0) {
      $('resLeaderWord').textContent = top.word;
      $('resLeaderPct').textContent = `${Math.round((top.count / total) * 100)}%`;
    } else {
      $('resLeaderWord').textContent = '—';
      $('resLeaderPct').textContent = '0%';
    }

    const timeStr = new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const modeTxt = stats.mode === 'cloud' ? '☁️ 雲端即時開票' : '💻 本機試投模式';
    $('resultsSyncInfo').textContent = `${modeTxt}｜更新於 ${timeStr}（每 5 秒自動刷新）`;

    // 1. 候選字條狀圖
    const barsEl = $('voteBarsList');
    barsEl.innerHTML = '';
    const maxC = Math.max(1, top.count);
    ranked.forEach((item, idx) => {
      const pct = total > 0 ? ((item.count / total) * 100).toFixed(1) : '0.0';
      const wPct = total > 0 ? Math.max(4, Math.round((item.count / maxC) * 100)) : 0;
      const isLeader = idx === 0 && item.count > 0;
      const row = document.createElement('div');
      row.className = 'vote-bar-item' + (isLeader ? ' is-leader' : '');
      row.innerHTML = `
        <div class="vb-head">
          <div class="vb-char-wrap">
            <span class="vb-char">${item.word}</span>
            ${isLeader ? '<span class="vb-crown">👑 目前領先</span>' : ''}
          </div>
          <div class="vb-meta"><strong>${item.count}</strong> 票（${pct}%）</div>
        </div>
        <div class="vb-track"><div class="vb-fill" style="width:${wPct}%;"></div></div>
      `;
      barsEl.appendChild(row);
    });

    // 2. 各年級分佈表
    const tbody = $('gradeTableBody');
    tbody.innerHTML = '';
    const byGrade = stats.byGrade || {};
    GRADE_CONFIG.forEach((g) => {
      const gd = byGrade[g.name] || { total: 0, counts: {} };
      const gCounts = gd.counts || {};
      let gTop = '—';
      let gMax = 0;
      CANDIDATES.forEach((c) => {
        const v = Number(gCounts[c] || 0);
        if (v > gMax) {
          gMax = v;
          gTop = c;
        }
      });
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><strong>${g.name}</strong></td>
        <td><strong>${gd.total || 0}</strong></td>
        ${CANDIDATES.map((c) => `<td>${Number(gCounts[c] || 0)}</td>`).join('')}
        <td><strong style="color:var(--primary);font-family:var(--font-serif);font-size:17px;">${gMax > 0 ? gTop : '—'}</strong></td>
      `;
      tbody.appendChild(tr);
    });

    // 3. 全校 49 班級矩陣
    renderClassMatrix(stats);

    // 4. 祝福留言
    const notes = stats.recentNotes || [];
    const notesCard = $('notesCard');
    const notesList = $('recentNotesList');
    if (notes.length === 0) {
      notesCard.classList.add('hidden');
    } else {
      notesCard.classList.remove('hidden');
      notesList.innerHTML = '';
      notes.forEach((n) => {
        const div = document.createElement('div');
        div.className = 'entry-item';
        const seatStr = n.seat ? ` ${escapeHtml(n.seat)}號` : '';
        div.innerHTML = `
          <div>
            <div style="margin-bottom:2px;">
              <strong style="font-family:var(--font-serif);font-size:18px;color:var(--primary);margin-right:6px;">【${escapeHtml(n.choice)}】</strong>
              <span style="font-weight:700;">${escapeHtml(n.className)}${seatStr}</span>
            </div>
            <div>${escapeHtml(n.note)}</div>
          </div>
        `;
        notesList.appendChild(div);
      });
    }
  }

  function renderClassMatrix(stats) {
    const grid = $('classMatrixGrid');
    grid.innerHTML = '';
    const byClass = stats.byClass || {};
    const targetClasses = activeClassFilter === 'ALL'
      ? getAll49Classes()
      : buildGradeClasses(activeClassFilter);

    targetClasses.forEach((cls) => {
      const data = byClass[cls.code] || null;
      const total = data ? data.total : 0;
      let topChar = '—';
      let topCnt = 0;
      if (data && data.counts) {
        CANDIDATES.forEach((c) => {
          const v = Number(data.counts[c] || 0);
          if (v > topCnt) {
            topCnt = v;
            topChar = c;
          }
        });
      }
      const card = document.createElement('div');
      card.className = 'class-cell' + (total > 0 ? ' has-votes' : '');
      card.innerHTML = `
        <div class="cc-code">${cls.code}</div>
        <div class="cc-top">${total > 0 ? topChar : '—'}</div>
        <div class="cc-count">${total} 票</div>
      `;
      grid.appendChild(card);
    });
  }

  function exportVoteCsv() {
    if (!lastStats) {
      WOY.showToast('尚無資料可匯出');
      return;
    }
    const header = ['年級', '班級', '總票數', ...CANDIDATES];
    const all49 = getAll49Classes();
    const byClass = lastStats.byClass || {};
    const rows = all49.map((cls) => {
      const d = byClass[cls.code] || { total: 0, counts: {} };
      return [
        cls.grade,
        cls.code,
        d.total || 0,
        ...CANDIDATES.map((c) => Number((d.counts && d.counts[c]) || 0))
      ];
    });
    const csv = [header, ...rows]
      .map((r) => r.map((x) => '"' + String(x).replace(/"/g, '""') + '"').join(','))
      .join('\r\n');
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `年度代表字決選開票統計_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    WOY.showToast('已下載 49 班決選開票 CSV！');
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
