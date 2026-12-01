// Tests for the anti-feedback detector and notch planner.
// Run: node test/fb-core.test.js
const { Detector, NotchPlanner } = require('../src/feedback/fb-core.js');

const SR = 48000,
  N = 8192,
  HOP = 1024;
let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!cond) failures++;
};

// Deterministic noise
let seed = 12345;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
const dbToAmp = (db) => Math.pow(10, db / 20);

// Run a signal generator through the detector; gen(i) returns sample i. ref(i) optional (our playback).
function run(seconds, gen, ref, opts) {
  const det = new Detector(SR, opts);
  const total = Math.floor(seconds * SR);
  const buf = new Float32Array(total);
  const rbuf = ref ? new Float32Array(total) : null;
  for (let i = 0; i < total; i++) {
    buf[i] = gen(i);
    if (ref) rbuf[i] = ref(i);
  }
  const events = [];
  let firstFb = null;
  for (let end = N; end <= total; end += HOP) {
    const t = (end / SR) * 1000;
    const r = det.process(buf.subarray(end - N, end), t, rbuf ? rbuf.subarray(end - N, end) : undefined);
    for (const f of r.feedback) {
      events.push({ t, f: f.f, score: f.score });
      if (!firstFb) firstFb = { t, f: f.f, score: f.score };
    }
  }
  return { events, firstFb };
}

const noise = (db) => dbToAmp(db) * rnd();

// 1. Classic feedback: a tone building at 15 dB/s from -55 dBFS, in room noise
{
  const f0 = 2512;
  const r = run(3, (i) => {
    const t = i / SR;
    const amp = dbToAmp(Math.min(-55 + 15 * t, -6));
    return amp * Math.sin(2 * Math.PI * f0 * t) + noise(-60);
  });
  ok(!!r.firstFb, 'detects a building howl at 2512 Hz');
  if (r.firstFb) {
    ok(Math.abs(r.firstFb.f - f0) < 2, `frequency accurate (found ${r.firstFb.f.toFixed(1)} Hz)`);
    ok(r.firstFb.t < 900, `detected quickly (${Math.round(r.firstFb.t)} ms after it started, incl. the first 170 ms analysis window)`);
  }
}

// 2. Speech-like voice: harmonics, vibrato, syllables
{
  const r = run(5, (i) => {
    const t = i / SR;
    const f0 = 180 * (1 + 0.02 * Math.sin(2 * Math.PI * 5.5 * t)) * (1 + 0.1 * Math.sin(2 * Math.PI * 0.7 * t));
    const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t);
    let s = 0;
    // phase from instantaneous frequency (approximate)
    const ph = 2 * Math.PI * 180 * t + (180 * 0.02 * Math.cos(2 * Math.PI * 5.5 * t)) / 5.5 * -1;
    for (let h = 1; h <= 10; h++) s += Math.sin(h * ph * (f0 / 180)) / h;
    return 0.1 * env * s + noise(-60);
  });
  ok(r.events.length === 0, `no false alarm on a speaking voice (${r.events.length} events)`);
}

// 3. A sung note held with vibrato
{
  let ph = 0;
  const r = run(5, (i) => {
    const t = i / SR;
    const f = 440 * (1 + 0.015 * Math.sin(2 * Math.PI * 5 * t));
    ph += (2 * Math.PI * f) / SR;
    let s = 0;
    for (let h = 1; h <= 6; h++) s += Math.sin(h * ph) / (h * h);
    const att = Math.min(1, t / 0.05);
    return 0.2 * att * s + noise(-60);
  });
  ok(r.events.length === 0, `no false alarm on a held sung note with vibrato (${r.events.length} events)`);
}

// 4. A keyboard sine pad: pure and steady, but it starts at full level (no build-up)
{
  const r = run(5, (i) => {
    const t = i / SR;
    const att = Math.min(1, t / 0.02);
    return 0.1 * att * Math.sin(2 * Math.PI * 660 * t) + noise(-60);
  });
  ok(r.events.length === 0, `no false alarm on a steady pure tone that never built up (${r.events.length} events)`);
}

// 5. A swelling pure tone that is in our own playback → vetoed
{
  const tone = (i) => {
    const t = i / SR;
    return dbToAmp(Math.min(-55 + 15 * t, -6)) * Math.sin(2 * Math.PI * 1000 * t);
  };
  const r = run(3, (i) => tone(i) + noise(-60), (i) => tone(i) * 0.5);
  ok(r.events.length === 0, `no alarm when the swelling tone is in our own playback (${r.events.length} events)`);
}

// 6. Two howls at once
{
  const r = run(3, (i) => {
    const t = i / SR;
    return dbToAmp(Math.min(-55 + 14 * t, -10)) * Math.sin(2 * Math.PI * 1250 * t) + dbToAmp(Math.min(-58 + 16 * t, -10)) * Math.sin(2 * Math.PI * 3150 * t) + noise(-60);
  });
  const fs = new Set(r.events.map((e) => (Math.abs(e.f - 1250) < 5 ? 1250 : Math.abs(e.f - 3150) < 5 ? 3150 : 0)));
  ok(fs.has(1250) && fs.has(3150), `finds both rings at once (${[...fs].join(', ')})`);
}

// 7. Feedback under music: a howl building while a voice sings
{
  let ph = 0;
  const r = run(4, (i) => {
    const t = i / SR;
    const f = 300 * (1 + 0.015 * Math.sin(2 * Math.PI * 5 * t));
    ph += (2 * Math.PI * f) / SR;
    let s = 0;
    for (let h = 1; h <= 8; h++) s += Math.sin(h * ph) / h;
    const howl = t > 1 ? dbToAmp(Math.min(-50 + 18 * (t - 1), -8)) * Math.sin(2 * Math.PI * 1840 * t) : 0;
    return 0.08 * s + howl + noise(-60);
  });
  ok(!!r.firstFb && Math.abs(r.firstFb.f - 1840) < 3, `finds a howl under a singing voice (${r.firstFb ? r.firstFb.f.toFixed(1) + ' Hz at ' + Math.round(r.firstFb.t) + ' ms' : 'none'})`);
  ok(r.events.every((e) => Math.abs(e.f - 1840) < 3), 'and flags nothing else');
}

// 7b. A piano note: harmonic, no vibrato, decaying
{
  const r = run(4, (i) => {
    const t = i / SR;
    let s = 0;
    for (let h = 1; h <= 8; h++) s += (Math.sin(2 * Math.PI * 261.6 * h * t) / h) * Math.exp(-t * (1 + h * 0.4));
    return 0.3 * s + noise(-60);
  });
  ok(r.events.length === 0, `no false alarm on a decaying piano note (${r.events.length} events)`);
}

// 7c. A pitch slide (glissando)
{
  let ph = 0;
  const r = run(3, (i) => {
    const t = i / SR;
    ph += (2 * Math.PI * (500 + 400 * t)) / SR;
    return 0.1 * Math.min(1, t / 0.3) * Math.sin(ph) + noise(-60);
  });
  ok(r.events.length === 0, `no false alarm on a sliding pitch (${r.events.length} events)`);
}

// 7d. Noise bursts (applause, sound effects)
{
  let b0 = 0,
    b1 = 0;
  const r = run(4, (i) => {
    const t = i / SR;
    const w = rnd();
    b0 = 0.99 * b0 + w * 0.1;
    b1 = 0.6 * b1 + w * 0.3;
    const env = Math.sin(Math.PI * ((t * 1.5) % 1)) ** 2;
    return 0.3 * env * (b0 + b1);
  });
  ok(r.events.length === 0, `no false alarm on noise bursts (${r.events.length} events)`);
}

// 7e. A slow ring: only 5 dB/s, the kind that creeps up during a scene
{
  const r = run(6, (i) => {
    const t = i / SR;
    return dbToAmp(Math.min(-60 + 5 * t, -15)) * Math.sin(2 * Math.PI * 630 * t) + noise(-62);
  });
  ok(!!r.firstFb && Math.abs(r.firstFb.f - 630) < 2, `catches a slow 5 dB/s ring (${r.firstFb ? Math.round(r.firstFb.t) + ' ms, at about ' + Math.round(-60 + (5 * r.firstFb.t) / 1000) + ' dBFS' : 'missed'})`);
}

// 7f. A howl that is already loud and steady (saturated) right after a ring was confirmed elsewhere
{
  const det = new Detector(SR);
  const total = 4 * SR;
  const buf = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const t = i / SR;
    // first: a building ring at 1840 Hz that gets confirmed; at 2 s a second, already-saturated howl at 2512 Hz takes over
    const a = t < 2 ? dbToAmp(Math.min(-55 + 20 * t, -10)) * Math.sin(2 * Math.PI * 1840 * t) : 0;
    const b = t >= 2 ? 0.5 * Math.tanh(2 * Math.sin(2 * Math.PI * 2512 * t)) : 0;
    buf[i] = a + b + noise(-60);
  }
  let caughtSecond = null;
  for (let end = N; end <= total; end += HOP) {
    const t = (end / SR) * 1000;
    const r = det.process(buf.subarray(end - N, end), t);
    if (!caughtSecond && t > 2000 && r.feedback.some((x) => Math.abs(x.f - 2512) < 3)) caughtSecond = t;
  }
  ok(!!caughtSecond, `catches an already-saturated howl while the room is unstable (${caughtSecond ? Math.round(caughtSecond - 2000) + ' ms after it took over' : 'missed'})`);
}

// 8. Notch planner rules
{
  const p = new NotchPlanner({ bands: [4, 5, 6] });
  let a = p.hit(2500, 0);
  ok(a[0].kind === 'set' && a[0].band === 4 && a[0].gain === -3, 'first cut is -3 dB on the first owned band');
  ok(p.hit(2510, 500).length === 0, 'waits for the cut to settle before deepening');
  a = p.hit(2505, 2600);
  ok(a[0].gain === -6 && a[0].band === 4, 'deepens by 3 dB when the same ring returns');
  p.hit(2500, 5000);
  p.hit(2500, 8000);
  a = p.hit(2500, 11000);
  ok(a[0].kind === 'max' && p.notches[0].gain === -12, 'stops at -12 dB');
  p.hit(1000, 12000);
  p.hit(4000, 12000);
  a = p.hit(6300, 12000);
  ok(a[0].kind === 'set' && p.notches.length === 3, 'out of bands: re-uses the shallowest live notch');
  const fp = new NotchPlanner({ bands: [5, 6] });
  fp.hit(800, 0, { fixed: true });
  fp.hit(1600, 0, { fixed: true });
  ok(fp.hit(3000, 0)[0].kind === 'full', 'never steals a band from a rung-out (fixed) notch');
  const rp = new NotchPlanner({ bands: [6], releaseAfterMs: 1000 });
  rp.hit(2000, 0);
  ok(rp.release(1500)[0].kind === 'clear', 'live notch lifts after the quiet period');
  const sp = new NotchPlanner({ bands: [4, 5, 6] });
  sp.hit(500, 0);
  const acts = sp.loadFixed([{ f: 900, gain: -6 }, { f: 2200, gain: -9 }], 0);
  ok(acts.filter((x) => x.kind === 'set').length === 2 && sp.notches.length === 3, 'loads a scene’s saved notch set alongside live notches');
}

// Speed: one analysis frame
{
  const det = new Detector(SR);
  const frame = new Float32Array(N).map(() => rnd() * 0.1);
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 200; i++) det.process(frame, i * 21);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / 200;
  ok(ms < 5, `fast enough: ${ms.toFixed(2)} ms per frame (a frame arrives every 21 ms)`);
}

console.log(failures ? `\n${failures} FAILED` : '\nAll tests passed');
process.exit(failures ? 1 : 0);
