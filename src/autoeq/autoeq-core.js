// Feedback Illuminator — Auto-EQ core
// Pure maths: no DOM, no Web Audio. Runs in the app and in Node tests.
//
//   Measurement  — averages the measurement mic against the test signal we play
//                  (both as power per FFT bin), plus the room's background noise.
//                  Gives the system's response (transfer function) on a 1/12-octave grid.
//   TARGETS      — the curves we aim for (Flat, House, Speech, Warm).
//   fitEq()      — chooses up to N parametric bands (cut-first, boost limited) that
//                  bring the measured response closest to the target.
//   biquadDb()   — what one console EQ band does at a frequency (RBJ filters, as desks use).

(function (root) {
  'use strict';

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const log2 = Math.log2;

  // ───────── 1/12-octave frequency grid, 20 Hz – 20 kHz ─────────
  function makeGrid(perOct = 12, lo = 20, hi = 20000) {
    const n = Math.floor(log2(hi / lo) * perOct) + 1;
    const g = new Float64Array(n);
    for (let i = 0; i < n; i++) g[i] = lo * Math.pow(2, i / perOct);
    return g;
  }
  const GRID = makeGrid();

  // ───────── One EQ band's response (dB) at frequency f ─────────
  // type: 'peq' | 'lshv' | 'hshv'. Same RBJ cookbook filters a digital console uses.
  function coeffs(type, f0, gain, q, fs) {
    const A = Math.pow(10, gain / 40);
    const w0 = (2 * Math.PI * clamp(f0, 10, fs * 0.49)) / fs;
    const cw = Math.cos(w0),
      sw = Math.sin(w0);
    const alpha = sw / (2 * Math.max(0.1, q));
    if (type === 'lshv' || type === 'hshv') {
      const sA = 2 * Math.sqrt(A) * alpha;
      if (type === 'lshv')
        return [A * (A + 1 - (A - 1) * cw + sA), 2 * A * (A - 1 - (A + 1) * cw), A * (A + 1 - (A - 1) * cw - sA), A + 1 + (A - 1) * cw + sA, -2 * (A - 1 + (A + 1) * cw), A + 1 + (A - 1) * cw - sA];
      return [A * (A + 1 + (A - 1) * cw + sA), -2 * A * (A - 1 + (A + 1) * cw), A * (A + 1 + (A - 1) * cw - sA), A + 1 - (A - 1) * cw + sA, 2 * (A - 1 - (A + 1) * cw), A + 1 - (A - 1) * cw - sA];
    }
    return [1 + alpha * A, -2 * cw, 1 - alpha * A, 1 + alpha / A, -2 * cw, 1 - alpha / A];
  }
  function biquadDb(band, f, fs = 48000) {
    if (!band || !band.gain) return 0;
    const [b0, b1, b2, a0, a1, a2] = coeffs(band.type || 'peq', band.f, band.gain, band.q || 0.707, fs);
    const w = (2 * Math.PI * f) / fs;
    const c1 = Math.cos(w),
      s1 = Math.sin(w),
      c2 = Math.cos(2 * w),
      s2 = Math.sin(2 * w);
    const nr = b0 + b1 * c1 + b2 * c2,
      ni = -(b1 * s1 + b2 * s2);
    const dr = a0 + a1 * c1 + a2 * c2,
      di = -(a1 * s1 + a2 * s2);
    return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
  }
  function curveDb(bands, freqs = GRID, fs = 48000) {
    const out = new Float64Array(freqs.length);
    for (const b of bands) if (b && b.gain) for (let i = 0; i < freqs.length; i++) out[i] += biquadDb(b, freqs[i], fs);
    return out;
  }

  // ───────── Target curves (dB, relative) ─────────
  const TARGETS = {
    flat: { name: 'Flat', fn: () => 0 },
    house: {
      name: 'House curve (gentle tilt)',
      // +3 dB of warmth below 100 Hz easing to 0 at 1 kHz, then about −1.2 dB per octave above
      fn: (f) => (f <= 100 ? 3 : f <= 1000 ? 3 * (1 - log2(f / 100) / log2(10)) : -1.2 * log2(f / 1000)),
    },
    speech: {
      name: 'Speech clarity',
      // lows rolled away below 150 Hz, a touch of presence at 2–5 kHz, soft top
      fn: (f) => {
        let d = f < 150 ? Math.max(-9, -3 * log2(150 / f)) : 0;
        d += 1.5 * Math.exp(-Math.pow(log2(f / 3200) / 0.9, 2));
        if (f > 8000) d -= 1.5 * log2(f / 8000);
        return d;
      },
    },
    warm: {
      name: 'Warm music',
      fn: (f) => (f <= 120 ? 5 : f <= 1000 ? 5 * (1 - log2(f / 120) / log2(1000 / 120)) : -1.6 * log2(f / 1000)),
    },
  };
  function targetCurve(key, freqs = GRID) {
    const t = TARGETS[key] || TARGETS.flat;
    return Float64Array.from(freqs, (f) => t.fn(f));
  }

  // ───────── Measurement: average mic vs test signal ─────────
  // Feed it equal-length time frames of the measurement mic and of the signal we are playing.
  class Measurement {
    constructor(sampleRate, size = 16384) {
      this.sr = sampleRate;
      this.n = size;
      this.fft = (root.FBCore || require('../feedback/fb-core.js')).makeFFT(size);
      this.win = new Float64Array(size);
      for (let i = 0; i < size; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1));
      this.re = new Float64Array(size);
      this.im = new Float64Array(size);
      this.mic = new Float64Array(size / 2);
      this.ref = new Float64Array(size / 2);
      this.noise = new Float64Array(size / 2);
      this.frames = 0;
      this.noiseFrames = 0;
      this.peak = 0;
      this.binHz = sampleRate / size;
    }
    _acc(frame, into) {
      const n = this.n,
        re = this.re,
        im = this.im,
        off = frame.length - n;
      for (let i = 0; i < n; i++) {
        re[i] = (off + i >= 0 ? frame[off + i] : 0) * this.win[i];
        im[i] = 0;
      }
      this.fft(re, im);
      for (let k = 0; k < n / 2; k++) into[k] += re[k] * re[k] + im[k] * im[k];
    }
    addNoise(mic) {
      this._acc(mic, this.noise);
      this.noiseFrames++;
    }
    add(mic, ref) {
      for (let i = 0; i < mic.length; i++) this.peak = Math.max(this.peak, Math.abs(mic[i]));
      this._acc(mic, this.mic);
      this._acc(ref, this.ref);
      this.frames++;
    }
    // Power in a band around fc, from an accumulated spectrum
    _band(arr, fc, halfOct) {
      const lo = fc * Math.pow(2, -halfOct),
        hi = fc * Math.pow(2, halfOct);
      let k0 = Math.max(1, Math.round(lo / this.binHz)),
        k1 = Math.min(arr.length - 1, Math.round(hi / this.binHz));
      if (k1 < k0) k1 = k0;
      let s = 0;
      for (let k = k0; k <= k1; k++) s += arr[k];
      return s / (k1 - k0 + 1);
    }
    /**
     * @param {number} smoothOct  band width in octaves (1/6 for display, 1/3 for fitting)
     * @returns {{ freqs, tf, snr, micDb, noiseDb, frames, peak }}  tf = response in dB (unnormalised)
     */
    result(smoothOct = 1 / 6, freqs = GRID) {
      const F = Math.max(1, this.frames),
        NF = Math.max(1, this.noiseFrames);
      const tf = new Float64Array(freqs.length),
        snr = new Float64Array(freqs.length),
        micDb = new Float64Array(freqs.length),
        noiseDb = new Float64Array(freqs.length);
      for (let i = 0; i < freqs.length; i++) {
        const m = this._band(this.mic, freqs[i], smoothOct / 2) / F;
        const r = this._band(this.ref, freqs[i], smoothOct / 2) / F;
        const nz = this.noiseFrames ? this._band(this.noise, freqs[i], smoothOct / 2) / NF : 0;
        const sig = Math.max(m - nz, m * 0.02); // take the room noise out, never below −17 dB of what we heard
        tf[i] = 10 * Math.log10((sig + 1e-30) / (r + 1e-30));
        snr[i] = nz > 0 ? 10 * Math.log10(m / nz) : 60;
        micDb[i] = 10 * Math.log10(m + 1e-30);
        noiseDb[i] = 10 * Math.log10(nz + 1e-30);
      }
      return { freqs, tf, snr, micDb, noiseDb, frames: this.frames, peak: this.peak };
    }
  }

  // Power-average several measurements (several mic positions) into one response
  function averageResponses(list) {
    const n = list[0].tf.length;
    const tf = new Float64Array(n),
      snr = new Float64Array(n).fill(Infinity);
    for (let i = 0; i < n; i++) {
      let p = 0;
      for (const r of list) {
        p += Math.pow(10, r.tf[i] / 10);
        snr[i] = Math.min(snr[i], r.snr[i]);
      }
      tf[i] = 10 * Math.log10(p / list.length);
    }
    return { freqs: list[0].freqs, tf, snr };
  }

  // Smooth a dB curve over ±halfOct (power average), for display or fitting
  function smoothDb(freqs, db, halfOct) {
    const out = new Float64Array(db.length);
    for (let i = 0; i < db.length; i++) {
      let s = 0,
        c = 0;
      for (let j = 0; j < db.length; j++) {
        if (Math.abs(log2(freqs[j] / freqs[i])) <= halfOct) {
          s += Math.pow(10, db[j] / 10);
          c++;
        }
      }
      out[i] = 10 * Math.log10(s / c);
    }
    return out;
  }

  // ───────── The fitter ─────────
  const FIT_DEFAULTS = {
    bands: [1, 2, 3], // console bands we may use
    lo: 60, // fit range (Hz)
    hi: 12000,
    strength: 0.8, // fraction of each error to correct
    maxCut: -9,
    maxBoost: 3, // boosting fills holes that are often cancellations — keep it small
    minGain: 1, // don't bother below this
    minQ: 0.5,
    maxQ: 5,
    shelves: true, // allow a low shelf on the first band / high shelf on the last
    minSnr: 6, // ignore frequencies where the test signal was less than this above room noise
    fs: 48000,
  };

  /**
   * Fit EQ bands so that measured + EQ ≈ target.
   * @param {{freqs, tf, snr?}} meas   measured response (dB) on a grid
   * @param {Float64Array|number[]} target  target curve (dB) on the same grid
   * @returns {{ bands, correction, before, after, offset, rmsBefore, rmsAfter, weights }}
   */
  function fitEq(meas, target, opts = {}) {
    const o = { ...FIT_DEFAULTS, ...opts };
    const freqs = meas.freqs;
    const n = freqs.length;
    // 1/3-octave smoothing for the fit — the ear (and an EQ band) works in broad strokes
    const sm = smoothDb(freqs, meas.tf, 1 / 6);
    const w = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const f = freqs[i];
      let wi = f >= o.lo && f <= o.hi ? 1 : 0;
      // fade the weight in/out over a third of an octave at the range edges
      if (f < o.lo && f >= o.lo / 1.26) wi = 0.5;
      if (f > o.hi && f <= o.hi * 1.26) wi = 0.5;
      if (meas.snr && meas.snr[i] < o.minSnr) wi *= 0.1;
      w[i] = wi;
    }
    // Level doesn't matter, only shape: line the measurement up with the target (weighted mean, 200 Hz – 5 kHz)
    let sOff = 0,
      cOff = 0;
    for (let i = 0; i < n; i++) {
      if (freqs[i] >= 200 && freqs[i] <= 5000 && w[i] > 0.5) {
        sOff += sm[i] - target[i];
        cOff++;
      }
    }
    const offset = cOff ? sOff / cOff : 0;
    const err = Float64Array.from(sm, (v, i) => v - offset - target[i]); // + = too loud here

    const bandsAvail = o.bands.slice().sort((a, b) => a - b);
    const placed = [];
    const resid = (extra) => {
      const c = curveDb(extra || placed, freqs, o.fs);
      return Float64Array.from(err, (e, i) => e + c[i]);
    };
    const cost = (bands) => {
      const r = resid(bands);
      let s = 0,
        ws = 0;
      for (let i = 0; i < n; i++) {
        // overshooting into a boost is worse than leaving a little peak
        const v = r[i] < 0 ? r[i] * 1.3 : r[i];
        s += w[i] * v * v;
        ws += w[i];
      }
      return ws ? s / ws : 0;
    };
    const rms = (r) => {
      let s = 0,
        ws = 0;
      for (let i = 0; i < n; i++) {
        s += w[i] * r[i] * r[i];
        ws += w[i];
      }
      return ws ? Math.sqrt(s / ws) : 0;
    };
    const clampBand = (b) => {
      b.gain = clamp(Math.round(b.gain * 4) / 4, o.maxCut, o.maxBoost);
      b.q = clamp(b.q, b.type === 'peq' ? o.minQ : 0.5, b.type === 'peq' ? o.maxQ : 1.5);
      b.f = clamp(b.f, 20, 20000);
      return b;
    };

    // Greedy placement: biggest broad deviation first
    for (let bi = 0; bi < bandsAvail.length; bi++) {
      const r = resid();
      // find the largest weighted area (sum of a same-sign run) — broad problems beat narrow spikes
      let best = null;
      let i = 0;
      while (i < n) {
        if (w[i] === 0 || Math.abs(r[i]) < 0.5) {
          i++;
          continue;
        }
        const sign = Math.sign(r[i]);
        let j = i,
          area = 0,
          pk = i;
        while (j < n && Math.sign(r[j]) === sign && w[j] > 0) {
          area += Math.abs(r[j]) * w[j];
          if (Math.abs(r[j]) > Math.abs(r[pk])) pk = j;
          j++;
        }
        // boosts count for less: we would rather cut
        const score = sign < 0 ? area * 0.6 : area;
        if (!best || score > best.score) best = { i0: i, i1: j - 1, pk, sign, score };
        i = j;
      }
      if (!best) break;
      const peak = r[best.pk];
      const g0 = -peak * o.strength;
      if (Math.abs(g0) < o.minGain) break;
      // width between the half-height points
      const half = Math.abs(peak) / 2;
      let a = best.pk,
        b = best.pk;
      while (a > best.i0 && Math.abs(r[a - 1]) >= half) a--;
      while (b < best.i1 && Math.abs(r[b + 1]) >= half) b++;
      const bwOct = Math.max(1 / 6, log2(freqs[b] / freqs[a]) + 1 / 12);
      const p2 = Math.pow(2, bwOct);
      let band = { band: bandsAvail[bi], type: 'peq', f: freqs[best.pk], gain: g0, q: Math.sqrt(p2) / (p2 - 1) };
      // A problem that runs off the bottom or top of the range is a tilt: use a shelf
      const firstW = w.findIndex((x) => x > 0.5);
      const lastW = n - 1 - [...w].reverse().findIndex((x) => x > 0.5);
      if (o.shelves && best.i0 <= firstW + 1 && freqs[b] > freqs[firstW] * 1.4) band = { ...band, type: 'lshv', f: freqs[b], q: 0.707 };
      else if (o.shelves && best.i1 >= lastW - 1 && freqs[a] < freqs[lastW] / 1.4) band = { ...band, type: 'hshv', f: freqs[a], q: 0.707 };
      // a shelf's gain is reached far from its corner: use the run's average, not its peak
      if (band.type !== 'peq') {
        let s = 0,
          c = 0;
        for (let k = best.i0; k <= best.i1; k++) {
          if (band.type === 'lshv' ? freqs[k] <= band.f : freqs[k] >= band.f) {
            s += r[k];
            c++;
          }
        }
        band.gain = -(c ? s / c : peak) * o.strength;
      }
      const trial = [...placed, clampBand(band)];
      if (cost(trial) >= cost(placed) * 0.97) {
        // didn't help: try the plain bell instead of a shelf, else stop
        if (band.type !== 'peq') {
          const bell = clampBand({ band: bandsAvail[bi], type: 'peq', f: freqs[best.pk], gain: g0, q: Math.sqrt(p2) / (p2 - 1) });
          if (cost([...placed, bell]) < cost(placed) * 0.97) {
            placed.push(bell);
            continue;
          }
        }
        break;
      }
      placed.push(band);
    }

    // Refine: nudge each band's gain, frequency and Q while it keeps getting better
    for (let pass = 0; pass < 6; pass++) {
      let improved = false;
      for (const b of placed) {
        const tries = [
          ['gain', 0.5],
          ['gain', -0.5],
          ['f', 1.09],
          ['f', 1 / 1.09],
          ['q', 1.25],
          ['q', 1 / 1.25],
        ];
        for (const [k, d] of tries) {
          const before = cost(placed);
          const old = b[k];
          b[k] = k === 'gain' ? b[k] + d : b[k] * d;
          clampBand(b);
          if (cost(placed) < before - 1e-6) improved = true;
          else b[k] = old;
        }
      }
      if (!improved) break;
    }
    // Drop bands that ended up doing almost nothing
    const bands = placed.filter((b) => Math.abs(b.gain) >= o.minGain * 0.75).map((b) => ({ ...b, f: Math.round(b.f), q: Math.round(b.q * 100) / 100 }));
    const correction = curveDb(bands, freqs, o.fs);
    const before = err;
    const after = Float64Array.from(err, (e, i) => e + correction[i]);
    return { bands, correction, before, after, offset, smoothed: sm, rmsBefore: rms(before), rmsAfter: rms(after), weights: w };
  }

  const api = { GRID, makeGrid, biquadDb, curveDb, TARGETS, targetCurve, Measurement, averageResponses, smoothDb, fitEq, FIT_DEFAULTS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AutoEQ = api;
})(typeof self !== 'undefined' ? self : this);
