// Feedback Illuminator — Auto-EQ: play a test signal, measure the room, set the console's EQ.
//
// 1. remember what the chosen EQ bands are set to now (for Undo) and flatten them
// 2. listen to the room's background noise for 2 s
// 3. play pink noise / white noise / a sweep and measure it with the measurement mic
//    (one or several mic positions, averaged)
// 4. fit up to N parametric bands that bring the response to the chosen target curve
// 5. send them to the console (or the practice room), then Verify by measuring again
(function () {
  'use strict';
  const FI = window.FI;
  const { $, fc, esc, fmtHz, fmtDb, toast, ctx, sleep, D, deskOn, SIM, targetName } = FI;
  const AQ = window.AutoEQ;
  const gen = FI.gen;

  const CFG = FI.load('fi-autoeq', {
    where: 'sim',
    out: '',
    mic: '',
    micCh: 'sum',
    target: { kind: 'main' },
    bands: [1, 2, 3],
    curve: 'house',
    signal: 'pink',
    level: -30,
    secs: 6,
    positions: 1,
    strength: 0.8,
    maxCut: -9,
    maxBoost: 3,
    lo: 60,
    hi: 12000,
    auto: true,
    warned: false,
  });
  const saveCfg = () => FI.save('fi-autoeq', CFG);

  const st = {
    running: false,
    abort: false,
    phase: '',
    prog: 0,
    live: null, // live measurement curve while measuring
    meas: null, // averaged measurement
    fit: null,
    applied: false,
    snapshot: null, // [{band,...}] the bands as they were before
    snapTarget: null,
    verify: null,
    continueFn: null,
    micStream: null,
    nodes: [],
  };

  const isSim = () => CFG.where === 'sim';
  const target = () => (isSim() ? { kind: 'main' } : CFG.target);
  const fitOpts = () => ({ bands: CFG.bands, lo: CFG.lo, hi: CFG.hi, strength: CFG.strength, maxCut: CFG.maxCut, maxBoost: CFG.maxBoost, fs: ctx.sampleRate || 48000 });
  // On Main LR, the feedback engine owns some bands; Auto-EQ never touches them
  const lockedBands = () => (FI.sameTarget(target(), FI.MAIN) ? FI.feedback.bands : []);

  // ───────── Talking to the EQ (desk or practice room) ─────────
  async function readBands(bands) {
    if (isSim()) return FI.room().state.filter((s) => bands.includes(s.band)).map((s) => ({ ...s, typeN: { lshv: 1, peq: 2, hshv: 4 }[s.type] }));
    if (!deskOn()) return null;
    return fc.eqRead(target(), bands);
  }
  function setBand(band, p) {
    if (isSim()) FI.room().setBand(band, p);
    else fc.eqSet(target(), band, p);
  }
  function flatBand(band) {
    if (isSim()) FI.room().clearBand(band);
    else fc.eqClear(target(), band);
  }
  function restore(snap) {
    for (const b of snap) {
      if (isSim()) FI.room().setBand(b.band, b);
      else fc.eqRestore(st.snapTarget, b);
    }
  }

  // ───────── Measuring ─────────
  async function openMic() {
    closeMic();
    let src;
    if (isSim()) src = FI.room().micOut;
    else {
      st.micStream = await FI.openInput(CFG.mic);
      src = ctx.createMediaStreamSource(st.micStream);
      st.nodes.push(src);
    }
    const keep = [];
    const pick = FI.pickChannel(src, isSim() ? 'sum' : CFG.micCh, keep);
    if (isSim()) st.simLink = { src, to: keep[0] };
    const mk = () => {
      const a = ctx.createAnalyser();
      a.fftSize = 16384;
      a.smoothingTimeConstant = 0;
      return a;
    };
    const micAn = mk(),
      refAn = mk();
    pick.connect(micAn);
    gen.tap.connect(refAn);
    st.refAn = refAn;
    const sink = ctx.createGain();
    sink.gain.value = 0;
    micAn.connect(sink);
    refAn.connect(sink);
    sink.connect(ctx.destination);
    st.nodes.push(...keep, micAn, refAn, sink);
    return { micAn, refAn };
  }
  function closeMic() {
    st.nodes.forEach((n) => {
      try {
        n.disconnect(); // (gen.tap → refAn is cut here too)
      } catch {}
    });
    st.nodes = [];
    if (st.simLink) {
      try {
        st.simLink.src.disconnect(st.simLink.to);
      } catch {}
      st.simLink = null;
    }
    if (st.refAn) {
      try {
        gen.tap.disconnect(st.refAn); // only our branch: the tap also feeds the feedback engine
      } catch {}
      st.refAn = null;
    }
    if (st.micStream) st.micStream.getTracks().forEach((t) => t.stop());
    st.micStream = null;
  }
  const check = () => {
    if (st.abort) throw new Error('stopped');
  };

  // Listen for `secs`, adding frames to `m` (with ref = test signal, or noise-only when ref is false)
  async function capture(io, m, secs, withRef, onTick) {
    const mic = new Float32Array(16384),
      ref = new Float32Array(16384);
    const t0 = performance.now();
    let lastLive = 0;
    while (performance.now() - t0 < secs * 1000) {
      check();
      await sleep(120);
      io.micAn.getFloatTimeDomainData(mic);
      if (withRef) {
        io.refAn.getFloatTimeDomainData(ref);
        m.add(mic, ref);
      } else m.addNoise(mic);
      const p = (performance.now() - t0) / (secs * 1000);
      if (onTick) onTick(Math.min(1, p));
      if (withRef && performance.now() - lastLive > 400) {
        lastLive = performance.now();
        st.live = m.result(1 / 6);
        draw();
      }
    }
  }

  async function measureOnce(io, posLabel) {
    const m = new AQ.Measurement(ctx.sampleRate, 16384);
    phase(`${posLabel}Listening to the room’s background noise…`, 0);
    await capture(io, m, 2, false, (p) => progress(p * 0.2));
    phase(`${posLabel}Playing ${gen.SIG[CFG.signal].toLowerCase()}…`, 0.2);
    await gen.start({ type: CFG.signal, level: CFG.level, dest: isSim() ? 'room' : 'device', fadeIn: 1.2 });
    await sleep(1500); // fade in and let the room settle
    check();
    const secs = CFG.signal === 'sweep' ? Math.max(8, Math.ceil(CFG.secs / 4) * 4) : CFG.secs;
    phase(`${posLabel}Measuring…`, 0.3);
    await capture(io, m, secs, true, (p) => progress(0.3 + p * 0.7));
    gen.stop(0.4);
    const r = m.result(1 / 6);
    st.live = null;
    // sanity checks
    if (r.peak > 0.98) toast('The measurement mic is clipping — turn its gain (or the test level) down and run again', true, 7000);
    const inRange = r.freqs.map((f, i) => (f >= CFG.lo && f <= CFG.hi ? r.snr[i] : null)).filter((x) => x != null);
    const lowSnr = inRange.filter((x) => x < 10).length / inRange.length;
    if (lowSnr > 0.25) toast(`The test signal was barely above the room noise over ${Math.round(lowSnr * 100)}% of the range — raise the level and run again`, true, 7000);
    return r;
  }

  // ───────── The run ─────────
  async function run() {
    if (st.running) return;
    const bands = CFG.bands.filter((b) => !lockedBands().includes(b));
    if (!bands.length) return toast('Pick at least one EQ band for Auto-EQ (bands used by the feedback engine are off-limits)', true, 5000);
    if (!isSim()) {
      if (!deskOn()) return toast('Connect the console first (Console tab) — or try it in the practice room', true, 5000);
      if (!CFG.warned) {
        const ok = confirm(
          `Auto-EQ will play ${gen.SIG[CFG.signal].toLowerCase()} through the system at about ${CFG.level} dBFS for ${CFG.secs + 4} seconds per mic position, and change ${targetName(target())} EQ bands ${bands.join(', ')}.\n\n• Make sure nobody has in-ears or headphones on this mix.\n• Start low; raise the level if it says the signal was too quiet.\n• Press Esc or Stop at any time — the EQ goes back to how it was.\n\nStart the test?`
        );
        if (!ok) return;
        CFG.warned = true;
        saveCfg();
      }
      const okOut = await gen.setOutputDevice(CFG.out);
      if (!okOut && CFG.out) toast('Couldn’t switch to that output — playing through the default output', true, 5000);
    }
    st.running = true;
    st.abort = false;
    st.fit = st.verify = null;
    st.applied = false;
    if (gen.playing) gen.stop(0.1);
    FI.feedback.pause(true);
    renderButtons();
    const tgt = target();
    let flattened = false;
    try {
      phase('Remembering the current EQ…', 0);
      const snap = await readBands(bands);
      st.snapshot = snap || bands.map((b) => ({ band: b, type: 'peq', typeN: 2, f: 1000, gain: 0, q: 2 }));
      st.snapTarget = tgt;
      if (!snap && !isSim()) toast('Couldn’t read the current EQ from the desk — Undo will set those bands flat', true, 6000);
      for (const b of bands) flatBand(b);
      flattened = true;
      await sleep(300);
      const io = await openMic();
      const results = [];
      for (let p = 1; p <= CFG.positions; p++) {
        if (p > 1) {
          phase(`Move the measurement mic to position ${p} of ${CFG.positions} (another seat), then press Continue.`, 0, true);
          await waitContinue();
        }
        results.push(await measureOnce(io, CFG.positions > 1 ? `Position ${p}/${CFG.positions}: ` : ''));
      }
      closeMic();
      phase('Calculating the EQ…', 1);
      st.meas = results.length > 1 ? AQ.averageResponses(results) : results[0];
      st.fit = AQ.fitEq(st.meas, AQ.targetCurve(CFG.curve), { ...fitOpts(), bands });
      draw();
      renderResult();
      if (CFG.auto) applyFit();
      else {
        restore(st.snapshot); // leave the desk as it was until they press Apply
        phase(`Done — ${st.fit.bands.length} band${st.fit.bands.length === 1 ? '' : 's'} proposed. Press Apply to send them to the ${isSim() ? 'practice room' : 'console'}.`, 1);
      }
    } catch (e) {
      gen.stop(0.15);
      closeMic();
      if (flattened && st.snapshot) restore(st.snapshot);
      st.live = null;
      phase(e.message === 'stopped' ? 'Stopped — the EQ is back how it was.' : `Something went wrong: ${e.message}`, 0);
      if (e.message !== 'stopped') toast(`Auto-EQ: ${e.message}`, true, 6000);
      draw();
    } finally {
      st.running = false;
      st.continueFn = null;
      $('aqPrompt').hidden = true;
      FI.feedback.pause(false);
      renderButtons();
    }
  }

  function applyFit() {
    if (!st.fit) return;
    const used = new Set(st.fit.bands.map((b) => b.band));
    for (const b of st.fit.bands) setBand(b.band, { type: b.type, f: b.f, gain: b.gain, q: b.q });
    for (const b of st.snapshot.map((x) => x.band)) if (!used.has(b)) flatBand(b);
    st.applied = true;
    const where = isSim() ? 'the practice room' : `${targetName(target())} on the console`;
    phase(`Applied ${st.fit.bands.length} band${st.fit.bands.length === 1 ? '' : 's'} to ${where}. Press Verify to measure the result.`, 1);
    toast(st.fit.bands.length ? `Auto-EQ applied to ${where}` : 'The system is already close to the target — nothing to change');
    renderButtons();
  }

  async function verify() {
    if (st.running || !st.fit) return;
    st.running = true;
    st.abort = false;
    FI.feedback.pause(true);
    renderButtons();
    try {
      const io = await openMic();
      const r = await measureOnce(io, 'Verify: ');
      closeMic();
      const v = AQ.fitEq(r, AQ.targetCurve(CFG.curve), { ...fitOpts(), bands: [] });
      st.verify = { curve: Float64Array.from(v.before, (e, i) => e + AQ.targetCurve(CFG.curve)[i]), rms: v.rmsBefore };
      phase(`Verified: ${st.fit.rmsBefore.toFixed(1)} dB average error before → ${v.rmsBefore.toFixed(1)} dB now (predicted ${st.fit.rmsAfter.toFixed(1)} dB).`, 1);
      draw();
    } catch (e) {
      gen.stop(0.15);
      closeMic();
      phase(e.message === 'stopped' ? 'Verify stopped.' : `Something went wrong: ${e.message}`, 0);
    } finally {
      st.running = false;
      FI.feedback.pause(false);
      renderButtons();
    }
  }

  function undo() {
    if (!st.snapshot) return;
    restore(st.snapshot);
    st.applied = false;
    st.verify = null;
    phase(`Undone — ${targetName(st.snapTarget)} bands ${st.snapshot.map((b) => b.band).join(', ')} are back how they were.`, 0);
    toast('Auto-EQ undone');
    renderButtons();
    draw();
  }

  function stop() {
    if (!st.running) return gen.playing && gen.stop();
    st.abort = true;
    if (st.continueFn) st.continueFn(false);
  }
  function waitContinue() {
    return new Promise((res, rej) => {
      $('aqPrompt').hidden = false;
      st.continueFn = (go) => {
        $('aqPrompt').hidden = true;
        st.continueFn = null;
        go ? res() : rej(new Error('stopped'));
      };
    });
  }

  // ───────── Screen ─────────
  function phase(text, prog, prompt) {
    st.phase = text;
    $('aqPhase').textContent = text;
    if (prog != null) progress(prog);
    $('aqPrompt').hidden = !prompt;
  }
  function progress(p) {
    st.prog = p;
    $('aqProgFill').style.width = `${Math.round(p * 100)}%`;
  }
  function renderButtons() {
    $('aqRun').disabled = st.running;
    $('aqStop').disabled = !st.running;
    $('aqApply').disabled = st.running || !st.fit || st.applied;
    $('aqVerify').disabled = st.running || !st.fit || !st.applied;
    $('aqUndo').disabled = st.running || !st.snapshot || (!st.applied && !st.fit);
    $('aqProg').classList.toggle('on', st.running);
    document.querySelectorAll('#tab-autoeq .aq-side select, #tab-autoeq .aq-side input, #aqWhereSeg button').forEach((el) => (el.disabled = st.running));
  }

  function renderResult() {
    const f = st.fit;
    if (!f) {
      $('aqResult').innerHTML = '<div class="fb-empty">Run a test to see the proposed EQ.</div>';
      return;
    }
    const TYPE = { peq: 'Bell', lshv: 'Low shelf', hshv: 'High shelf' };
    $('aqResult').innerHTML = f.bands.length
      ? `<table><thead><tr><th>BAND</th><th>TYPE</th><th>FREQ</th><th>GAIN</th><th>Q</th></tr></thead><tbody>${f.bands
          .slice()
          .sort((a, b) => a.band - b.band)
          .map((b) => `<tr><td>${b.band}</td><td class="ty">${TYPE[b.type]}</td><td>${fmtHz(b.f)}</td><td class="${b.gain < 0 ? 'cut' : 'boost'}">${fmtDb(b.gain)}</td><td>${b.q}</td></tr>`)
          .join('')}</tbody></table>`
      : '<div class="fb-empty">Already close to the target — no EQ needed.</div>';
    $('aqSummary').textContent = `Average error ${f.rmsBefore.toFixed(1)} dB → ${f.rmsAfter.toFixed(1)} dB predicted · target: ${AQ.TARGETS[CFG.curve].name}`;
  }

  // Chart
  const X = (f, W, L) => L + (Math.log(f / 20) / Math.log(1000)) * (W - L);
  const RANGE = 18;
  function draw() {
    const cv = $('aqChart');
    if (!cv.offsetWidth) return;
    const dpr = window.devicePixelRatio || 1;
    const W = (cv.width = cv.offsetWidth * dpr),
      H = (cv.height = cv.offsetHeight * dpr);
    const g = cv.getContext('2d');
    g.clearRect(0, 0, W, H);
    const L = 30 * dpr,
      T = 10 * dpr,
      B = H - 18 * dpr;
    const Y = (db) => T + ((RANGE - Math.max(-RANGE, Math.min(RANGE, db))) / (2 * RANGE)) * (B - T);
    g.font = `${10 * dpr}px ui-monospace, monospace`;
    g.lineWidth = 1;
    // fit range shading
    g.fillStyle = 'rgba(255,255,255,0.025)';
    g.fillRect(X(CFG.lo, W, L), T, X(CFG.hi, W, L) - X(CFG.lo, W, L), B - T);
    for (const f of [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
      const x = X(f, W, L);
      g.strokeStyle = '#1f1f1f';
      g.beginPath();
      g.moveTo(x, T);
      g.lineTo(x, B);
      g.stroke();
      g.fillStyle = '#5a5a5a';
      g.fillText(f >= 1000 ? `${f / 1000}k` : String(f), x + 3 * dpr, H - 5 * dpr);
    }
    for (let db = -RANGE; db <= RANGE; db += 6) {
      const y = Y(db);
      g.strokeStyle = db === 0 ? '#353535' : '#1f1f1f';
      g.beginPath();
      g.moveTo(L, y);
      g.lineTo(W, y);
      g.stroke();
      g.fillStyle = '#5a5a5a';
      g.fillText(`${db > 0 ? '+' : ''}${db}`, 3 * dpr, y + 3 * dpr);
    }
    const freqs = AQ.GRID;
    const plot = (arr, color, width, dash, alpha = 1) => {
      if (!arr) return;
      g.beginPath();
      for (let i = 0; i < freqs.length; i++) {
        const x = X(freqs[i], W, L),
          y = Y(arr[i]);
        i ? g.lineTo(x, y) : g.moveTo(x, y);
      }
      g.setLineDash(dash ? dash.map((d) => d * dpr) : []);
      g.globalAlpha = alpha;
      g.strokeStyle = color;
      g.lineWidth = width * dpr;
      g.stroke();
      g.setLineDash([]);
      g.globalAlpha = 1;
    };
    const tgt = AQ.targetCurve(CFG.curve);
    plot(tgt, '#d8d8d8', 1.2, [5, 4], 0.7);
    if (st.live) {
      // align the live trace with the target in the middle of the range
      const v = AQ.fitEq(st.live, tgt, { ...fitOpts(), bands: [] });
      plot(Float64Array.from(v.before, (e, i) => e + tgt[i]), '#cf8035', 1.5, null, 0.8);
    }
    const f = st.fit;
    if (f) {
      const meas = Float64Array.from(f.before, (e, i) => e + tgt[i]);
      plot(meas, '#cf8035', 2);
      plot(f.correction, '#5aa2e0', 2);
      plot(Float64Array.from(f.after, (e, i) => e + tgt[i]), '#4cc27a', 1.5, [3, 3]);
      g.fillStyle = '#5aa2e0';
      g.textAlign = 'center';
      for (const b of f.bands) g.fillText(String(b.band), X(b.f, W, L), Y(AQ.biquadDb(b, b.f)) + (b.gain < 0 ? 14 : -6) * dpr);
      g.textAlign = 'left';
    }
    if (st.verify) plot(st.verify.curve, '#4cc27a', 2.2);
    if (!f && !st.live) {
      g.fillStyle = '#666';
      g.font = `${13 * dpr}px -apple-system, sans-serif`;
      g.fillText('Press “Run test” — the measured response, the EQ and the result appear here.', L + 14 * dpr, T + 28 * dpr);
    }
  }

  // ───────── Settings panel ─────────
  async function listDevices() {
    const ins = await FI.inputs(),
      outs = await FI.outputs();
    $('aqMic').innerHTML = `<option value="">Default input</option>` + ins.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Input ${i + 1}`)}</option>`).join('');
    $('aqMic').value = CFG.mic;
    if ($('aqMic').value !== CFG.mic) $('aqMic').value = '';
    const canPick = typeof ctx.setSinkId === 'function';
    $('aqOut').innerHTML = `<option value="">Default output</option>` + (canPick ? outs.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Output ${i + 1}`)}</option>`).join('') : '');
    $('aqOut').value = CFG.out;
    if ($('aqOut').value !== CFG.out) $('aqOut').value = '';
  }
  function renderTargets() {
    const xair = D.status?.board === 'xair';
    let html = `<option value="main:0">Main LR</option>`;
    for (let n = 1; n <= (xair ? 6 : 16); n++) html += `<option value="bus:${n}">${esc(targetName({ kind: 'bus', n }))}</option>`;
    if (!xair) for (let n = 1; n <= 6; n++) html += `<option value="mtx:${n}">${esc(targetName({ kind: 'mtx', n }))}</option>`;
    $('aqTarget').innerHTML = html;
    $('aqTarget').value = `${CFG.target.kind}:${CFG.target.n || 0}`;
    if (!$('aqTarget').value) $('aqTarget').value = 'main:0';
  }
  function renderBandSel() {
    const locked = lockedBands();
    $('aqBandSel').innerHTML = [1, 2, 3, 4, 5, 6]
      .map((b) => {
        const lk = locked.includes(b);
        return `<label class="${lk ? 'locked' : ''}" title="${lk ? 'Used by the feedback engine on Main LR' : ''}"><input type="checkbox" data-band="${b}" ${CFG.bands.includes(b) && !lk ? 'checked' : ''} ${lk ? 'disabled' : ''} />${b}</label>`;
      })
      .join('');
    $('aqLockNote').hidden = !locked.length;
    $('aqLockNote').textContent = locked.length ? `Bands ${locked.join(', ')} are the feedback engine’s notches.` : '';
  }
  function renderWhere() {
    document.querySelectorAll('#aqWhereSeg button').forEach((b) => b.classList.toggle('on', b.dataset.where === CFG.where));
    $('aqReal').hidden = isSim();
    $('aqSimNote').hidden = !isSim();
    renderBandSel();
  }
  function fillForm() {
    $('aqCurve').innerHTML = Object.entries(AQ.TARGETS)
      .map(([k, t]) => `<option value="${k}">${esc(t.name)}</option>`)
      .join('');
    $('aqSignal').innerHTML = ['pink', 'white', 'sweep'].map((k) => `<option value="${k}">${esc(gen.SIG[k])}</option>`).join('');
    $('aqCurve').value = CFG.curve;
    $('aqSignal').value = CFG.signal;
    $('aqLevel').value = CFG.level;
    $('aqLevelV').textContent = `${CFG.level} dBFS`;
    $('aqSecs').value = CFG.secs;
    $('aqPositions').value = CFG.positions;
    $('aqStrength').value = CFG.strength;
    $('aqStrengthV').textContent = `${Math.round(CFG.strength * 100)}%`;
    $('aqMaxCut').value = CFG.maxCut;
    $('aqMaxBoost').value = CFG.maxBoost;
    $('aqLo').value = CFG.lo;
    $('aqHi').value = CFG.hi;
    $('aqAuto').checked = CFG.auto;
    $('aqMicCh').value = CFG.micCh;
  }

  const bindVal = (id, key, conv = (v) => v, after) =>
    $(id).addEventListener('change', (e) => {
      CFG[key] = conv(e.target.type === 'checkbox' ? e.target.checked : e.target.value);
      saveCfg();
      after && after();
    });
  bindVal('aqCurve', 'curve', String, () => {
    if (st.meas) {
      st.fit = AQ.fitEq(st.meas, AQ.targetCurve(CFG.curve), { ...fitOpts(), bands: CFG.bands.filter((b) => !lockedBands().includes(b)) });
      st.applied = false;
      st.verify = null;
      renderResult();
      renderButtons();
      phase('Target changed — new EQ proposed from the same measurement. Press Apply to send it.', 1);
    }
    draw();
  });
  bindVal('aqSignal', 'signal');
  bindVal('aqSecs', 'secs', Number);
  bindVal('aqPositions', 'positions', Number);
  bindVal('aqMaxCut', 'maxCut', Number);
  bindVal('aqMaxBoost', 'maxBoost', Number);
  bindVal('aqLo', 'lo', Number, draw);
  bindVal('aqHi', 'hi', Number, draw);
  bindVal('aqAuto', 'auto');
  bindVal('aqMic', 'mic');
  bindVal('aqMicCh', 'micCh');
  bindVal('aqOut', 'out');
  $('aqLevel').addEventListener('input', (e) => {
    CFG.level = Number(e.target.value);
    $('aqLevelV').textContent = `${CFG.level} dBFS`;
    saveCfg();
    if (st.running && gen.playing) gen.setLevel(CFG.level);
  });
  $('aqStrength').addEventListener('input', (e) => {
    CFG.strength = Number(e.target.value);
    $('aqStrengthV').textContent = `${Math.round(CFG.strength * 100)}%`;
    saveCfg();
  });
  $('aqTarget').addEventListener('change', (e) => {
    const [kind, n] = e.target.value.split(':');
    CFG.target = kind === 'main' ? { kind: 'main' } : { kind, n: Number(n) };
    saveCfg();
    renderBandSel();
  });
  $('aqBandSel').addEventListener('change', (e) => {
    const b = Number(e.target.dataset.band);
    if (!b) return;
    const s = new Set(CFG.bands);
    e.target.checked ? s.add(b) : s.delete(b);
    CFG.bands = [...s].sort();
    saveCfg();
  });
  $('aqWhereSeg').addEventListener('click', (e) => {
    const w = e.target.closest('[data-where]')?.dataset.where;
    if (!w || w === CFG.where || st.running) return;
    CFG.where = w;
    saveCfg();
    st.fit = st.meas = st.verify = st.snapshot = null;
    st.applied = false;
    renderWhere();
    renderResult();
    renderButtons();
    phase('', 0);
    draw();
  });
  $('aqRun').addEventListener('click', run);
  $('aqStop').addEventListener('click', stop);
  $('aqApply').addEventListener('click', applyFit);
  $('aqVerify').addEventListener('click', verify);
  $('aqUndo').addEventListener('click', undo);
  $('aqContinue').addEventListener('click', () => st.continueFn && st.continueFn(true));
  $('aqSimListen').addEventListener('change', (e) => FI.room().listen(e.target.checked));
  window.addEventListener('resize', draw);

  FI.autoeq = {
    refreshBands: renderBandSel,
    refreshTargets: renderTargets,
    redraw: () => {
      renderWhere();
      draw();
    },
    stop,
    get running() {
      return st.running;
    },
    _st: st,
    _cfg: CFG,
    _run: run,
  };

  fillForm();
  listDevices();
  renderTargets();
  renderWhere();
  renderResult();
  renderButtons();
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', listDevices);
})();
