// Tests for the Auto-EQ measurement and fitter.
// Run: node test/autoeq-core.test.js
const A = require('../src/autoeq/autoeq-core.js');
const { coeffsFor } = (() => {
  // time-domain biquad (RBJ), to make a "room" out of real samples
  function coeffsFor(type, f0, gain, q, fs) {
    const Aa = Math.pow(10, gain / 40),
      w0 = (2 * Math.PI * f0) / fs,
      cw = Math.cos(w0),
      al = Math.sin(w0) / (2 * q),
      sA = 2 * Math.sqrt(Aa) * al;
    let c;
    if (type === 'lshv') c = [Aa * (Aa + 1 - (Aa - 1) * cw + sA), 2 * Aa * (Aa - 1 - (Aa + 1) * cw), Aa * (Aa + 1 - (Aa - 1) * cw - sA), Aa + 1 + (Aa - 1) * cw + sA, -2 * (Aa - 1 + (Aa + 1) * cw), Aa + 1 + (Aa - 1) * cw - sA];
    else if (type === 'hshv') c = [Aa * (Aa + 1 + (Aa - 1) * cw + sA), -2 * Aa * (Aa - 1 + (Aa + 1) * cw), Aa * (Aa + 1 + (Aa - 1) * cw - sA), Aa + 1 - (Aa - 1) * cw + sA, 2 * (Aa - 1 - (Aa + 1) * cw), Aa + 1 - (Aa - 1) * cw - sA];
    else c = [1 + al * Aa, -2 * cw, 1 - al * Aa, 1 + al / Aa, -2 * cw, 1 - al / Aa];
    return c.map((v) => v / c[3]);
  }
  return { coeffsFor };
})();

let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!cond) failures++;
};
const SR = 48000;
let seed = 99;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
const at = (freqs, arr, f) => {
  let best = 0;
  for (let i = 0; i < freqs.length; i++) if (Math.abs(Math.log2(freqs[i] / f)) < Math.abs(Math.log2(freqs[best] / f))) best = i;
  return arr[best];
};

// A typical small room: boomy low end, a honky low-mid bump, a dip at 2.5k, dull top
const ROOM = [
  { type: 'lshv', f: 160, gain: 5, q: 0.707 },
  { type: 'peq', f: 315, gain: 4, q: 1.4 },
  { type: 'peq', f: 2500, gain: -4, q: 1.2 },
  { type: 'hshv', f: 7000, gain: -5, q: 0.707 },
];

// 1 — the biquad maths
{
  const b = { type: 'peq', f: 1000, gain: -6, q: 2 };
  ok(Math.abs(A.biquadDb(b, 1000) + 6) < 0.05, 'a −6 dB bell is −6 dB at its centre');
  ok(Math.abs(A.biquadDb(b, 100)) < 0.1, '…and flat far away');
  const s = { type: 'lshv', f: 200, gain: 6, q: 0.707 };
  ok(Math.abs(A.biquadDb(s, 30) - 6) < 0.3 && Math.abs(A.biquadDb(s, 5000)) < 0.2, 'a low shelf lifts the lows only');
}

// 2 — measuring a real signal through a "room"
{
  const N = SR * 4;
  const ref = new Float32Array(N),
    mic = new Float32Array(N);
  // pink-ish noise (Paul Kellet) as the test signal
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < N; i++) {
    const w = rnd();
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
    ref[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.05;
    b6 = w * 0.115926;
  }
  // through the room filters, with 12 ms of travel time and quiet background noise
  let x = Float32Array.from(ref);
  for (const r of ROOM) {
    const [c0, c1, c2, , c4, c5] = coeffsFor(r.type, r.f, r.gain, r.q, SR);
    const y = new Float32Array(N);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < N; i++) {
      const v = c0 * x[i] + c1 * x1 + c2 * x2 - c4 * y1 - c5 * y2;
      x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
    }
    x = y;
  }
  const delay = Math.round(0.012 * SR);
  for (let i = 0; i < N; i++) mic[i] = 0.5 * (i >= delay ? x[i - delay] : 0) + rnd() * 0.0003;
  const m = new A.Measurement(SR, 16384);
  for (let end = 16384; end <= N; end += 4096) m.add(mic.subarray(end - 16384, end), ref.subarray(end - 16384, end));
  for (let end = 16384; end <= SR; end += 4096) {
    const nz = Float32Array.from({ length: 16384 }, () => rnd() * 0.0003);
    m.addNoise(nz);
  }
  const res = m.result(1 / 6);
  const truth = A.curveDb(ROOM, res.freqs);
  // compare shapes (level offset removed at 1 kHz)
  const off = at(res.freqs, res.tf, 1000) - at(res.freqs, truth, 1000);
  let worst = 0;
  for (const f of [80, 160, 315, 630, 1250, 2500, 5000, 10000]) worst = Math.max(worst, Math.abs(at(res.freqs, res.tf, f) - off - at(res.freqs, truth, f)));
  ok(worst < 1.5, `measured response matches the room within ${worst.toFixed(2)} dB (80 Hz – 10 kHz)`);
  ok(at(res.freqs, res.snr, 1000) > 20, 'reports a healthy signal-to-noise ratio');

  // 3 — fitting EQ to that measurement
  const target = A.targetCurve('flat');
  const fit = A.fitEq(res, target, { bands: [1, 2, 3, 4], maxBoost: 3, maxCut: -9 });
  ok(fit.bands.length >= 3, `uses ${fit.bands.length} bands: ${fit.bands.map((b) => `${b.type} ${b.f}Hz ${b.gain > 0 ? '+' : ''}${b.gain}dB Q${b.q}`).join(' · ')}`);
  ok(fit.rmsAfter < fit.rmsBefore * 0.5, `cuts the error by more than half (${fit.rmsBefore.toFixed(2)} → ${fit.rmsAfter.toFixed(2)} dB rms)`);
  ok(fit.bands.every((b) => b.gain <= 3 && b.gain >= -9), 'stays inside the boost/cut limits');
  const corr = A.curveDb(fit.bands, res.freqs);
  ok(at(res.freqs, corr, 100) < -2.5, `pulls down the boomy low end (${at(res.freqs, corr, 100).toFixed(1)} dB at 100 Hz)`);
}

// 4 — limits and targets
{
  const freqs = A.GRID;
  // a deep narrow notch (a cancellation) should NOT be filled with a big boost
  const tf = Float64Array.from(freqs, (f) => -15 * Math.exp(-Math.pow(Math.log2(f / 900) / 0.08, 2)));
  const fit = A.fitEq({ freqs, tf }, A.targetCurve('flat'), { bands: [1, 2, 3], maxBoost: 3 });
  ok(fit.bands.every((b) => b.gain <= 3), `never boosts more than +3 dB into a cancellation (${fit.bands.map((b) => b.gain).join(', ') || 'no bands'})`);

  // already flat → nothing to do
  const flat = A.fitEq({ freqs, tf: new Float64Array(freqs.length) }, A.targetCurve('flat'), { bands: [1, 2, 3] });
  ok(flat.bands.length === 0, 'leaves a flat system alone');

  // only uses the bands it was given
  const tf2 = A.curveDb(ROOM, freqs);
  const f2 = A.fitEq({ freqs, tf: tf2 }, A.targetCurve('flat'), { bands: [2, 6] });
  ok(f2.bands.length <= 2 && f2.bands.every((b) => [2, 6].includes(b.band)), `only touches bands 2 and 6 (${f2.bands.map((b) => b.band).join(', ')})`);

  // house curve: a flat system gets a tilt
  const h = A.fitEq({ freqs, tf: new Float64Array(freqs.length) }, A.targetCurve('house'), { bands: [1, 2, 3], maxBoost: 6 });
  const res = A.curveDb(h.bands, freqs);
  ok(at(freqs, res, 60) > at(freqs, res, 8000) + 3, `a flat system aimed at the house curve gets warmer lows than highs (${at(freqs, res, 60).toFixed(1)} vs ${at(freqs, res, 8000).toFixed(1)} dB)`);

  // averaging positions
  const avg = A.averageResponses([
    { freqs, tf: new Float64Array(freqs.length).fill(0), snr: new Float64Array(freqs.length).fill(30) },
    { freqs, tf: new Float64Array(freqs.length).fill(-6), snr: new Float64Array(freqs.length).fill(12) },
  ]);
  ok(Math.abs(avg.tf[50] - -2.04) < 0.05 && avg.snr[50] === 12, 'averages mic positions by power and keeps the worst SNR');

  const t0 = Date.now();
  for (let i = 0; i < 5; i++) A.fitEq({ freqs, tf: tf2 }, A.targetCurve('house'), { bands: [1, 2, 3, 4, 5, 6] });
  const ms = (Date.now() - t0) / 5;
  ok(ms < 400, `fits 6 bands quickly (${ms.toFixed(0)} ms)`);
}

console.log(failures ? `\n${failures} FAILED` : '\nAll Auto-EQ tests passed');
process.exit(failures ? 1 : 0);
