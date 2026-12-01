// Feedback Illuminator — anti-feedback engine: input, modes, desk control, practice room, screen.
// Same engine as FC Theatre; the detection itself lives in fb-core.js (pure DSP).
(function () {
  'use strict';
  const FI = window.FI;
  const { $, fc, esc, fmtHz, toast, ctx, now, D, deskOn, MAIN, SIM } = FI;
  const { Detector, NotchPlanner } = window.FBCore;
  const gen = FI.gen;

  // ───────── Settings (this computer) ─────────
  const CFG = FI.load('fi-feedback', { mode: 'off', deviceId: '', channel: 'sum', refChannel: 'none', sens: 0.5, bands: [4, 5, 6], sets: {}, current: '' });
  const saveCfg = () => FI.save('fi-feedback', CFG);
  const MODE_LABEL = { off: 'Off', suggest: 'Suggest', live: 'Live', ringout: 'Ring-out' };

  const st = {
    det: null,
    planner: new NotchPlanner({ bands: CFG.bands }),
    stream: null,
    nodes: [],
    an: null,
    refAn: null,
    genAn: null,
    frame: null,
    ref: null,
    timer: null,
    frozen: false,
    paused: false, // held still by Auto-EQ while it measures
    last: null,
    alert: null, // { f, score, seenAt, suspect }
    ignored: [],
    lastHit: new Map(),
    log: [],
    level: 0,
    disp: null,
    lastWarnToast: 0,
    drawTick: 0,
    sim: false,
  };
  const octDist = (a, b) => Math.abs(Math.log2(a / b));

  function log(msg, cls = '') {
    st.log.unshift({ t: new Date().toTimeString().slice(0, 8), msg, cls });
    if (st.log.length > 120) st.log.pop();
    renderLog();
  }

  // ───────── Input ─────────
  function stopInput() {
    clearInterval(st.timer);
    st.timer = null;
    st.nodes.forEach((n) => {
      try {
        n.disconnect();
      } catch {}
    });
    st.nodes = [];
    if (st.simLink) {
      try {
        st.simLink.src.disconnect(st.simLink.to);
      } catch {}
      st.simLink = null;
    }
    if (st.stream) st.stream.getTracks().forEach((t) => t.stop());
    st.stream = null;
    st.sim = false;
    st.det = null;
    st.last = null;
    st.alert = null;
    st.refAn = null;
    renderAlert();
    renderStatus();
  }

  async function startInput() {
    stopInput();
    if (CFG.mode === 'off') return;
    await FI.resume().catch(() => {});
    let src;
    try {
      if (CFG.deviceId === SIM) {
        st.sim = true;
        const room = FI.room();
        room.setGain(Number($('fbSimGain').value));
        room.listen($('fbSimListen').checked);
        src = room.mainFeed;
      } else {
        st.stream = await FI.openInput(CFG.deviceId);
        src = ctx.createMediaStreamSource(st.stream);
        st.nodes.push(src);
        listDevices();
      }
    } catch (e) {
      log(`Can’t open the audio input: ${e.message}`, 'bad');
      toast('Can’t open that audio input — check the device and microphone permission', true, 6000);
      return;
    }
    const keep = [];
    const pick = FI.pickChannel(src, CFG.channel, keep);
    st.nodes.push(...keep);
    if (st.sim) st.simLink = { src, to: keep[0] };
    const mk = () => {
      const a = ctx.createAnalyser();
      a.fftSize = 8192;
      a.smoothingTimeConstant = 0;
      return a;
    };
    const an = mk();
    pick.connect(an);
    const sink = ctx.createGain();
    sink.gain.value = 0;
    an.connect(sink);
    sink.connect(ctx.destination); // keeps the graph pulling audio
    st.nodes.push(an, sink);
    st.an = an;
    // Optional playback reference on the other input channel (e.g. the playback computer's output)
    if (!st.sim && CFG.refChannel !== 'none' && CFG.refChannel !== CFG.channel && CFG.channel !== 'sum') {
      const rk = [];
      const rp = FI.pickChannel(src, CFG.refChannel, rk);
      st.refAn = mk();
      rp.connect(st.refAn);
      st.refAn.connect(sink);
      st.nodes.push(...rk, st.refAn);
    }
    // Our own test signal is never feedback
    if (!st.genAn) {
      st.genAn = mk();
      gen.tap.connect(st.genAn);
    }
    st.frame = new Float32Array(8192);
    st.ref = new Float32Array(8192);
    st.det = new Detector(ctx.sampleRate);
    applySens();
    st.timer = setInterval(tick, 21);
    log(`Listening to ${CFG.deviceId === SIM ? 'the practice room' : $('fbDevice').selectedOptions[0]?.text || 'the default input'} · ${MODE_LABEL[CFG.mode]} mode`, 'info');
    renderStatus();
  }

  function applySens() {
    if (st.det) st.det.setThreshold(85 - CFG.sens * 30); // calm 85 … keen 55
  }

  // ───────── Analysis loop ─────────
  function tick() {
    if (!st.an || !st.det) return;
    st.an.getFloatTimeDomainData(st.frame);
    let pk = 0;
    for (let i = st.frame.length - 1024; i < st.frame.length; i++) pk = Math.max(pk, Math.abs(st.frame[i]));
    st.level = pk > st.level ? pk : st.level * 0.9;
    let ref;
    if (gen.playing) {
      st.genAn.getFloatTimeDomainData(st.ref);
      ref = st.ref;
    } else if (st.refAn) {
      st.refAn.getFloatTimeDomainData(st.ref);
      ref = st.ref;
    }
    const t = now();
    st.det.setNotched(st.planner.notches.map((n) => n.f));
    const r = st.det.process(st.frame, t, ref);
    st.last = r;
    if (!st.paused) handle(r, t);
    if (++st.drawTick % 2 === 0) draw();
  }

  function isIgnored(f, t) {
    st.ignored = st.ignored.filter((x) => x.until > t);
    return st.ignored.some((x) => octDist(x.f, f) < 1 / 6);
  }

  function handle(r, t) {
    for (const fb of r.feedback) {
      if (isIgnored(fb.f, t)) continue;
      if (CFG.mode === 'suggest' || st.frozen) {
        const fresh = !st.alert || octDist(st.alert.f, fb.f) > 1 / 6;
        if (fresh) {
          if (!st.alert || fb.score >= st.alert.score - 5) {
            st.alert = { f: fb.f, score: fb.score, seenAt: t };
            log(`Ring at ${fmtHz(fb.f)} (score ${fb.score})${st.frozen ? ' — frozen, not cutting' : ''}`, 'bad');
          }
        } else {
          st.alert.seenAt = t;
          st.alert.score = Math.max(st.alert.score, fb.score);
        }
        continue;
      }
      const lh = st.lastHit.get(fb.id) || 0;
      if (t - lh < 300) continue;
      st.lastHit.set(fb.id, t);
      apply(st.planner.hit(fb.f, t, { fixed: CFG.mode === 'ringout' }));
    }
    const sus = r.tracks.find((x) => x.suspect && !isIgnored(x.f, t));
    if (sus) {
      if (!st.alert) {
        st.alert = { f: sus.f, score: sus.score, seenAt: t, suspect: true };
        log(`Possible ring at ${fmtHz(sus.f)} — loud and steady, but not seen building. Notch it if it’s feedback.`, 'bad');
      } else if (octDist(st.alert.f, sus.f) < 1 / 6) st.alert.seenAt = t;
    }
    if (st.alert && t - st.alert.seenAt > 8000) st.alert = null;
    renderAlert();
    renderStatus();
  }

  // ───────── Acting on the desk ─────────
  function sendSet(a) {
    if (st.sim) FI.room().setBand(a.band, { type: 'peq', f: a.f, gain: a.gain, q: a.q });
    else if (deskOn()) fc.eqSet(MAIN, a.band, { type: 'peq', f: a.f, gain: a.gain, q: a.q });
    else {
      const t = now();
      if (t - st.lastWarnToast > 10000) {
        toast('Console not connected — the notch was not sent', true, 5000);
        st.lastWarnToast = t;
      }
      log('Console not connected — notch not sent to the desk', 'bad');
    }
  }
  function sendClear(band) {
    if (st.sim) FI.room().clearBand(band);
    else if (deskOn()) fc.eqClear(MAIN, band);
  }

  function apply(acts) {
    let changed = false;
    for (const a of acts) {
      if (a.kind === 'set') {
        sendSet(a);
        changed = true;
        log(`${a.isNew ? 'Notch' : 'Deeper'} ${fmtHz(a.f)} ${a.gain} dB, Q ${a.q} · band ${a.band}${a.fixed ? ' (rung out)' : ''}`, 'lg-act');
      } else if (a.kind === 'clear') {
        sendClear(a.band);
        changed = true;
        log(`Band ${a.band} flattened`, 'info');
      } else if (a.kind === 'max') {
        log(`${fmtHz(a.f)} is already cut −12 dB and still ringing — turn that mic or the system down`, 'bad');
        const t = now();
        if (t - st.lastWarnToast > 8000) {
          toast(`Feedback at ${fmtHz(a.f)} is beyond what a notch can fix — turn down`, true, 6000);
          st.lastWarnToast = t;
        }
      } else if (a.kind === 'full') {
        log(`No free band for ${fmtHz(a.f)} — give the engine more Main LR bands or clear live notches`, 'bad');
        toast('No free EQ band for a new notch', true, 5000);
      }
    }
    if (changed) renderNotches();
    return changed;
  }

  // ───────── Saved ring-outs (per venue / band / service) ─────────
  function renderSets() {
    const names = Object.keys(CFG.sets).sort((a, b) => a.localeCompare(b));
    $('fbSetSel').innerHTML = names.length
      ? names.map((n) => `<option value="${esc(n)}" ${n === CFG.current ? 'selected' : ''}>${esc(n)} (${CFG.sets[n].length})</option>`).join('')
      : '<option value="">No saved ring-outs yet</option>';
    $('fbSetLoad').disabled = $('fbSetDel').disabled = !names.length;
  }
  function saveSet() {
    const name = $('fbSetName').value.trim();
    if (!name) return toast('Type a name for this ring-out first (e.g. “Sunday – main hall”)', true);
    const set = st.planner.fixedSet();
    if (!set.length) return toast('No rung-out notches to save. Use Ring-out mode first (or “Keep” a live notch).', true, 5000);
    CFG.sets[name] = set;
    CFG.current = name;
    saveCfg();
    $('fbSetName').value = '';
    renderSets();
    toast(`Saved “${name}” — ${set.length} notch${set.length === 1 ? '' : 'es'}`);
  }
  function loadSet(name) {
    const set = CFG.sets[name];
    if (!set) return;
    const acts = st.planner.loadFixed(set, now());
    apply(acts);
    CFG.current = name;
    saveCfg();
    log(`Loaded ring-out “${name}”: ${set.length} notch${set.length === 1 ? '' : 'es'}`, 'info');
    toast(`Loaded “${name}”`);
  }

  // ───────── Public hooks ─────────
  const api = {
    applySuggestion() {
      if (!st.alert) return toast('No feedback warning right now');
      const f = st.alert.f;
      st.alert = null;
      apply(st.planner.hit(f, now(), { fixed: false, force: true }));
      renderAlert();
    },
    ignoreAlert() {
      if (st.alert) {
        st.ignored.push({ f: st.alert.f, until: now() + 60000 });
        log(`Ignoring ${fmtHz(st.alert.f)} for a minute`, 'info');
      }
      st.alert = null;
      renderAlert();
    },
    toggleFreeze() {
      st.frozen = !st.frozen;
      $('fbFreeze').checked = st.frozen;
      log(st.frozen ? 'Frozen — no automatic changes' : 'Unfrozen', 'info');
      toast(st.frozen ? 'Feedback engine frozen' : 'Feedback engine running');
      renderStatus();
    },
    micChange() {
      if (!st.det) return toast('The feedback engine isn’t listening');
      st.det.sceneChanged(now());
      log('Mic change — listening harder for 3 seconds', 'info');
      toast('Listening harder for 3 seconds');
    },
    // Auto-EQ holds the engine still while it plays test noise
    pause(on) {
      st.paused = !!on;
      if (on) st.alert = null;
      renderAlert();
      renderStatus();
    },
    get bands() {
      return CFG.bands.slice();
    },
    get active() {
      return CFG.mode !== 'off';
    },
    setMode: (m) => setMode(m),
    _st: st,
    _cfg: CFG,
  };
  FI.feedback = api;

  setInterval(() => {
    if (CFG.mode === 'live' && !st.frozen && !st.paused) apply(st.planner.release(now()));
  }, 30000);

  // ───────── Screen ─────────
  function setMode(m) {
    const was = CFG.mode;
    CFG.mode = m;
    saveCfg();
    document.querySelectorAll('#fbModeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
    if (m === 'off') stopInput();
    else if (was === 'off' || !st.timer) startInput();
    else log(`${MODE_LABEL[m]} mode`, 'info');
    if (m === 'ringout') toast('Ring-out: raise the mics slowly. Notches are kept — save them under a name when you’re done.', false, 6000);
    renderStatus();
  }

  async function listDevices() {
    const devs = await FI.inputs();
    const sel = $('fbDevice');
    sel.innerHTML =
      `<option value="">Default input</option><option value="${SIM}">Practice room (simulated feedback)</option>` +
      devs.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Input ${i + 1}`)}</option>`).join('');
    sel.value = CFG.deviceId || '';
    if (sel.value !== (CFG.deviceId || '')) sel.value = '';
  }

  function renderBands() {
    $('fbBands').innerHTML = [1, 2, 3, 4, 5, 6].map((b) => `<label><input type="checkbox" data-band="${b}" ${CFG.bands.includes(b) ? 'checked' : ''} />${b}</label>`).join('');
  }

  function renderStatus() {
    const on = CFG.mode !== 'off' && !!st.timer;
    const r = st.last;
    const bad = on && !st.paused && ((st.alert && !st.alert.suspect) || (r && r.feedback.length));
    const warn = on && !bad && !st.paused && ((r && r.warnings.length) || st.alert);
    const pill = $('fbPill');
    pill.className = 'pill ' + (!on ? '' : bad ? 'bad' : warn ? 'warn' : 'ok');
    $('fbPillText').textContent = !on ? 'Feedback off' : st.paused ? 'Paused for Auto-EQ' : `${MODE_LABEL[CFG.mode]}${st.frozen ? ' · frozen' : ''}${bad ? ' · RINGING' : warn ? ' · watch' : ' · clear'}`;
    $('btnFreezeTop').textContent = st.frozen ? 'Unfreeze' : 'Freeze';
    $('btnFreezeTop').classList.toggle('frozen', st.frozen);
    const desk = $('fbDesk');
    if (CFG.deviceId === SIM) {
      desk.className = 'fb-desk ok';
      desk.textContent = 'Practice room: notches go to the simulated room only, never to your desk.';
    } else if (deskOn()) {
      desk.className = 'fb-desk ok';
      desk.textContent = `Connected to ${D.status.info?.model || 'the console'} — notches go to Main LR EQ bands ${CFG.bands.join(', ')}.`;
    } else {
      desk.className = 'fb-desk bad';
      desk.textContent = 'Console not connected — connect it on the Console tab so notches can reach the desk. Suggest mode still works.';
    }
    $('fbStatusLine').textContent = on ? `threshold ${st.det ? st.det.o.threshold : '—'} · ${r ? r.tracks.length : 0} peaks tracked` : '';
    $('fbSim').hidden = CFG.deviceId !== SIM;
    $('fbRefRow').hidden = CFG.deviceId === SIM;
  }

  function renderAlert() {
    const a = st.alert;
    $('fbAlert').hidden = !a;
    if (a) $('fbAlertText').textContent = a.suspect ? `Possible ring at ${fmtHz(a.f)}` : `Ringing at ${fmtHz(a.f)}`;
  }

  function renderNotches() {
    const ns = st.planner.notches.slice().sort((a, b) => a.band - b.band);
    $('fbNotches').innerHTML = ns.length
      ? `<table><thead><tr><th>BAND</th><th>FREQ</th><th>CUT</th><th>Q</th><th>KIND</th><th></th></tr></thead><tbody>${ns
          .map(
            (n) =>
              `<tr><td>${n.band}</td><td>${fmtHz(n.f)}</td><td>${n.gain} dB</td><td>${n.q}</td><td class="${n.fixed ? 'fixed' : 'live'}">${n.fixed ? 'Rung out' : 'Live'}</td><td class="acts">${
                n.fixed ? '' : `<button class="row-btn" data-fb-keep="${n.band}" title="Keep this notch (make it part of the ring-out)">Keep</button>`
              }<button class="row-btn" data-fb-remove="${n.band}" title="Remove this notch">✕</button></td></tr>`
          )
          .join('')}</tbody></table>`
      : '<div class="fb-empty">No notches yet.</div>';
    renderStatus();
  }

  function renderLog() {
    $('fbLog').innerHTML = st.log.map((l) => `<div class="${l.cls}">${l.t}  ${esc(l.msg)}</div>`).join('') || '<div class="info">Nothing yet.</div>';
  }

  // ───────── Spectrum drawing ─────────
  const xOf = (f, W) => (Math.log(f / 20) / Math.log(1000)) * W;
  const yOf = (db, H, top = 0) => top + ((0 - db) / 100) * (H - top);
  let probe = null;
  function notchCurve(freqs) {
    if (!probe) probe = ctx.createBiquadFilter();
    probe.type = 'peaking';
    const mag = new Float32Array(freqs.length).fill(1),
      tmp = new Float32Array(freqs.length),
      ph = new Float32Array(freqs.length);
    for (const n of st.planner.notches) {
      probe.frequency.value = n.f;
      probe.gain.value = n.gain;
      probe.Q.value = n.q;
      probe.getFrequencyResponse(freqs, tmp, ph);
      for (let i = 0; i < mag.length; i++) mag[i] *= tmp[i];
    }
    return mag;
  }

  function drawSpectrum(cv) {
    if (!cv.offsetWidth) return;
    const dpr = window.devicePixelRatio || 1;
    const W = (cv.width = cv.offsetWidth * dpr),
      H = (cv.height = cv.offsetHeight * dpr);
    const g = cv.getContext('2d');
    g.clearRect(0, 0, W, H);
    const top = 18 * dpr;
    g.strokeStyle = '#1d1d1d';
    g.lineWidth = 1;
    g.fillStyle = '#555';
    g.font = `${10 * dpr}px ui-monospace, monospace`;
    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
      const x = xOf(f, W);
      g.beginPath();
      g.moveTo(x, top);
      g.lineTo(x, H);
      g.stroke();
      g.fillText(f >= 1000 ? `${f / 1000}k` : String(f), x + 3 * dpr, H - 4 * dpr);
    }
    for (const db of [-20, -40, -60, -80]) {
      const y = yOf(db, H, top);
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(W, y);
      g.stroke();
      g.fillText(`${db}`, 4 * dpr, y - 3 * dpr);
    }
    const det = st.det;
    if (!det) {
      g.fillStyle = '#666';
      g.font = `${13 * dpr}px -apple-system, sans-serif`;
      g.fillText(CFG.mode === 'off' ? 'Off — choose Suggest, Live or Ring-out to start listening' : 'Waiting for audio…', 14 * dpr, H / 2);
      return;
    }
    const bins = det.db.length,
      binHz = det.binHz;
    if (!st.disp || st.disp.length !== bins) st.disp = new Float32Array(bins).fill(-140);
    for (let k = 0; k < bins; k++) st.disp[k] = det.db[k] > st.disp[k] ? det.db[k] : st.disp[k] - 1.5;
    const line = (arr, color, width, alpha) => {
      g.beginPath();
      let started = false;
      const step = Math.max(1, Math.floor(dpr));
      for (let px = 0; px < W; px += step) {
        const f0 = 20 * Math.pow(1000, px / W),
          f1 = 20 * Math.pow(1000, (px + step) / W);
        const k0 = Math.floor(f0 / binHz),
          k1 = Math.max(k0 + 1, Math.ceil(f1 / binHz));
        let m = -140;
        for (let k = k0; k < k1 && k < bins; k++) if (arr[k] > m) m = arr[k];
        const y = yOf(Math.max(m, -100), H, top);
        started ? g.lineTo(px, y) : g.moveTo(px, y);
        started = true;
      }
      g.globalAlpha = alpha;
      g.strokeStyle = color;
      g.lineWidth = width;
      g.stroke();
      g.globalAlpha = 1;
    };
    if (det.hasRef) line(det.refDb, '#777', 1 * dpr, 0.5);
    line(st.disp, '#cf8035', 1.5 * dpr, 1);
    if (st.planner.notches.length) {
      const n = Math.floor(W / (2 * dpr));
      const freqs = new Float32Array(n);
      for (let i = 0; i < n; i++) freqs[i] = 20 * Math.pow(1000, i / (n - 1));
      const mag = notchCurve(freqs);
      g.beginPath();
      for (let i = 0; i < n; i++) {
        const x = (i / (n - 1)) * W;
        const dbv = 20 * Math.log10(Math.max(mag[i], 1e-4));
        const y = top + (-dbv / 12) * 40 * dpr;
        i ? g.lineTo(x, y) : g.moveTo(x, y);
      }
      g.strokeStyle = '#5aa2e0';
      g.lineWidth = 1.5 * dpr;
      g.stroke();
      g.fillStyle = '#5aa2e0';
      g.font = `${10 * dpr}px ui-monospace, monospace`;
      g.textAlign = 'center';
      for (const nt of st.planner.notches) g.fillText(`${nt.gain}`, xOf(nt.f, W), top + (-nt.gain / 12) * 40 * dpr + 12 * dpr);
      g.textAlign = 'left';
    }
    const r = st.last;
    if (r && !st.paused) {
      for (const tr of r.tracks) {
        if (tr.state === 'ok') continue;
        const x = xOf(tr.f, W),
          y = yOf(Math.max(tr.level, -100), H, top);
        g.beginPath();
        g.arc(x, y, (tr.state === 'feedback' ? 7 : 5) * dpr, 0, Math.PI * 2);
        g.strokeStyle = tr.state === 'feedback' ? '#e0524a' : '#e5b33c';
        g.lineWidth = 2 * dpr;
        g.stroke();
        g.fillStyle = tr.state === 'feedback' ? '#ff8a80' : '#e5b33c';
        g.font = `bold ${10 * dpr}px ui-monospace, monospace`;
        g.textAlign = 'center';
        g.fillText(fmtHz(tr.f), x, y - 11 * dpr);
        g.textAlign = 'left';
      }
    }
  }

  function draw() {
    if (!$('tab-feedback').hidden) {
      drawSpectrum($('fbSpectrum'));
      $('fbInMeter').style.width = Math.max(0, Math.min(100, ((20 * Math.log10(st.level + 1e-6) + 60) / 60) * 100)) + '%';
    }
  }
  api.redraw = () => {
    drawSpectrum($('fbSpectrum'));
    renderNotches();
  };

  // ───────── Wiring ─────────
  $('fbModeSeg').addEventListener('click', (e) => {
    const m = e.target.closest('[data-mode]')?.dataset.mode;
    if (m && m !== CFG.mode) setMode(m);
  });
  $('fbFreeze').addEventListener('change', () => api.toggleFreeze());
  $('btnFreezeTop').addEventListener('click', () => api.toggleFreeze());
  $('fbAlertApply').addEventListener('click', () => api.applySuggestion());
  $('fbAlertIgnore').addEventListener('click', () => api.ignoreAlert());
  $('fbMicChange').addEventListener('click', () => api.micChange());
  $('fbDevice').addEventListener('change', (e) => {
    CFG.deviceId = e.target.value;
    saveCfg();
    if (CFG.mode !== 'off') startInput();
    renderStatus();
  });
  $('fbChannel').addEventListener('change', (e) => {
    CFG.channel = e.target.value;
    saveCfg();
    if (CFG.mode !== 'off') startInput();
  });
  $('fbRefChannel').addEventListener('change', (e) => {
    CFG.refChannel = e.target.value;
    saveCfg();
    if (CFG.refChannel !== 'none' && CFG.channel === 'sum') toast('A playback reference needs the engine listening to one side only (Left or Right)', true, 5000);
    if (CFG.mode !== 'off') startInput();
  });
  $('fbSens').addEventListener('input', (e) => {
    CFG.sens = Number(e.target.value);
    saveCfg();
    applySens();
    renderStatus();
  });
  $('fbBands').addEventListener('change', (e) => {
    const b = Number(e.target.dataset.band);
    if (!b) return;
    const set = new Set(CFG.bands);
    e.target.checked ? set.add(b) : set.delete(b);
    if (!set.size) {
      e.target.checked = true;
      return toast('Leave at least one band for the engine', true);
    }
    CFG.bands = [...set].sort();
    saveCfg();
    apply(st.planner.setBands(CFG.bands));
    renderNotches();
    FI.autoeq && FI.autoeq.refreshBands();
  });
  $('fbNotches').addEventListener('click', (e) => {
    const rm = Number(e.target.closest('[data-fb-remove]')?.dataset.fbRemove);
    if (rm) return apply(st.planner.remove(rm));
    const kp = Number(e.target.closest('[data-fb-keep]')?.dataset.fbKeep);
    if (kp) {
      const n = st.planner.notches.find((x) => x.band === kp);
      if (n) n.fixed = true;
      log(`Kept ${fmtHz(n.f)} as part of the ring-out`, 'info');
      renderNotches();
    }
  });
  $('fbClearLive').addEventListener('click', () => apply(st.planner.clear('live')));
  $('fbClearAll').addEventListener('click', () => {
    if (!confirm('Remove every notch, including the rung-out ones?')) return;
    apply(st.planner.clear('all'));
  });
  $('fbSimGain').addEventListener('input', (e) => {
    $('fbSimGainV').textContent = e.target.value + '%';
    if (st.sim) FI.room().setGain(Number(e.target.value));
  });
  $('fbSimListen').addEventListener('change', (e) => st.sim && FI.room().listen(e.target.checked));
  $('fbSetSave').addEventListener('click', saveSet);
  $('fbSetName').addEventListener('keydown', (e) => e.key === 'Enter' && saveSet());
  $('fbSetLoad').addEventListener('click', () => loadSet($('fbSetSel').value));
  $('fbSetDel').addEventListener('click', () => {
    const n = $('fbSetSel').value;
    if (!n || !confirm(`Delete the saved ring-out “${n}”? (Notches already on the desk stay.)`)) return;
    delete CFG.sets[n];
    if (CFG.current === n) CFG.current = '';
    saveCfg();
    renderSets();
  });

  // ───────── Start ─────────
  (async function init() {
    await listDevices();
    renderBands();
    renderSets();
    $('fbSens').value = CFG.sens;
    $('fbChannel').value = CFG.channel;
    $('fbRefChannel').value = CFG.refChannel;
    $('fbSimGainV').textContent = $('fbSimGain').value + '%';
    document.querySelectorAll('#fbModeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === CFG.mode));
    renderNotches();
    renderLog();
    renderStatus();
    draw();
    if (CFG.mode !== 'off') {
      // a browser needs a click before audio input starts; the desktop app doesn't
      if (fc.isDesktop) startInput();
      else document.addEventListener('mousedown', () => startInput(), { once: true });
    }
  })();
  setInterval(() => !$('tab-feedback').hidden && !st.timer && draw(), 500);
})();
