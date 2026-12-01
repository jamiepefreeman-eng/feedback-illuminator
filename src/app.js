// Feedback Illuminator — tabs, console connection, signal generator screen, keyboard
// Freeman Creative · 2026
(function () {
  'use strict';
  const FI = window.FI;
  const { $, fc, esc, toast, D, gen, SIM } = FI;

  // ───────── Tabs ─────────
  const TABS = ['feedback', 'autoeq', 'gen', 'console'];
  function showTab(name) {
    for (const t of TABS) {
      $(`tab-${t}`).hidden = t !== name;
      document.querySelector(`.tabs [data-tab="${t}"]`).classList.toggle('on', t === name);
    }
    localStorage.setItem('fi-tab', name);
    requestAnimationFrame(() => {
      if (name === 'feedback') FI.feedback.redraw();
      if (name === 'autoeq') FI.autoeq.redraw();
    });
  }
  document.querySelector('.tabs').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tab]')?.dataset.tab;
    if (t) showTab(t);
  });
  for (const t of TABS) fc.on && fc.on(`menu:tab-${t}`, () => showTab(t));

  // ───────── Console ─────────
  const CON = FI.load('fi-console', { board: 'x32', ip: '' });
  const saveCon = () => FI.save('fi-console', CON);

  function renderConsole() {
    const s = D.status || {};
    const pill = $('deskPill');
    pill.className = 'pill ' + (s.connected ? 'ok' : CON.ip && fc.isDesktop ? 'warn' : '');
    $('deskPillText').textContent = !fc.isDesktop ? 'Console: desktop app only' : s.connected ? `${s.info?.name || s.info?.model || 'Console'} connected` : CON.ip ? 'Console not answering' : 'No console';
    $('conState').className = 'con-state ' + (s.connected ? 'ok' : 'bad');
    $('conState').textContent = !fc.isDesktop
      ? 'Console control needs the desktop app (this is the browser preview). The practice room works here.'
      : s.connected
        ? `Connected to ${s.info?.model || 'the console'}${s.info?.name ? ` “${s.info.name}”` : ''} at ${s.ip}${s.info?.version ? ` · firmware ${s.info.version}` : ''}`
        : CON.ip
          ? `Trying ${CON.ip}… check the network cable and that this computer is on the same network.`
          : 'Not connected. Press Find, or type the console’s IP address.';
    $('conConnect').textContent = s.connected || (CON.ip && s.ip) ? 'Disconnect' : 'Connect';
    $('conBoard').value = CON.board;
    if (document.activeElement !== $('conIp')) $('conIp').value = CON.ip;
  }
  async function connect() {
    const ip = $('conIp').value.trim();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return toast('Type the console’s IP address, e.g. 192.168.1.50 — or press Find', true);
    CON.ip = ip;
    CON.board = $('conBoard').value;
    saveCon();
    D.status = await fc.consoleConnect(CON.board, CON.ip);
    renderConsole();
  }
  $('conConnect').addEventListener('click', async () => {
    if (!fc.isDesktop) return toast('Console control needs the desktop app', true);
    if (D.status && D.status.ip) {
      D.status = await fc.consoleDisconnect();
      CON.ip = '';
      saveCon();
      renderConsole();
    } else connect();
  });
  $('conIp').addEventListener('keydown', (e) => e.key === 'Enter' && connect());
  $('conBoard').addEventListener('change', (e) => {
    CON.board = e.target.value;
    saveCon();
  });
  $('conFind').addEventListener('click', async () => {
    if (!fc.isDesktop) return toast('Console control needs the desktop app', true);
    $('conFound').innerHTML = '<div class="dim">Looking…</div>';
    D.found = await fc.consoleDiscover();
    $('conFound').innerHTML = D.found.length
      ? D.found.map((d, i) => `<button class="btn" data-found="${i}">${esc(d.model || (d.type === 'xair' ? 'X Air' : 'X32'))} “${esc(d.name || '')}” · ${esc(d.ip)}</button>`).join('')
      : '<div class="dim">Nothing answered. Check the cable / Wi-Fi, then type the IP shown on the console’s Setup → Network page.</div>';
  });
  $('conFound').addEventListener('click', (e) => {
    const d = D.found?.[Number(e.target.closest('[data-found]')?.dataset.found)];
    if (!d) return;
    $('conIp').value = d.ip;
    $('conBoard').value = CON.board = d.type;
    connect();
  });
  if (fc.on)
    fc.on('console:event', (ev) => {
      if (ev.type === 'status') {
        D.status = ev;
        renderConsole();
        if (ev.connected) fc.busNames();
        FI.autoeq.refreshTargets();
      } else if (ev.type === 'busName') {
        D.names[`${ev.kind}${ev.n}`] = ev.name;
        clearTimeout(D.nameT);
        D.nameT = setTimeout(() => FI.autoeq.refreshTargets(), 300);
      }
    });

  // ───────── Signal generator ─────────
  const GEN = FI.load('fi-gen', { type: 'pink', level: -30, freq: 1000, dest: 'device', out: '' });
  const saveGen = () => FI.save('fi-gen', GEN);
  const fToX = (f) => Math.log(f / 20) / Math.log(1000);
  const xToF = (x) => Math.round(20 * Math.pow(1000, x));
  async function listGenOuts() {
    const outs = await FI.outputs();
    const canPick = typeof FI.ctx.setSinkId === 'function';
    $('genOut').innerHTML =
      `<option value="">Default output</option>` +
      (canPick ? outs.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Output ${i + 1}`)}</option>`).join('') : '') +
      `<option value="${SIM}">Practice room (simulated)</option>`;
    $('genOut').value = GEN.dest === 'room' ? SIM : GEN.out;
    if (!$('genOut').value) $('genOut').value = '';
  }
  function renderGen() {
    $('genType').value = GEN.type;
    $('genLevel').value = GEN.level;
    $('genLevelV').textContent = `${GEN.level} dBFS`;
    $('genFreq').value = fToX(GEN.freq);
    $('genFreqN').value = GEN.freq;
    $('genFreqRow').hidden = GEN.type !== 'sine';
    $('genPlay').textContent = gen.playing ? '■ Stop' : '▶ Play';
    $('genPlay').classList.toggle('playing', gen.playing);
    $('genPill').hidden = !gen.playing;
    $('genPillText').textContent = gen.playing ? `${gen.SIG[gen.cfg.type]}${gen.cfg.type === 'sine' ? ` ${gen.cfg.freq} Hz` : ''} · ${gen.cfg.level} dBFS` : '';
  }
  $('genType').innerHTML = Object.entries(gen.SIG)
    .map(([k, v]) => `<option value="${k}">${esc(v)}</option>`)
    .join('');
  $('genPlay').addEventListener('click', async () => {
    if (gen.playing) return gen.stop();
    if (FI.autoeq.running) return toast('Auto-EQ is running a test', true);
    if (GEN.dest !== 'room') await gen.setOutputDevice(GEN.out);
    gen.start({ type: GEN.type, level: GEN.level, freq: GEN.freq, dest: GEN.dest });
  });
  $('genType').addEventListener('change', (e) => {
    GEN.type = e.target.value;
    saveGen();
    if (gen.playing) gen.start({ type: GEN.type, fadeIn: 0.3 });
    renderGen();
  });
  $('genLevel').addEventListener('input', (e) => {
    GEN.level = Number(e.target.value);
    saveGen();
    gen.setLevel(GEN.level);
    renderGen();
  });
  const setFreq = (f) => {
    GEN.freq = Math.max(20, Math.min(20000, Math.round(f)));
    saveGen();
    gen.setFreq(GEN.freq);
    renderGen();
  };
  $('genFreq').addEventListener('input', (e) => setFreq(xToF(Number(e.target.value))));
  $('genFreqN').addEventListener('change', (e) => setFreq(Number(e.target.value) || 1000));
  $('genFreqQuick').addEventListener('click', (e) => {
    const f = Number(e.target.closest('[data-f]')?.dataset.f);
    if (f) setFreq(f);
  });
  $('genOut').addEventListener('change', async (e) => {
    if (e.target.value === SIM) GEN.dest = 'room';
    else {
      GEN.dest = 'device';
      GEN.out = e.target.value;
      const ok = await gen.setOutputDevice(GEN.out);
      if (!ok && GEN.out) toast('Couldn’t switch to that output', true);
    }
    saveGen();
    gen.setDest(GEN.dest);
    $('genSimNote').hidden = GEN.dest !== 'room';
  });
  gen.on(renderGen);
  $('genStopTop').addEventListener('click', () => gen.stop());

  // ───────── Keyboard ─────────
  const typing = (el) => el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'button'].includes(el.type)) || el.tagName === 'SELECT');
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      gen.stop(0.15);
      FI.autoeq.stop();
      return;
    }
    if (typing(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'f') FI.feedback.toggleFreeze();
    else if (k === 'n') FI.feedback.applySuggestion();
    else if (k === 'm') FI.feedback.micChange();
    else if (k === 'x') FI.feedback.ignoreAlert();
    else return;
    e.preventDefault();
  });

  // ───────── Start ─────────
  (async function init() {
    if (fc.info) {
      const i = await fc.info();
      $('appVer').textContent = `v${i.version}`;
      document.body.classList.toggle('mac', i.platform === 'darwin');
    }
    listGenOuts();
    renderGen();
    $('genSimNote').hidden = GEN.dest !== 'room';
    renderConsole();
    if (fc.isDesktop) {
      D.status = await fc.consoleStatus();
      if (!D.status.ip && CON.ip) D.status = await fc.consoleConnect(CON.board, CON.ip);
      renderConsole();
    }
    showTab(localStorage.getItem('fi-tab') || 'feedback');
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', listGenOuts);
  })();
})();
