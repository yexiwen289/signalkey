(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const canvas = $('#stage');
  const ctx = canvas.getContext('2d');
  const menu = $('#menu'), hud = $('#hud'), pausePanel = $('#pause'), resultPanel = $('#result');
  const drop = $('#drop'), fileInput = $('#file'), busy = $('#busy'), busyText = $('#busyText');
  const track = $('#track'), trackName = $('#trackName'), trackMeta = $('#trackMeta');
  const startBtn = $('#start'), toast = $('#toast');

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // ===== Infinite numeric difficulty =====
  // Any number (1..20, decimals allowed) maps to REAL chart-generation params.
  // Presets are just shortcuts to specific numbers.
  const PRESET_NUM = { relaxed: 4, normal: 10, strict: 16 };
  const DIFF_CACHE = new Map();

  function difficultyParams(n) {
    const num = clamp(Number(n) || 1, 1, 20);
    const key = num.toFixed(3);
    if (DIFF_CACHE.has(key)) return DIFF_CACHE.get(key);
    // t: 0..1 across 1..20.
    const t = clamp((num - 1) / 19, 0, 1);
    const p = {
      num, label: `${num}`,
      // timing window narrows with difficulty
      perfect: 0.130 - t * 0.075,
      lead: 0.40 - t * 0.18,       // keep >=0.22s so dense notes stay visible
      // chart generation
      confMin: 0.85 - t * 0.55,       // accept weaker peaks as difficulty rises
      thinGap: 0.22 - t * 0.19,       // denser notes
      chordAt: 0.98 - t * 0.42,       // chords start earlier
      chordStep: 0.12 - t * 0.06,     // each extra key needs less confidence
      maxChord: Math.round(2 + t * 3),// 2..5 keys; N keys = N fingers
      groupDense: t > 0.12,           // flick/drag clusters
      weakBoost: t > 0.55,            // sub-peak splitting / envelope interpolation
      interpolate: t > 0.75,          // fill gaps by interpolating weak peaks
    };
    p.good = p.perfect;
    DIFF_CACHE.set(key, p);
    return p;
  }
  const DIFF = {
    relaxed: difficultyParams(PRESET_NUM.relaxed),
    normal: difficultyParams(PRESET_NUM.normal),
    strict: difficultyParams(PRESET_NUM.strict),
  };
  const curDiff = () => difficultyParams(state.diff);
  const INTENSITY = { low: 0.5, mid: 1, high: 1.7 };
  const BAND_COLORS = {
    low: ['#ff5a4d', '#ff9a3c', '#d16bff'],
    mixed: ['#ffffff', '#7fe8ff', '#b9a8ff'],
    high: ['#4fb8ff', '#59ffd0', '#8d7bff'],
  };
  const TYPE_COLOR = {
    tap: '#9fe8ff',
  };

  const state = {
    mode: 'menu', // menu | loading | ready | playing | paused | result
    analysis: null,
    notes: [],
    ripples: [],
    particles: [],
    bonds: [], // transient chord connection flashes
    trail: [],
    events: [],
    heldKeys: new Set(),
    chordPress: new Map(), // chord id -> Set of key codes pressed for it
    score: 0, combo: 0, maxCombo: 0, perfect: 0, good: 0, miss: 0,
    judged: 0, total: 0, shake: 0, flash: 0, missFlash: 0,
    diff: 10, intensity: 'mid', blind: false, autoplay: false, guard: true,
    edit: { on: false, t: 0, win: 3, drag: null, hover: null, selected: null },
    noChord: false, // flatten chord groups into equal-count independent notes
    offset: 0.09, // judgement offset (s): compensates audio output latency
    calibSamples: [], calibDone: false, // auto-calibration from the player's first hits
    currentFile: null, objectUrl: null, chartHash: null, coverUrl: null, pendingCover: null, chartData: null,
    lastTime: 0, raf: 0,
  };

  const audio = new Audio();
  audio.preload = 'auto';

  // ---------- utils ----------
  function showToast(msg, ms = 2200) {
    toast.textContent = msg;
    toast.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => toast.classList.add('hidden'), ms);
  }
  const pick = (arr, t) => arr[Math.floor(t * arr.length) % arr.length];
  // Judgement clock: shifted by the user offset to align with audible output.
  const judgeNow = () => audio.currentTime - state.offset;

  // Dark/dim early -> searing white at hit. Steep curve = high contrast flash.
  const HIT_COLOR = [255, 255, 250];
  function cueColor(baseHex, prog) {
    const r = parseInt(baseHex.slice(1, 3), 16);
    const g = parseInt(baseHex.slice(3, 5), 16);
    const b = parseInt(baseHex.slice(5, 7), 16);
    // Stay clearly visible (full base color) through the whole lead; only snap white at the end.
    const t = clamp((prog - 0.55) / 0.45, 0, 1);
    const mix = t * t;
    return `rgb(${Math.round(r + (HIT_COLOR[0] - r) * mix)},` +
           `${Math.round(g + (HIT_COLOR[1] - g) * mix)},` +
           `${Math.round(b + (HIT_COLOR[2] - b) * mix)})`;
  }

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    canvas.width = Math.floor(window.innerWidth * dpr);
    canvas.height = Math.floor(window.innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  window.addEventListener('resize', resize);
  resize();

  // ---------- peaks[] -> notes ----------
  function classifyPeaks(peaks, diff) {
    const cfg = difficultyParams(diff);
    const CONF_MIN = cfg.confMin;
    // Drop overlapping detections: keep the strongest peak in each tiny cluster.
    const thinned = [];
    for (const p of [...peaks].sort((a, b) => a.seconds - b.seconds)) {
      const last = thinned[thinned.length - 1];
      if (last && p.seconds - last.seconds < cfg.thinGap) {
        if (p.confidence > last.confidence) thinned[thinned.length - 1] = p;
      } else thinned.push(p);
    }
    let sorted = thinned;
    // Weak-peak fallback: for high numeric difficulty, split wide gaps by
    // interpolating sub-peaks from neighbouring onsets so the chart really
    // reaches the requested density even on sparse / weak-onset songs.
    if (cfg.interpolate && sorted.length > 1) {
      const boosted = [];
      for (let k = 0; k < sorted.length; k++) {
        const cur = sorted[k];
        boosted.push(cur);
        const nxt = sorted[k + 1];
        if (!nxt) continue;
        const gap = nxt.seconds - cur.seconds;
        if (gap > cfg.thinGap * 3 && gap < 1.2) {
          const inserts = Math.min(3, Math.floor(gap / (cfg.thinGap * 2)));
          for (let s = 1; s <= inserts; s++) {
            const frac = s / (inserts + 1);
            boosted.push({
              seconds: cur.seconds + gap * frac,
              strength: Math.max(cur.strength, nxt.strength) * (0.45 + 0.25 * Math.random()),
              confidence: Math.max(cfg.confMin + 0.02, Math.min(cur.confidence, nxt.confidence) * 0.8),
              band: cur.band, duration: 0.2, _sub: true,
            });
          }
        }
      }
      sorted = boosted.sort((a, b) => a.seconds - b.seconds);
    }
    const notes = [];
    const ripples = [];
    let i = 0;
    while (i < sorted.length) {
      const p = sorted[i];
      if (p.confidence < CONF_MIN) {
        ripples.push({ seconds: p.seconds, strength: p.strength, band: p.band });
        i++;
        continue;
      }
      // Tap only — every confident peak is a tap. No flick/drag/hold.
      notes.push({ ...p, type: 'tap' });
      i++;
    }
    notes.sort((a, b) => a.seconds - b.seconds);

    // CHORD groups: high-confidence notes are heavy accents -> split into N
    // simultaneous notes (N grows with confidence). Each needs its own key.
    // Only tap-type accents are split; flick/drag keep their own semantics.
    const grouped = [];
    for (const n of notes) {
      if (n.type === 'tap' && n.confidence >= cfg.chordAt) {
        const extra = Math.floor((n.confidence - cfg.chordAt) / cfg.chordStep);
        const count = clamp(2 + extra, 2, cfg.maxChord);
        if (state.noChord) {
          // Flatten into `count` notes staggered in time so ONE finger can hit
          // them in sequence. Total count is identical to the chord version;
          // spacing stays inside the judgement window for fast single-finger chains.
          const gap = 0.075; // 75ms between flattened notes (single-finger friendly)
          for (let k = 0; k < count; k++) {
            grouped.push({ ...n, type: 'tap', seconds: +(n.seconds + k * gap).toFixed(4), flatIndex: k });
          }
        } else {
          const cid = `c${grouped.length}`;
          for (let k = 0; k < count; k++) {
            grouped.push({ ...n, type: 'tap', chord: cid, chordSize: count, chordIndex: k });
          }
        }
      } else {
        grouped.push(n);
      }
    }
    notes.length = 0;
    notes.push(...grouped);
    notes.sort((a, b) => a.seconds - b.seconds || (a.chordIndex || 0) - (b.chordIndex || 0));

    notes.forEach((n, idx) => {
      n.id = idx;
      n.state = 'pending';
      // Each note appears at a random screen location; position carries no judgment meaning.
      n.px = 0.08 + Math.random() * 0.84;
      n.py = 0.16 + Math.random() * 0.60;
    });

    // Chord notes sit on a ring around one shared center, so they read as one
    // simultaneous group rather than scattered single notes.
    const byChord = new Map();
    for (const n of notes) {
      if (!n.chord) continue;
      if (!byChord.has(n.chord)) byChord.set(n.chord, []);
      byChord.get(n.chord).push(n);
    }
    for (const members of byChord.values()) {
      const cx = 0.22 + Math.random() * 0.56;
      const cy = 0.26 + Math.random() * 0.42;
      const R = 0.085;
      members.forEach((m, k) => {
        const ang = -Math.PI / 2 + k * Math.PI * 2 / members.length;
        m.px = clamp(cx + Math.cos(ang) * R, 0.06, 0.94);
        m.py = clamp(cy + Math.sin(ang) * R * 0.8, 0.10, 0.88);
        m.chordCx = cx; m.chordCy = cy;
      });
    }
    ripples.forEach((r) => {
      r.px = 0.08 + Math.random() * 0.84;
      r.py = 0.16 + Math.random() * 0.60;
    });
    return { notes, ripples };
  }

  // Player power estimate (0~18, 2 decimals): average of the top-12 best
  // per-chart scores, each mapped linearly: score/1,000,000 * 18.
  async function refreshPower() {
    const el = $('#powerVal');
    if (!el) return;
    try {
      const r = await fetch('/api/scores');
      const d = await r.json();
      const bests = (d.bests || []).map((s) => clamp(Number(s) || 0, 0, 1000000));
      if (!bests.length) { el.textContent = '0.00'; return; }
      bests.sort((a, b) => b - a);
      const top = bests.slice(0, 12);
      const power = top.reduce((sum, s) => sum + (s / 1000000) * 18, 0) / top.length;
      el.textContent = power.toFixed(2);
    } catch { el.textContent = '0.00'; }
  }

  // Show real generated-chart statistics for the current difficulty.
  function showChartStats() {
    const el = $('#chartStats');
    if (!el) return;
    if (!state.notes.length) { el.textContent = '选择谱面后显示实际统计'; return; }
    const cfg = curDiff();
    const dur = state.analysis ? state.analysis.duration : 0;
    const nps = dur ? state.notes.length / dur : 0;
    const maxChord = Math.max(0, ...state.notes.map((n) => n.chordSize || 0));
    const chords = state.notes.filter((n) => n.chord).length;
    const types = { tap: 0 };
    state.notes.forEach((n) => { if (types[n.type] !== undefined) types[n.type]++; });
    // consistency check: generated density should scale with requested difficulty
    const targetNps = 0.3 + cfg.num * 0.045;
    const ratio = targetNps > 0 ? nps / targetNps : 0;
    const verdict = ratio >= 0.35 && ratio <= 2.5 ? '一致' : (ratio < 0.35 ? '偏易' : '偏难');
    el.textContent =
      `难度 ${cfg.num} · 音符 ${state.notes.length} · ${nps.toFixed(2)} notes/s\n` +
      `TAP ${types.tap} · 多押音符 ${chords}\n` +
      `最大多押 ${maxChord}键(双指判定) · 判定窗 ±${Math.round(cfg.perfect * 1000)}ms · 一致性 ${verdict}`;
  }

  // ---------- netease (optional local module) ----------
  function renderNeteaseResults(songs) {
    const box = $('#neteaseResults');
    if (!songs.length) { box.innerHTML = '<div class="ne-empty">未找到歌曲</div>'; return; }
    box.innerHTML = songs.map((s) => {
      const mm = Math.floor(s.duration / 1000 / 60), ss = Math.floor(s.duration / 1000 % 60);
      return `<button class="ne-item" data-id="${s.id}" data-name="${escapeHtml(s.name)}" data-artist="${escapeHtml(s.artist)}">` +
        `<span class="ne-title"><span class="ne-name">${escapeHtml(s.name)}</span>` +
        `<span class="ne-artist">${escapeHtml(s.artist)}${s.album ? ' · ' + escapeHtml(s.album) : ''}</span></span>` +
        `<span class="ne-dur">${mm}:${String(ss).padStart(2, '0')}</span></button>`;
    }).join('');
    box.querySelectorAll('.ne-item').forEach((btn) => {
      btn.addEventListener('click', () => importNetease(btn.dataset));
    });
  }

  async function importNetease(song) {
    if (state.mode === 'loading') return;
    state.mode = 'loading';
    drop.classList.add('over');
    busy.classList.remove('hidden');
    drop.querySelector('.drop-inner').classList.add('hidden');
    busyText.textContent = '下载到本机并校验音频…';
    try {
      const res = await fetch('/api/netease/import', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: song.id, name: song.name, artist: song.artist }),
      });
      const info = await res.json();
      if (!res.ok || !info.ok) throw new Error(info.error || '导入失败');
      state.pendingCover = info.cover || null;
      // Fetch the local file back as a File and feed the existing DDC pipeline.
      busyText.textContent = '音频已校验 · DDC 正在提取起音…';
      const ares = await fetch(`/api/netease/file/${song.id}`);
      if (!ares.ok) throw new Error('本地音频读取失败');
      const blob = await ares.blob();
      const file = new File([blob], `${song.name}.mp3`, { type: 'audio/mpeg' });
      // bypass cache check: force fresh hash from the downloaded file
      state.mode = 'menu';
      await analyzeFile(file);
    } catch (err) {
      state.mode = 'menu';
      showToast('导入失败：' + (err.message || err).slice(0, 120), 5000);
    } finally {
      busy.classList.add('hidden');
      drop.classList.remove('over');
      drop.querySelector('.drop-inner').classList.remove('hidden');
    }
  }

  // ---------- persistence (local JSON via server) ----------
  function chartHash(file) {
    // Fingerprint: name + size is enough to identify the same audio file.
    const s = `${file.name}|${file.size}`;
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  async function fetchChart(hash) {
    try {
      const r = await fetch(`/api/chart/${hash}`);
      if (!r.ok) return null;
      return await r.json();
    } catch { return null; }
  }
  async function saveAudio(hash, file) {
    try {
      await fetch('/api/audio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Chart-Hash': hash },
        body: file,
      });
    } catch (e) { console.warn('save audio failed', e); }
  }
  async function saveChart(hash, payload) {
    try {
      await fetch('/api/chart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Chart-Hash': hash },
        body: JSON.stringify(payload),
      });
    } catch (e) { console.warn('save chart failed', e); }
  }
  async function saveScore(hash, entry) {
    try {
      await fetch('/api/scores', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Chart-Hash': hash },
        body: JSON.stringify(entry),
      });
    } catch (e) { console.warn('save score failed', e); }
  }
  async function fetchCharts() {
    try {
      const r = await fetch('/api/charts');
      const d = await r.json();
      return d.charts || [];
    } catch { return []; }
  }
  // Load a cached chart directly by hash — fetch its stored audio + chart JSON.
  async function loadChartByHash(hash) {
    if (state.mode === 'loading') return;
    state.mode = 'loading';
    drop.classList.add('over');
    busy.classList.remove('hidden');
    drop.querySelector('.drop-inner').classList.add('hidden');
    busyText.textContent = '载入本地谱面…';
    try {
      const [audioRes, cached] = await Promise.all([
        fetch(`/api/audio/${hash}`),
        fetchChart(hash),
      ]);
      if (!audioRes.ok) throw new Error('该谱面缺少音频缓存，请重新拖入原文件');
      if (!cached) throw new Error('谱面缓存不存在');
      const blob = await audioRes.blob();
      const file = new File([blob], cached.name || hash, { type: blob.type || 'audio/mpeg' });
      state.currentFile = file;
      state.chartHash = hash;
      const { notes, ripples } = buildNotes(cached, state.diff);
      state.chartData = cached;
      state.coverUrl = cached.cover || null;
      await loadChartIntoUI(file, cached.analysis, notes, ripples, true);
    } catch (err) {
      state.mode = 'menu';
      showToast('载入失败：' + (err.message || err).slice(0, 90), 4000);
    } finally {
      busy.classList.add('hidden');
      drop.classList.remove('over');
      drop.querySelector('.drop-inner').classList.remove('hidden');
    }
  }

  async function fetchScores(hash) {
    try {
      const r = await fetch(`/api/scores/${hash}`);
      const d = await r.json();
      return d.scores || [];
    } catch { return []; }
  }

  // Render the library of imported tracks on the home screen.
  async function refreshLibrary() {
    const list = $('#libraryList');
    if (!list) return;
    const charts = await fetchCharts();
    const cnt = $('#libCount'); if (cnt) cnt.textContent = String(charts.length);
    if (!charts.length) {
      list.innerHTML = '<div class="lib-empty">尚无导入谱面 · 拖入音频文件开始</div>';
      return 0;
    }
    list.innerHTML = charts.map((c) => {
      const mm = Math.floor(c.duration / 60), ss = Math.floor(c.duration % 60);
      const dur = `${mm}:${String(ss).padStart(2, '0')}`;
      const best = c.best ? (c.best / 1000000 * 100).toFixed(1) + '%' : '—';
      const noAudio = c.audio === false;
      const tag = noAudio ? ' · 缺音频，需重新拖入' : '';
      return `<button class="lib-item${noAudio ? ' lib-noaudio' : ''}" data-hash="${c.hash}"${noAudio ? ' disabled' : ''}>` +
        `<span class="lib-name">${escapeHtml(stripExt(c.name))}</span>` +
        `<span class="lib-meta">${dur} · ${c.notes} notes · 最佳 ${best}${tag}</span></button>`;
    }).join('');
    list.querySelectorAll('.lib-item:not(.lib-noaudio)').forEach((btn) => {
      btn.addEventListener('click', () => loadChartByHash(btn.dataset.hash));
    });
    return charts.length;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  // Display name without the file extension (mp3 / flac / wav / m4a / ogg).
  const stripExt = (s) => String(s || '').replace(/\.[a-z0-9]{2,5}$/i, '');

  // ---------- upload ----------
  async function loadChartIntoUI(file, data, notes, ripples, cached) {
    state.analysis = data;
    state.notes = notes;
    state.ripples = ripples;
    if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = URL.createObjectURL(file);
    audio.src = state.objectUrl;
    audio.load();

    const counts = notes.reduce((m, n) => (m[n.type] = (m[n.type] || 0) + 1, m), {});
    trackName.textContent = stripExt(file.name);
    trackMeta.textContent = `起音 ${data.peakCount} · 有效音符 ${notes.length} · ` +
      `TAP ${counts.tap || 0} · 涟漪 ${ripples.length}`;
    $('#trackDur').textContent = data.duration.toFixed(1) + 's';
    $('#trackLabel').textContent = stripExt(file.name);
    track.classList.remove('hidden');
    startBtn.disabled = false;
    state.mode = 'ready';
    showToast(cached ? '已从本地缓存载入谱面 · 按空格开始' : '谱面生成完毕 · 按空格开始');
    refreshHistory(); refreshLibrary(); showChartStats();
  }

  async function analyzeFile(file) {
    if (state.mode === 'loading') return;
    state.mode = 'loading';
    state.currentFile = file;
    drop.classList.add('over');
    busy.classList.remove('hidden');
    drop.querySelector('.drop-inner').classList.add('hidden');
    busyText.textContent = '检查本地谱面缓存…';
    const hash = chartHash(file);
    state.chartHash = hash;
    try {
      // 1) cache hit -> skip DDC entirely
      const cached = await fetchChart(hash);
      if (cached && cached.analysis && cached.analysis.peaks) {
        // Re-classify from the stored peaks for the CURRENT difficulty.
        const { notes, ripples } = buildNotes(cached, state.diff);
        state.chartData = cached;
        state.coverUrl = cached.cover || null;
        await loadChartIntoUI(file, cached.analysis, notes, ripples, true);
        return;
      }
      // 2) fresh analysis
      busyText.textContent = 'DDC 正在提取起音…';
      const res = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '分析失败');
      const { notes, ripples } = classifyPeaks(data.peaks || [], state.diff);
      // persist the original audio so it can be picked from the library later
      await saveAudio(hash, file);
      // persist the fully-classified chart so the chord ring positions stay identical
      state.chartData = {
        name: file.name, size: file.size,
        analysis: data, notes, ripples, cover: state.pendingCover, layouts: {},
      };
      await saveChart(hash, state.chartData);
      state.coverUrl = state.pendingCover;
      state.pendingCover = null;
      await loadChartIntoUI(file, data, notes, ripples, false);
    } catch (err) {
      state.mode = 'menu';
      showToast('分析失败：' + (err.message || err).slice(0, 90), 4000);
    } finally {
      busy.classList.add('hidden');
      drop.classList.remove('over');
      drop.querySelector('.drop-inner').classList.remove('hidden');
    }
  }

  drop.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => { if (fileInput.files[0]) analyzeFile(fileInput.files[0]); });
  ['dragenter', 'dragover'].forEach((e) => drop.addEventListener(e, (ev) => {
    ev.preventDefault(); drop.classList.add('over');
  }));
  ['dragleave', 'drop'].forEach((e) => drop.addEventListener(e, (ev) => {
    ev.preventDefault();
    if (e === 'drop' && ev.dataTransfer.files[0]) analyzeFile(ev.dataTransfer.files[0]);
    else drop.classList.remove('over');
  }));
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());

  // ---------- settings ----------
  function bindSeg(sel, key, cb) {
    $(sel).addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      $(sel).querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      state[key] = key === 'diff' ? Number(b.dataset.v) : b.dataset.v;
      cb && cb();
    });
  }
  bindSeg('#difficulty', 'diff', () => {
    // Difficulty rebuilds the chart from the stored peaks.
    if (state.mode !== 'ready' || !state.analysis || !state.analysis.peaks) return;
    const { notes, ripples } = buildNotes(state.chartData || { analysis: state.analysis, layouts: {} }, state.diff);
    state.notes = notes;
    state.ripples = ripples;
    state.total = notes.length;
    const counts = notes.reduce((m, n) => (m[n.type] = (m[n.type] || 0) + 1, m), {});
    trackMeta.textContent = `${state.analysis.duration.toFixed(1)}s · 起音 ${state.analysis.peakCount} · 有效音符 ${notes.length} · ` +
      `TAP ${counts.tap || 0} · 涟漪 ${ripples.length}`;
    $('#noteInfo').textContent = `${curDiff().label} · ${notes.length} notes`;
    showChartStats();
    showToast(`已切换难度：${curDiff().label} · ${notes.length} 音符`);
  });
  bindSeg('#intensity', 'intensity');
  $('#blind').addEventListener('change', (e) => { state.blind = e.target.checked; });
  $('#autoplay').addEventListener('change', (e) => { state.autoplay = e.target.checked; });
  $('#guard').addEventListener('change', (e) => { state.guard = e.target.checked; });
  $('#noChord').addEventListener('change', (e) => {
    state.noChord = e.target.checked;
    if (state.mode !== 'ready' || !state.analysis || !state.analysis.peaks) return;
    // Rebuild from raw peaks so the flattening actually applies.
    const { notes, ripples } = classifyPeaks(state.analysis.peaks, state.diff);
    state.notes = notes; state.ripples = ripples; state.total = notes.length;
    const counts = notes.reduce((m, n) => (m[n.type] = (m[n.type] || 0) + 1, m), {});
    trackMeta.textContent = `${state.analysis.duration.toFixed(1)}s · 起音 ${state.analysis.peakCount} · 有效音符 ${notes.length} · ` +
      `TAP ${counts.tap || 0} · 涟漪 ${ripples.length}`;
    $('#noteInfo').textContent = `${curDiff().label} · ${notes.length} notes`;
    showChartStats();
    showToast(state.noChord ? '已拆分多押为等量单押 · ' + notes.length + ' 音符' : '已恢复多押 · ' + notes.length + ' 音符');
  });
  $('#offset').addEventListener('input', (e) => {
    state.offset = +e.target.value / 1000;
    $('#offsetVal').textContent = (e.target.value >= 0 ? '+' : '') + e.target.value + 'ms';
  });

  async function doNeteaseSearch() {
    const q = $('#neteaseQuery').value.trim();
    if (!q) return;
    $('#neteaseResults').innerHTML = '<div class="ne-empty">搜索中…</div>';
    try {
      const r = await fetch('/api/netease/search?q=' + encodeURIComponent(q));
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || '搜索失败');
      renderNeteaseResults(d.songs || []);
    } catch (err) {
      $('#neteaseResults').innerHTML = '<div class="ne-empty">搜索失败：' + escapeHtml(err.message.slice(0, 60)) + '</div>';
    }
  }
  $('#libRefresh').addEventListener('click', () => {
    refreshLibrary();
    showToast('谱面库已刷新', 1500);
  });

  $('#diffApply').addEventListener('click', () => {
    const raw = parseFloat($('#diffCustom').value);
    if (!Number.isFinite(raw) || raw < 1) { showToast('请输入 ≥1 的数字', 2500); return; }
    state.diff = clamp(raw, 1, 20);
    // clear preset highlight
    document.querySelectorAll('#difficulty button').forEach((b) => b.classList.remove('on'));
    if (state.mode === 'ready' && state.analysis && state.analysis.peaks) {
      const { notes, ripples } = classifyPeaks(state.analysis.peaks, state.diff);
      state.notes = notes; state.ripples = ripples; state.total = notes.length;
      showChartStats();
      showToast(`难度 ${state.diff} 已生成：${notes.length} 音符`, 2500);
    } else {
      showToast(`难度设为 ${state.diff} · 下次载入谱面生效`, 2500);
    }
  });

  $('#neteaseBtn').addEventListener('click', doNeteaseSearch);
  $('#neteaseQuery').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); doNeteaseSearch(); }
  });

  startBtn.addEventListener('click', () => startGame());
  $('#replay').addEventListener('click', () => startGame());
  $('#back').addEventListener('click', () => backToMenu());
  $('#exportT').addEventListener('click', exportTrajectory);

  // ---------- game flow ----------
  function startGame() {
    if (!state.analysis || state.mode === 'loading') return;
    state.notes.forEach((n) => { n.state = 'pending'; n.mashed = false; });
    state.ripples.forEach((r) => { r.done = false; r.fired = false; });
    state.particles = [];
    state.bonds = [];
    state.trail = [];
    state.events = [];
    state.score = 0; state.combo = 0; state.maxCombo = 0;
    state.perfect = 0; state.good = 0; state.miss = 0; state.judged = 0;
    state.shake = 0; state.flash = 0; state.missFlash = 0;
    state.heldKeys.clear();
    state.chordPress.clear();
    state.calibSamples = []; state.calibDone = state.autoplay;
    // reset result animation elements for a clean replay
    $('#scoreBar').style.width = '0%';
    $('#barPerfect').style.width = '0%';
    $('#barMiss').style.width = '0%';
    $('#rGrade').textContent = '—';
    for (const k in hudLast) delete hudLast[k];
    state.total = state.notes.length;
    // Kill focus on any checkbox/button so keys never toggle UI or type into inputs.
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    state.mode = 'playing';
    menu.classList.add('hidden');
    resultPanel.classList.add('hidden');
    hud.classList.remove('hidden');
    audio.currentTime = 0;
    audio.play().catch(() => showToast('音频播放被拦截，请再按一次开始'));
    state.lastTime = 0;
    cancelAnimationFrame(state.raf);
    state.raf = requestAnimationFrame(loop);
  }

  function backToMenu() {
    audio.pause();
    cancelAnimationFrame(state.raf);
    state.mode = 'ready';
    hud.classList.add('hidden');
    resultPanel.classList.add('hidden');
    pausePanel.classList.add('hidden');
    menu.classList.remove('hidden');
    refreshHistory(); refreshLibrary();
  }

  // Phigros ranks, by SCORE with the special Full-Combo (blue V) override.
  // φ: 1,000,000 (All Perfect). V: 960k+. S: 920k+. A: 880k+. B: 820k+. C: 700k+. F: <700k.
  // Blue V (Full Combo) overrides everything except φ, regardless of score.
  function gradeOf(score, miss) {
    if (score >= 1000000) return 'φ';
    if (miss === 0) return 'V'; // blue V / Full Combo
    if (score >= 960000) return 'V';
    if (score >= 920000) return 'S';
    if (score >= 880000) return 'A';
    if (score >= 820000) return 'B';
    if (score >= 700000) return 'C';
    return 'F';
  }

  // Count-up a number into an element over `dur` ms.
  function countUp(el, target, dur, fmt) {
    const t0 = performance.now();
    const step = (t) => {
      const p = clamp((t - t0) / dur, 0, 1);
      const eased = 1 - Math.pow(1 - p, 3);
      el.textContent = fmt(target * eased);
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  function finish() {
    audio.pause();
    state.mode = 'result';
    hud.classList.add('hidden');
    resultPanel.classList.remove('hidden');
    const acc = state.total ? state.perfect / state.total * 100 : 0;
    const total = state.total || 1;
    const score = Math.round(state.score);
    const grade = gradeOf(score, state.miss);

    // Track identity
    const name = state.currentFile ? stripExt(state.currentFile.name) : '—';
    $('#rTrack').textContent = name;
    const dur = state.analysis ? state.analysis.duration.toFixed(1) : '0.0';
    $('#rTrackMeta').textContent = `${dur}s · ${total} NOTES · ${curDiff().label}`;
    $('#rPower').textContent = ((score / 1000000) * 18).toFixed(2);

    // Animated figures
    countUp($('#rScore'), score, 900, (v) => Math.round(v).toLocaleString());
    countUp($('#rCombo'), state.maxCombo, 700, (v) => String(Math.round(v)));
    countUp($('#rAcc'), acc, 900, (v) => v.toFixed(1) + '%');
    $('#rCounts').textContent = `${state.perfect} / ${state.miss}`;
    $('#rGrade').textContent = grade;
    $('#lgP').textContent = state.perfect;
    $('#lgM').textContent = state.miss;

    // Score bar + judgement distribution (next frame so CSS transition runs)
    requestAnimationFrame(() => {
      $('#scoreBar').style.width = clamp(state.score / 1000000 * 100, 0, 100) + '%';
      $('#barPerfect').style.width = (state.perfect / total * 100) + '%';
      $('#barMiss').style.width = (state.miss / total * 100) + '%';
    });

    // Persist this run, then refresh the history panel.
    if (state.chartHash) {
      saveScore(state.chartHash, {
        score, acc: +acc.toFixed(2),
        grade, combo: state.maxCombo,
        perfect: state.perfect, miss: state.miss,
        diff: state.diff, offset: Math.round(state.offset * 1000),
        autoplay: state.autoplay,
      }).then(() => { refreshHistory(); refreshPower(); });
    }
  }

  // Load and render the score history for the currently loaded chart.
  async function refreshHistory() {
    const el = $('#history');
    if (!el) return;
    if (!state.chartHash) { el.textContent = '尚未载入谱面'; return; }
    const scores = await fetchScores(state.chartHash);
    if (!scores.length) { el.textContent = '暂无成绩记录'; return; }
    const best = scores.reduce((a, b) => (b.score > a.score ? b : a));
    const sorted = [...scores].sort((a, b) => (b._at || '').localeCompare(a._at || ''));
    const runs = sorted.slice(0, 5).map((s) => {
      const t = s._at ? new Date(s._at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
      return `${t}  ${s.score.toLocaleString()}  ${s.grade}  ${s.acc}%${s.autoplay ? ' [AUTO]' : ''}`;
    }).join('\n');
    el.textContent = `最佳 ${best.score.toLocaleString()} · ${best.grade} · ${scores.length} 次\n${runs}`;
  }

  function exportTrajectory() {
    const data = {
      score: Math.round(state.score), maxCombo: state.maxCombo,
      perfect: state.perfect, good: state.good, miss: state.miss,
      events: state.events,
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `pulse_trajectory_${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function noteCenter(n) {
    return { x: window.innerWidth * n.px, y: window.innerHeight * n.py };
  }

  // Build notes for a difficulty from cached peaks, applying any saved custom
  // arrangement (per-note px/py) for this difficulty. Layouts are stored in the
  // chart JSON as an array aligned to note order, so they survive reloads.
  function buildNotes(cached, diff) {
    const { notes, ripples } = classifyPeaks((cached.analysis && cached.analysis.peaks) || [], diff);
    // Full arranged note list takes precedence: it supports add/delete, not just moves.
    // noChord mode always regenerates from peaks so flattening applies.
    const arranged = state.noChord ? null : (cached.arranged && cached.arranged[String(diff)]);
    if (Array.isArray(arranged) && arranged.length) {
      const custom = arranged.map((n, i) => ({ ...n, id: i, state: 'pending', mashed: false }));
      return { notes: custom, ripples };
    }
    // Legacy position-only layout (index aligned) still honoured.
    const layout = (cached.layouts || {})[String(diff)];
    if (Array.isArray(layout)) {
      notes.forEach((n, i) => {
        const p = layout[i];
        if (p && typeof p.px === 'number') {
          n.px = p.px; n.py = p.py;
          if (n.chord && typeof p.cx === 'number') { n.chordCx = p.cx; n.chordCy = p.cy; }
        }
      });
    }
    return { notes, ripples };
  }

  function onHitKey(code) {
    const now = judgeNow();
    const d = curDiff();

    let target = null, best = Infinity;
    for (const n of state.notes) {
      if (n.state !== 'pending') continue;
      const dt = now - n.seconds;
      if (Math.abs(dt) <= d.good && Math.abs(dt) < best) { best = Math.abs(dt); target = n; }
    }

    if (!target) {
      // Anti-mash: a press during a note's preview window marks that note as
      // "mashed". It still must be hit on time, but scores only 85%.
      const lead = state.blind ? 0.12 : d.lead;
      if (state.guard) {
        let preview = null, pd = Infinity;
        for (const n of state.notes) {
          if (n.state !== 'pending') continue;
          const dt = n.seconds - now; // >0 means note is still approaching
          if (dt > 0 && dt <= lead && dt < pd) { pd = dt; preview = n; }
        }
        if (preview) {
          if (!preview.mashed) {
            preview.mashed = true;
            state.events.push({ t: +now.toFixed(3), note: preview.id, type: preview.type,
              code, verdict: 'mash', x: +noteCenter(preview).x.toFixed(1), y: +noteCenter(preview).y.toFixed(1) });
          }
          const c = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
          spawnBurst(c, 0.2, 'mixed', false, true);
          return;
        }
      }
      // No note in window: still learn timing from the nearest pending note so
      // large latency can be calibrated (those presses otherwise never hit anything).
      let near = null, nd = Infinity;
      for (const n of state.notes) {
        if (n.state !== 'pending') continue;
        const err = now - n.seconds;
        if (err > -0.06 && err < 0.35 && Math.abs(err) < nd) { nd = Math.abs(err); near = n; }
      }
      if (near) collectCalibration(now - near.seconds);
      const c = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
      spawnBurst(c, 0.2, 'mixed', false, true);
      return;
    }

    const off = now - target.seconds;
    collectCalibration(off); // learn remaining bias from the player's first hits

    // CHORD sweep: when the nearest note is a chord, the first key arms and the
    // second key clears EVERY pending note in the window (all chords at once).
    // Plain single notes are judged immediately by a single key.
    if (target.chord) {
      let armed = state.chordPress.get('__sweep');
      if (!armed) { armed = new Set(); state.chordPress.set('__sweep', armed); }
      armed.add(code);
      if (armed.size >= 2) {
        const hits = state.notes.filter(
          (n) => n.state === 'pending' && Math.abs(now - n.seconds) <= d.good
        );
        const budget = Math.max(6, Math.floor(90 / Math.max(1, hits.length)));
        const cids = new Set();
        for (const n of hits) {
          registerHit(n, 'perfect', code, now, budget);
          if (n.chord) cids.add(n.chord);
        }
        for (const cid of cids) spawnChordFlash(cid, now);
        state.chordPress.clear();
      }
      return;
    }
    state.chordPress.clear(); // plain hit resets any stale arm
    registerHit(target, 'perfect', code, now);
  }

  // Rolling auto-calibration: continuously learn the residual bias from the
  // player's recent hits and nudge offset until the median error ~= 0.
  // Widened to +/-350ms so large output latency (Bluetooth/monitor) is captured.
  const CALIB_KEEP = 20;
  function collectCalibration(err) {
    if (state.autoplay) return;
    if (Math.abs(err) > 0.35) return; // ignore wild mistimed presses
    // Store the ABSOLUTE latency estimate (residual + current offset), not the
    // shrinking residual. Otherwise stale samples lag the offset and oscillate.
    state.calibSamples.push(err + state.offset);
    if (state.calibSamples.length > CALIB_KEEP) state.calibSamples.shift();
    const n = state.calibSamples.length;
    if (n < 8) return;
    if (n > 8 && (n - 8) % 4 !== 0) return;
    const sorted = [...state.calibSamples].sort((a, b) => a - b);
    const med = sorted[Math.floor(n / 2)]; // median = robust latency estimate
    if (Math.abs(med - state.offset) < 0.004) return;
    const before = state.offset;
    state.offset = clamp(med, -0.2, 0.4);
    state.calibDone = true;
    const ms = Math.round(state.offset * 1000);
    const slider = $('#offset');
    if (slider) slider.value = String(ms);
    const label = $('#offsetVal');
    if (label) label.textContent = (ms >= 0 ? '+' : '') + ms + 'ms';
    if (Math.abs(state.offset - before) >= 0.008) {
      showToast(`判定偏移已校准：${ms >= 0 ? '+' : ''}${ms}ms`, 1600);
    }
  }

  // Shared settlement for key-hit notes and auto-judged DRAG notes.
  function registerHit(n, verdict, code, now, budget, mashed) {
    const center = noteCenter(n);
    n.state = verdict;
    state.judged++;
    state.events.push({
      t: +now.toFixed(3), note: n.id, type: n.type,
      code: code || 'held', verdict, x: +center.x.toFixed(1), y: +center.y.toFixed(1),
    });
    if (verdict === 'miss') {
      state.combo = 0; state.miss++;
      state.missFlash = 1; // full-screen red flash
    } else {
      // No Good tier here -> no 0.65 judgement share and no combo points.
      // Every note is an equal 1,000,000/total share; full combo = 1,000,000.
      const total = state.total || 1;
      const penalized = mashed || n.mashed;
      state.combo++;
      state.maxCombo = Math.max(state.maxCombo, state.combo);
      if (verdict === 'perfect') state.perfect++; else state.good++;
      state.score += (1000000 / total) * (penalized ? 0.85 : 1);
      // NO center text on Perfect — feedback is a golden burst at the note itself.
      spawnGoldBurst(center, n.confidence, budget);
      state.trail.push({ x: center.x, y: center.y, life: penalized ? 0.7 : 1.4, weak: penalized });
    }
    updateHud();
  }

  const hudEls = {};
  const hudLast = {};
  function updateHud() {
    if (!hudEls.score) {
      hudEls.score = $('#score'); hudEls.combo = $('#combo'); hudEls.mult = $('#mult');
      hudEls.acc = $('#acc'); hudEls.progress = $('#progressFill'); hudEls.noteInfo = $('#noteInfo');
    }
    const set = (key, el, val) => {
      if (hudLast[key] !== val) { el.textContent = val; hudLast[key] = val; }
    };
    set('score', hudEls.score, Math.round(state.score).toLocaleString());
    set('combo', hudEls.combo, String(state.combo));
    set('mult', hudEls.mult, 'x' + (1 + Math.min(state.combo, 100) * 0.005).toFixed(2));
    const done = state.perfect + state.good + state.miss;
    set('acc', hudEls.acc, (done ? state.perfect / done * 100 : 100).toFixed(1) + '%');
    const pw = (audio.duration ? audio.currentTime / audio.duration * 100 : 0).toFixed(1) + '%';
    if (hudLast.progress !== pw) { hudEls.progress.style.width = pw; hudLast.progress = pw; }
    set('noteInfo', hudEls.noteInfo, `${curDiff().label} · ${state.notes.length} notes`);
  }

  // ---------- particles ----------
  const MAX_PARTICLES = 220;
  // Ring-buffer style: when the pool is full, drop the OLDEST particles so a
  // new hit ALWAYS gets visible feedback, even on absurdly dense charts.
  function pushParticle(p) {
    if (state.particles.length >= MAX_PARTICLES) state.particles.splice(0, state.particles.length - MAX_PARTICLES + 1);
    state.particles.push(p);
  }
  function spawnBurst(center, strength, band, big, weak) {
    const k = INTENSITY[state.intensity];
    const colors = BAND_COLORS[band] || BAND_COLORS.mixed;
    const count = Math.floor((weak ? 4 : 7 + strength * 14) * k);
    if (strength >= 0.7 && !weak) {
      if (state.intensity !== 'low') state.shake = Math.min(14, state.shake + 7 * strength * k);
      pushParticle({ type: 'shock', x: center.x, y: center.y, r: 8, life: 0.6, max: 0.6, color: colors[0], big });
    }
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = (weak ? 40 : 90 + strength * 260) * (0.4 + Math.random() * 0.9) * k;
      pushParticle({
        type: 'dot', x: center.x, y: center.y,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        life: 0.4 + Math.random() * 0.5, max: 0.9,
        size: (weak ? 1 : 1.3 + Math.random() * 2.6) * k,
        color: pick(colors, Math.random()),
      });
    }
  }

  // Golden Perfect feedback — all particles/shock are gold, no center text.
  const GOLD = ['#ffe98a', '#ffd24a', '#fff4c2', '#ffb832'];
  function spawnGoldBurst(center, confidence, budget) {
    const k = INTENSITY[state.intensity];
    // `budget` is the per-note particle allowance for a chord group, so every
    // member of a simultaneous group gets a visible burst (not just the first two).
    const want = budget != null ? budget : Math.floor((8 + confidence * 14) * k);
    const count = Math.max(3, Math.floor(want));
    pushParticle({ type: 'shock', x: center.x, y: center.y, r: 8, life: 0.5, max: 0.5, color: '#ffd24a', big: false });
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = (110 + confidence * 220) * (0.4 + Math.random() * 0.9) * k;
      pushParticle({
        type: 'dot', x: center.x, y: center.y,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        life: 0.35 + Math.random() * 0.45, max: 0.8,
        size: (1.4 + Math.random() * 2.4) * k,
        color: pick(GOLD, Math.random()),
      });
    }
  }

  // A single bright connection flash across the whole chord group.
  function spawnChordFlash(cid, now) {
    const members = state.notes.filter((n) => n.chord === cid);
    if (!members.length || members[0].chordCx === undefined) return;
    const W = window.innerWidth, H = window.innerHeight;
    state.bonds.push({ cx: W * members[0].chordCx, cy: H * members[0].chordCy, pts, life: 0.45, max: 0.45 });
  }

  // ---------- render ----------
  // Cover art cache: one Image per URL, loaded once.
  const coverImgs = new Map();
  function getCoverImage(url) {
    if (!url) return null;
    if (!coverImgs.has(url)) {
      const img = new Image();
      img.src = url;
      img.onload = () => { img._ready = true; };
      coverImgs.set(url, img);
    }
    const img = coverImgs.get(url);
    return img._ready ? img : null;
  }
  function drawBackground(w, h) {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#070a18'); g.addColorStop(0.6, '#0a0e22'); g.addColorStop(1, '#05060d');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    // Cover art as a dimmed, blurred backdrop.
    const img = getCoverImage(state.coverUrl);
    if (img) {
      ctx.save();
      ctx.globalAlpha = 0.20;
      ctx.filter = 'blur(28px) saturate(0.7)';
      const scale = Math.max(w / img.width, h / img.height);
      const dw = img.width * scale, dh = img.height * scale;
      ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
      ctx.restore();
    }
  }


  // CHORD visual: a connector web joining the simultaneous notes to a shared
  // center + a converging hub ring. Reads as "press N keys together".
  function drawChordLinks(now, w, h) {
    const d = curDiff();
    const lead = state.blind ? 0.12 : d.lead;
    const groups = new Map();
    for (const n of state.notes) {
      if (!n.chord || n.state !== 'pending') continue;
      const dt = n.seconds - now;
      if (dt > lead || dt < -d.good - 0.1) continue;
      if (!groups.has(n.chord)) groups.set(n.chord, []);
      groups.get(n.chord).push(n);
    }
    for (const members of groups.values()) {
      const prog = clamp(1 - (members[0].seconds - now) / lead, 0, 1);
      const cue = clamp((prog - 0.35) / 0.65, 0, 1);
      const cuePow = cue * cue * cue;
      const cx = w * members[0].chordCx, cy = h * members[0].chordCy;
      ctx.save();
      ctx.strokeStyle = '#c8f24a'; ctx.shadowColor = '#c8f24a'; ctx.shadowBlur = 8 + cuePow * 16;
      ctx.lineWidth = 1 + cuePow * 2;
      ctx.globalAlpha = 0.32 + cuePow * 0.5;
      // Chord signature: connecting spokes from hub to each member.
      for (const m of members) {
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(w * m.px, h * m.py);
        ctx.stroke();
      }
      ctx.beginPath(); ctx.arc(cx, cy, 8 + cuePow * 16, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }
  }

  function drawNotes(now, w, h) {
    const d = curDiff();
    const lead = state.blind ? 0.12 : d.lead;
    for (const n of state.notes) {
      if (n.state !== 'pending') continue;
      const dt = n.seconds - now;
      if (dt > lead || dt < -d.good - 0.1) continue;
      const prog = clamp(1 - dt / lead, 0, 1);
      const x = w * n.px, y = h * n.py;
      const base = TYPE_COLOR[n.type];
      const color = n.mashed ? '#6b7280' : cueColor(base, prog);
      const cue = clamp((prog - 0.35) / 0.65, 0, 1);
      const cuePow = cue * cue * cue;
      // Keep whole lead clearly visible: high base alpha, brighten at the end.
      const alpha = clamp(0.7 + cuePow * 0.3, 0, 1);
      // Fixed target ring: the moment the shrinking shape merges into it = hit now.
      const TARGET_R = 18;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.shadowColor = color; ctx.shadowBlur = 10 + cuePow * 20;
      ctx.strokeStyle = color; ctx.fillStyle = color;
      ctx.lineWidth = 2.5 + cue * 1.5;

      if (n.type === 'tap') {
        // Static target ring (dashed feel via alpha), brightens near hit.
        ctx.globalAlpha = alpha * (0.5 + cuePow * 0.5);
        ctx.lineWidth = 1.5 + cuePow * 2;
        ctx.beginPath(); ctx.arc(x, y, TARGET_R, 0, Math.PI * 2); ctx.stroke();
        ctx.globalAlpha = alpha;
        // Shrinking ring converges to TARGET_R exactly at prog=1.
        const r = 46 - prog * (46 - TARGET_R);
        ctx.lineWidth = 2.5 + cue * 2;
        ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke();
        ctx.globalAlpha = alpha * 0.25;
        ctx.beginPath(); ctx.arc(x, y, TARGET_R * 0.55, 0, Math.PI * 2); ctx.fill();
      } else {
        // Target ring; scattered dots gather onto it at prog=1.
        ctx.globalAlpha = alpha * (0.5 + cuePow * 0.5); ctx.lineWidth = 1.5 + cuePow;
        ctx.beginPath(); ctx.arc(x, y, TARGET_R, 0, Math.PI * 2); ctx.stroke();
        ctx.globalAlpha = alpha;
        for (let k = 0; k < 5; k++) {
          const ang = k * Math.PI * 2 / 5;
          const spread = (1 - prog) * 46 + TARGET_R;
          const dx = Math.cos(ang) * spread, dy = Math.sin(ang) * spread;
          ctx.globalAlpha = alpha * (0.5 + 0.1 * k);
          ctx.beginPath(); ctx.arc(x + dx, y + dy, 3.5, 0, Math.PI * 2); ctx.fill();
        }
      }

      // Arrival pulse: a crisp white flash exactly at the hit instant.
      if (prog > 0.88) {
        const k = clamp((prog - 0.88) / 0.12, 0, 1);
        ctx.globalAlpha = k * 0.9;
        ctx.shadowColor = '#ffffff'; ctx.shadowBlur = 26;
        ctx.fillStyle = '#ffffff'; ctx.strokeStyle = '#ffffff';
        ctx.beginPath(); ctx.arc(x, y, TARGET_R * 0.9, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = k * 0.55; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(x, y, TARGET_R + 6 + (1 - k) * 14, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.restore();
    }
  }

  function drawRipples(now, w, h) {
    for (const r of state.ripples) {
      const dt = now - r.seconds;
      if (dt < 0 || dt > 1.2) continue;
      const x = w * r.px, y = h * r.py;
      ctx.save();
      ctx.globalAlpha = 0.12 * (1 - dt / 1.2);
      ctx.strokeStyle = BAND_COLORS[r.band][0]; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(x, y, 10 + dt * 90, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }
  }

  const MAX_TRAIL = 60;
  function drawTrail(dt) {
    const pts = state.trail;
    if (!pts.length) return;
    // No connecting lines — scattered hit points only. Lines between random
    // on-screen hits created a confusing spider web on dense charts.
    ctx.save();
    for (const p of pts) {
      p.life -= dt;
      ctx.globalAlpha = clamp(p.life, 0, 1) * (p.weak ? 0.3 : 0.8);
      ctx.fillStyle = p.weak ? '#8b98c4' : '#dcd4ff';
      ctx.beginPath(); ctx.arc(p.x, p.y, p.weak ? 1.6 : 3, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
    state.trail = state.trail.filter((p) => p.life > 0).slice(-MAX_TRAIL);
  }

  function drawBonds(dt) {
    if (!state.bonds.length) return;
    ctx.save();
    ctx.strokeStyle = '#ffe98a'; ctx.shadowColor = '#ffd24a'; ctx.shadowBlur = 18;
    ctx.lineCap = 'round';
    for (const b of state.bonds) {
      b.life -= dt;
      if (b.life <= 0) continue;
      const p = b.life / b.max;
      ctx.globalAlpha = p * 0.9;
      ctx.lineWidth = 2 + p * 4;
      for (const pt of b.pts) {
        ctx.beginPath(); ctx.moveTo(b.cx, b.cy); ctx.lineTo(pt.x, pt.y); ctx.stroke();
        ctx.fillStyle = '#fff4c2';
        ctx.beginPath(); ctx.arc(pt.x, pt.y, 4 + p * 6, 0, Math.PI * 2); ctx.fill();
      }
      ctx.fillStyle = '#ffd24a';
      ctx.beginPath(); ctx.arc(b.cx, b.cy, 6 + p * 10, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
    state.bonds = state.bonds.filter((b) => b.life > 0);
  }

  function drawParticles(dt) {
    if (!state.particles.length) return;
    ctx.save();
    for (const p of state.particles) {
      p.life -= dt;
      if (p.life <= 0) continue;
      if (p.type === 'shock') {
        p.r += 620 * dt;
        ctx.globalAlpha = (p.life / p.max) * 0.7;
        ctx.strokeStyle = p.color; ctx.lineWidth = p.big ? 5 : 2.5;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2); ctx.stroke();
      } else {
        p.x += p.vx * dt; p.y += p.vy * dt;
        p.vy += 160 * dt; p.vx *= 0.985;
        ctx.globalAlpha = clamp(p.life / p.max, 0, 1);
        ctx.fillStyle = p.color;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2); ctx.fill();
      }
    }
    ctx.restore();
    state.particles = state.particles.filter((p) => p.life > 0);
  }

  function loop(ts) {
    if (state.mode !== 'playing') return;
    const now = audio.currentTime;
    const jn = now - state.offset; // judgement + visual clock
    const dt = Math.min(0.05, state.lastTime ? now - state.lastTime : 0.016);
    state.lastTime = now;
    const w = window.innerWidth, h = window.innerHeight;

    // Tap-only: plain miss detection past the Good window.
    const d = curDiff();
    for (const n of state.notes) {
      if (n.state !== 'pending') continue;
      const late = jn - n.seconds;
      if (state.autoplay) {
        if (late >= 0) registerHit(n, 'perfect', 'auto', jn);
        continue;
      }
      if (late > d.good) {
        n.state = 'miss'; state.miss++; state.judged++; state.combo = 0;
        state.missFlash = 1; // full-screen red flash
        updateHud();
      }
    }

    ctx.save();
    if (state.shake > 0.2) {
      ctx.translate((Math.random() - 0.5) * state.shake, (Math.random() - 0.5) * state.shake);
      state.shake *= 0.86;
    }
    drawBackground(w, h);
    drawRipples(jn, w, h);
    drawChordLinks(jn, w, h);
    drawNotes(jn, w, h);
    drawTrail(dt);
    drawBonds(dt);
    drawParticles(dt);
    if (state.missFlash > 0.01) {
      // Full-screen red flash on Miss.
      ctx.fillStyle = `rgba(224,57,48,${state.missFlash * 0.38})`;
      ctx.fillRect(-20, -20, w + 40, h + 40);
      state.missFlash *= 0.82;
    }
    ctx.restore();

    updateHud();
    if (audio.ended || (state.analysis && now >= state.analysis.duration - 0.05)) {
      finish();
      return;
    }
    state.raf = requestAnimationFrame(loop);
  }

  // ---------- keyboard ----------
  // Block browser defaults for gameplay keys: no scrolling, no quick-find, no type-ahead.
  window.addEventListener('keydown', (e) => {
    if (state.mode === 'playing' || state.mode === 'paused') {
      // Keep only system combos (devtools/save) and F-keys; block everything else.
      const isSystem = e.metaKey || e.ctrlKey || e.altKey || /^F\d+$/.test(e.code);
      if (!isSystem) e.preventDefault();
    } else if (e.code === 'Space') {
      // Only block Space outside gameplay (it would re-trigger a focused button).
      // Arrow keys / PageUp / PageDown stay free so the menu & result can scroll.
      e.preventDefault();
    }
    if (state.mode === 'edit') {
      if (e.code === 'Escape') exitEditor();
      return;
    }
    if (state.mode === 'menu') {
      if (state.mode === 'menu' && !startBtn.disabled && ['Space','Enter','NumpadEnter'].includes(e.code)) startGame();
      return;
    }
    if (state.mode === 'ready') {
      if (['Space','Enter','NumpadEnter'].includes(e.code)) startGame();
      return;
    }
    if (state.mode === 'playing') {
      if (e.code === 'Escape') {
        audio.pause(); state.mode = 'paused'; pausePanel.classList.remove('hidden');
        state.heldKeys.clear(); return;
      }
      if (e.code === 'KeyR') { startGame(); return; }
      if (state.autoplay) return; // auto play drives all notes; ignore judgement keys
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // Track held state for DRAG auto-judgement (include repeats — key stays down).
      state.heldKeys.add(e.code);
      if (e.repeat) return;
      onHitKey(e.code);
      return;
    }
    if (state.mode === 'paused') {
      if (e.code === 'Escape') {
        pausePanel.classList.add('hidden'); state.mode = 'playing';
        audio.play(); state.raf = requestAnimationFrame(loop);
      } else if (e.code === 'KeyR') { pausePanel.classList.add('hidden'); startGame(); }
      else if (e.code === 'KeyQ') backToMenu();
      return;
    }
    if (state.mode === 'result') {
      if (e.code === 'KeyR') startGame();
      else if (e.code === 'KeyQ') backToMenu();
    }
  });

  window.addEventListener('keyup', (e) => { state.heldKeys.delete(e.code); });
  window.addEventListener('blur', () => { state.heldKeys.clear(); });

  // idle menu background
  (function idle() {
    if (state.mode === 'edit') {
      const w = window.innerWidth, h = window.innerHeight;
      drawEditor(w, h);
    } else if (state.mode === 'menu' || state.mode === 'ready' || state.mode === 'loading') {
      const w = window.innerWidth, h = window.innerHeight;
      drawBackground(w, h);
      const t = performance.now() / 1000;
      ctx.save();
      ctx.globalAlpha = 0.07;
      ctx.strokeStyle = '#c8f24a'; ctx.lineWidth = 1;
      for (let i = 0; i < 6; i++) {
        ctx.beginPath();
        ctx.arc(w / 2, h * 0.45, 80 + i * 46 + Math.sin(t + i) * 8, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }
    requestAnimationFrame(idle);
  })();

  // ===== note arrangement editor =====
  const editorEl = $('#editor');
  const editTimeSlider = $('#editTime');
  let editorRaf = 0;

  function enterEditor() {
    if (state.mode !== 'ready' || !state.notes.length) return;
    state.mode = 'edit';
    editorEl.classList.remove('hidden');
    const dur = (state.analysis && state.analysis.duration) || 60;
    editTimeSlider.max = String(dur.toFixed(1));
    editTimeSlider.value = '0';
    state.edit.t = 0;
    state.edit.drag = null;
    menu.classList.add('hidden');
    showToast('编排模式：拖拽移动 · 双击空白新增 · 右键删除 · 滚轮跳时间');
  }

  function exitEditor() {
    state.mode = 'ready';
    editorEl.classList.add('hidden');
    menu.classList.remove('hidden');
    state.edit.drag = null;
  }

  function editorVisibleNotes(w, h) {
    const t = state.edit.t, win = state.edit.win;
    return state.notes.filter((n) => Math.abs(n.seconds - t) <= win);
  }

  function noteHitTest(mx, my, w, h) {
    const vis = editorVisibleNotes(w, h);
    // chord centers first (grab whole group)
    const seen = new Set();
    for (const n of vis) {
      if (!n.chord || seen.has(n.chord)) continue;
      seen.add(n.chord);
      if (n.chordCx === undefined) continue;
      const cx = w * n.chordCx, cy = h * n.chordCy;
      if (Math.hypot(mx - cx, my - cy) <= 16) return { type: 'chord', cid: n.chord };
    }
    // nearest note
    let best = null, bd = 18;
    for (const n of vis) {
      const c = noteCenter(n);
      const d = Math.hypot(mx - c.x, my - c.y);
      if (d < bd) { bd = d; best = n; }
    }
    return best ? { type: 'note', note: best } : null;
  }

  $('#editBtn').addEventListener('click', enterEditor);
  $('#editExit').addEventListener('click', exitEditor);
  $('#editReset').addEventListener('click', () => {
    state.edit.drag = null; state.edit.selected = null;
    if (state.chartData) {
      if (state.chartData.arranged) delete state.chartData.arranged[String(state.diff)];
      if (state.chartData.layouts) delete state.chartData.layouts[String(state.diff)];
    }
    const { notes, ripples } = classifyPeaks((state.analysis && state.analysis.peaks) || [], state.diff);
    state.notes = notes; state.ripples = ripples; state.total = notes.length;
    saveChart(state.chartHash, state.chartData).then(() => showToast('已重置为自动编排'));
  });
  $('#editSave').addEventListener('click', async () => {
    if (!state.chartData || !state.chartHash) { showToast('无谱面可保存'); return; }
    state.chartData.arranged = state.chartData.arranged || {};
    state.chartData.arranged[String(state.diff)] = state.notes.map((n) => ({
      seconds: +n.seconds.toFixed(4), type: n.type,
      px: +n.px.toFixed(4), py: +n.py.toFixed(4)
      , ...(n.chord ? { chord: n.chord, chordSize: n.chordSize, chordIndex: n.chordIndex,
        chordCx: n.chordCx === undefined ? undefined : +n.chordCx.toFixed(4),
        chordCy: n.chordCy === undefined ? undefined : +n.chordCy.toFixed(4) } : {})
      , ...(n.strength === undefined ? {} : { strength: n.strength, confidence: n.confidence, band: n.band })
    }));
    await saveChart(state.chartHash, state.chartData);
    showToast('编排已保存 · ' + state.notes.length + ' 音符 · 难度 ' + curDiff().label);
  });
  editTimeSlider.addEventListener('input', (e) => {
    state.edit.t = +e.target.value;
  });

  function deleteNote(n) {
    if (!n) return;
    if (n.chord) {
      const cid = n.chord;
      state.notes = state.notes.filter((x) => x.chord !== cid);
    } else {
      state.notes = state.notes.filter((x) => x !== n);
    }
    state.notes.forEach((x, i) => { x.id = i; });
    state.total = state.notes.length;
    state.edit.selected = null;
    $('#noteInfo').textContent = `${curDiff().label} · ${state.notes.length} notes`;
    showToast('已删除 · 剩余 ' + state.notes.length + ' 音符');
  }

  function addNote(mx, my) {
    const w = window.innerWidth, h = window.innerHeight;
    const n = {
      id: state.notes.length, seconds: +state.edit.t.toFixed(3), type: 'tap',
      px: clamp(mx / w, 0.05, 0.95), py: clamp(my / h, 0.06, 0.94),
      strength: 1, confidence: 1, band: 'mixed', state: 'pending', custom: true,
    };
    state.notes.push(n);
    state.notes.sort((a, b) => a.seconds - b.seconds);
    state.notes.forEach((x, i) => { x.id = i; });
    state.total = state.notes.length;
    state.edit.selected = n;
    $('#noteInfo').textContent = `${curDiff().label} · ${state.notes.length} notes`;
    showToast('已新增音符 @ ' + state.edit.t.toFixed(1) + 's · 共 ' + state.notes.length + ' 音符');
  }

  canvas.addEventListener('mousedown', (e) => {
    if (state.mode !== 'edit') return;
    const w = window.innerWidth, h = window.innerHeight;
    const hit = noteHitTest(e.clientX, e.clientY, w, h);
    if (e.button === 2) { // right click -> delete
      e.preventDefault();
      if (hit && hit.type === 'note') deleteNote(hit.note);
      return;
    }
    if (!hit) { state.edit.selected = null; return; }
    state.edit.selected = hit.type === 'note' ? hit.note : null;
    if (hit.type === 'chord') {
      const members = state.notes.filter((n) => n.chord === hit.cid);
      state.edit.drag = { type: 'chord', cid: hit.cid, members,
        startX: e.clientX, startY: e.clientY,
        cx: members[0].chordCx, cy: members[0].chordCy };
    } else {
      state.edit.drag = { type: 'note', note: hit.note,
        startX: e.clientX, startY: e.clientY, px: hit.note.px, py: hit.note.py };
    }
  });
  canvas.addEventListener('mousemove', (e) => {
    if (state.mode !== 'edit') return;
    const w = window.innerWidth, h = window.innerHeight;
    const drag = state.edit.drag;
    if (!drag) {
      const hit = noteHitTest(e.clientX, e.clientY, w, h);
      canvas.style.cursor = hit ? 'grab' : 'default';
      return;
    }
    canvas.style.cursor = 'grabbing';
    const dx = (e.clientX - drag.startX) / w, dy = (e.clientY - drag.startY) / h;
    if (drag.type === 'chord') {
      const cx = clamp(drag.cx + dx, 0.12, 0.88), cy = clamp(drag.cy + dy, 0.18, 0.82);
      for (const m of drag.members) {
        const ox = m.px - drag.cx, oy = m.py - drag.cy;
        m.px = clamp(cx + ox, 0.05, 0.95); m.py = clamp(cy + oy, 0.06, 0.94);
        m.chordCx = cx; m.chordCy = cy;
      }
    } else {
      drag.note.px = clamp(drag.px + dx, 0.05, 0.95);
      drag.note.py = clamp(drag.py + dy, 0.06, 0.94);
    }
  });
  canvas.addEventListener('contextmenu', (e) => { if (state.mode === 'edit') e.preventDefault(); });
  canvas.addEventListener('dblclick', (e) => {
    if (state.mode !== 'edit') return;
    const hit = noteHitTest(e.clientX, e.clientY, window.innerWidth, window.innerHeight);
    if (!hit) addNote(e.clientX, e.clientY);
  });
  window.addEventListener('mouseup', () => { if (state.edit.drag) state.edit.drag = null; });
  canvas.addEventListener('wheel', (e) => {
    if (state.mode !== 'edit') return;
    e.preventDefault();
    const dur = +editTimeSlider.max || 60;
    state.edit.t = clamp(state.edit.t + (e.deltaY > 0 ? 0.5 : -0.5), 0, dur);
    editTimeSlider.value = String(state.edit.t);
  }, { passive: false });

  function drawEditor(w, h) {
    drawBackground(w, h);
    const t = state.edit.t, win = state.edit.win;
    const vis = editorVisibleNotes(w, h);
    // chord links + centers
    const seen = new Set();
    ctx.save();
    for (const n of vis) {
      if (!n.chord || seen.has(n.chord)) continue;
      seen.add(n.chord);
      const members = vis.filter((m) => m.chord === n.chord);
      if (n.chordCx !== undefined) {
        const cx = w * n.chordCx, cy = h * n.chordCy;
        ctx.strokeStyle = '#c8f24a'; ctx.globalAlpha = 0.45; ctx.lineWidth = 1;
        for (const m of members) {
          ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(w * m.px, h * m.py); ctx.stroke();
        }
        ctx.globalAlpha = 0.9; ctx.fillStyle = '#c8f24a';
        ctx.beginPath(); ctx.arc(cx, cy, 6, 0, Math.PI * 2); ctx.fill();
      }
    }
    // notes: color by time distance (near = bright)
    for (const n of vis) {
      const c = noteCenter(n);
      const near = 1 - Math.abs(n.seconds - t) / win;
      ctx.globalAlpha = 0.35 + near * 0.6;
      ctx.fillStyle = n.custom ? '#c8f24a' : (n.mashed ? '#6b7280' : '#9fe8ff');
      ctx.beginPath(); ctx.arc(c.x, c.y, n.chord ? 7 : 9, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = '#050706'; ctx.lineWidth = 1.5; ctx.stroke();
      if (state.edit.selected === n) {
        ctx.globalAlpha = 0.9; ctx.strokeStyle = '#ffe98a'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(c.x, c.y, 14, 0, Math.PI * 2); ctx.stroke();
      }
    }
    ctx.restore();
    $('#editTimeVal').textContent = t.toFixed(1) + 's';
    $('#editNoteCount').textContent = String(vis.length);
  }

  // Populate the library / history on first load.
  // Retry a few times: the desktop shell starts the Python server asynchronously,
  // so the first fetch can race ahead of it and return an empty list.
  (function bootstrap() {
    let tries = 0;
    const tick = async () => {
      const count = await refreshLibrary();
      if (tries++ < 15 && (!count || count === 0)) {
        // Desktop shell's Python server may need 5-10s (torch import) before
        // /api/charts responds. Keep polling until data appears or timeout.
        setTimeout(tick, 1000);
      }
    };
    tick();
    refreshHistory();
    refreshPower();
  })();
})();
