// FC Theatre — anti-feedback detector core ("feedback-core")
// Pure DSP: no DOM, no Web Audio. Feed it time-domain frames; it returns the
// spectrum and a scored list of ringing peaks. Runs in the app and in Node tests.
//
// Six tests separate feedback from music and voice:
//   1 Prominence   — peak stands well above its neighbours
//   2 Pure tone    — no harmonic series around it
//   3 Steady pitch — frequency holds still (no vibrato / glide)
//   4 Growth       — level rising, or holding high
//   5 Persistence  — lasts long enough
//   6 Not playback — absent from the audio we are playing ourselves (veto)

(function (root) {
  'use strict';

  // ───────── FFT (radix-2, in place) ─────────
  function makeFFT(n) {
    const levels = Math.log2(n);
    if (levels % 1) throw new Error('FFT size must be a power of 2');
    const cos = new Float64Array(n / 2);
    const sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      cos[i] = Math.cos((2 * Math.PI * i) / n);
      sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0, x = i; b < levels; b++, x >>= 1) r = (r << 1) | (x & 1);
      rev[i] = r;
    }
    return function fft(re, im) {
      for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (j > i) {
          let t = re[i];
          re[i] = re[j];
          re[j] = t;
          t = im[i];
          im[i] = im[j];
          im[j] = t;
        }
      }
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1;
        const step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = i, k = 0; j < i + half; j++, k += step) {
            const l = j + half;
            const tre = re[l] * cos[k] + im[l] * sin[k];
            const tim = -re[l] * sin[k] + im[l] * cos[k];
            re[l] = re[j] - tre;
            im[l] = im[j] - tim;
            re[j] += tre;
            im[j] += tim;
          }
        }
      }
    };
  }

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  const DEFAULTS = {
    size: 8192,
    minHz: 80,
    maxHz: 12000,
    floorDb: -75, // ignore peaks quieter than this (dBFS)
    minProminence: 10, // dB above neighbours to even be considered
    maxPeaks: 12,
    threshold: 70, // score at which a peak is called feedback
    warnMargin: 25, // score within this of threshold = warning
    minAgeMs: 150,
    trackGapMs: 140, // a track survives this long without being seen
  };

  class Detector {
    constructor(sampleRate, opts = {}) {
      this.sr = sampleRate;
      this.o = { ...DEFAULTS, ...opts };
      const n = this.o.size;
      this.n = n;
      this.fft = makeFFT(n);
      this.win = new Float64Array(n);
      let wsum = 0;
      for (let i = 0; i < n; i++) {
        this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
        wsum += this.win[i];
      }
      this.norm = 2 / wsum; // amplitude of a full-scale sine → 1.0
      this.re = new Float64Array(n);
      this.im = new Float64Array(n);
      this.db = new Float32Array(n / 2);
      this.refDb = new Float32Array(n / 2);
      // running totals of power, so a neighbourhood average costs one subtraction
      this.cum = new Float64Array(n / 2 + 1);
      this.cumRef = new Float64Array(n / 2 + 1);
      this.hasRef = false;
      this.binHz = sampleRate / n;
      this.tracks = [];
      this.nextId = 1;
      this.boostUntil = 0; // extra watchfulness after a scene change
      this.lastFbAt = -Infinity; // when feedback was last confirmed
      this.notched = []; // frequencies already notched on the desk (set by the app)
    }

    // The app tells the detector where its notches are, so a ring that survives a cut is recognised
    setNotched(freqs) {
      this.notched = freqs.slice();
    }

    setThreshold(t) {
      this.o.threshold = clamp(t, 30, 95);
    }

    // After GO / a mic scene change, feedback is most likely: listen harder for a few seconds
    sceneChanged(nowMs, forMs = 3000) {
      this.boostUntil = nowMs + forMs;
    }

    _spectrum(frame, out) {
      const n = this.n,
        re = this.re,
        im = this.im,
        w = this.win;
      const off = frame.length - n;
      for (let i = 0; i < n; i++) {
        re[i] = (off + i >= 0 ? frame[off + i] : 0) * w[i];
        im[i] = 0;
      }
      this.fft(re, im);
      const cum = out === this.db ? this.cum : this.cumRef;
      cum[0] = 0;
      for (let k = 0; k < n / 2; k++) {
        const pw = (re[k] * re[k] + im[k] * im[k]) * this.norm * this.norm;
        out[k] = 10 * Math.log10(pw + 1e-24);
        cum[k + 1] = cum[k] + pw;
      }
    }

    // Mean level (dB) of the neighbourhood around bin k, ±1/3 octave, skipping the peak's own skirt
    _floor(arr, k) {
      const cum = arr === this.db ? this.cum : this.cumRef;
      const lo = Math.max(1, Math.floor(k / 1.26)),
        hi = Math.min(arr.length - 1, Math.ceil(k * 1.26));
      const sLo = Math.max(lo, k - 4),
        sHi = Math.min(hi, k + 4);
      const sum = cum[hi + 1] - cum[lo] - (cum[sHi + 1] - cum[sLo]);
      const cnt = hi - lo + 1 - (sHi - sLo + 1);
      return cnt > 0 ? 10 * Math.log10(Math.max(sum, 0) / cnt + 1e-24) : -140;
    }

    // Is there a clear peak near frequency f in `arr`? Returns its prominence in dB (or -Infinity)
    _peakNear(arr, f, tolBins = 2) {
      const k = Math.round(f / this.binHz);
      if (k < 2 || k >= arr.length - 2) return -Infinity;
      let best = -Infinity,
        bk = k;
      for (let i = Math.max(1, k - tolBins); i <= Math.min(arr.length - 2, k + tolBins); i++) {
        if (arr[i] > best) {
          best = arr[i];
          bk = i;
        }
      }
      return best - this._floor(arr, bk);
    }

    _pickPeaks() {
      const db = this.db,
        o = this.o;
      const k0 = Math.max(2, Math.floor(o.minHz / this.binHz)),
        k1 = Math.min(db.length - 3, Math.ceil(o.maxHz / this.binHz));
      const peaks = [];
      for (let k = k0; k <= k1; k++) {
        const v = db[k];
        if (v < o.floorDb) continue;
        if (!(v > db[k - 1] && v >= db[k + 1] && v > db[k - 2] && v >= db[k + 2])) continue;
        const prom = v - this._floor(db, k);
        if (prom < o.minProminence) continue;
        // Parabolic interpolation for the true frequency and level
        const a = db[k - 1],
          b = v,
          c = db[k + 1];
        const den = a - 2 * b + c;
        const p = den !== 0 ? (0.5 * (a - c)) / den : 0;
        // Peak shape: a pure sine (feedback) falls ~30+ dB three bins either side of its peak;
        // vibrato, voices and noise smear into broad or lumpy peaks
        const L = b - 0.25 * (a - c) * p;
        const shape = Math.max(b - db[k - 3], b - db[k + 3]);
        // Width at -6 dB on each side, in bins. A pure tone through this window is ~1.0 bin each side;
        // nearby music raises a skirt far out but not the -6 dB point, while vibrato widens it.
        const cross = (dir) => {
          for (let j = 1; j <= 8; j++) {
            const i = k + dir * j;
            if (i < 1 || i >= db.length - 1) break;
            if (db[i] < L - 6) {
              const prev = db[i - dir];
              const frac = prev !== db[i] ? (prev - (L - 6)) / (prev - db[i]) : 1;
              return Math.abs(i - dir + dir * frac - (k + p));
            }
          }
          return 9;
        };
        const halfW = Math.max(cross(-1), cross(1));
        peaks.push({ k, f: (k + p) * this.binHz, level: L, prom, shape, halfW });
      }
      peaks.sort((x, y) => y.prom - x.prom);
      return peaks.slice(0, o.maxPeaks);
    }

    // Exact frequency of a clear peak near f (within ±tol bins), or null
    _exactPeak(arr, f, tolBins = 2) {
      const k = Math.round(f / this.binHz);
      if (k < 3 || k >= arr.length - 3) return null;
      let bk = -1,
        best = -Infinity;
      for (let i = Math.max(2, k - tolBins); i <= Math.min(arr.length - 3, k + tolBins); i++) {
        if (arr[i] > best && arr[i] > arr[i - 1] && arr[i] >= arr[i + 1]) {
          best = arr[i];
          bk = i;
        }
      }
      if (bk < 0 || best - this._floor(arr, bk) < 9) return null;
      const a = arr[bk - 1],
        b = arr[bk],
        c = arr[bk + 1];
      const den = a - 2 * b + c;
      return (bk + (den ? (0.5 * (a - c)) / den : 0)) * this.binHz;
    }

    // Harmonic test: a note has partials at exactly 2f, 3f (or f is exactly a partial of f/2, f/3).
    // "Exactly" matters: under a singer, a howl often lands NEAR a voice harmonic by chance.
    _harmonic(f) {
      let hits = 0;
      const match = (target) => {
        const g = this._exactPeak(this.db, target);
        return g != null && Math.abs(g - target) <= Math.max(2.5, target * 0.002);
      };
      // Upward (2f, 3f): a note's partials smear with vibrato, so look leniently; a howl has none
      for (const m of [2, 3]) if (f * m < this.sr / 2 - 200 && this._peakNear(this.db, f * m, 2 + m) > 9) hits++;
      // Downward (f/2, f/3): strict, because a howl often sits near a voice harmonic by chance
      for (const d of [2, 3]) if (f / d > 60 && match(f / d)) hits++;
      return hits;
    }

    /**
     * Analyse one frame.
     * @param {Float32Array} frame  latest audio (at least `size` samples; the newest `size` are used)
     * @param {number} nowMs        time stamp in ms
     * @param {Float32Array} [ref]  the same moment of our own playback (for the veto), optional
     * @returns {{ spectrum: Float32Array, tracks: object[], feedback: object[], warnings: object[] }}
     */
    process(frame, nowMs, ref) {
      this._spectrum(frame, this.db);
      this.hasRef = !!ref;
      if (ref) this._spectrum(ref, this.refDb);
      const peaks = this._pickPeaks();

      // ── Track peaks from frame to frame ──
      for (const t of this.tracks) t.seen = false;
      for (const p of peaks) {
        let best = null,
          bd = Infinity;
        for (const t of this.tracks) {
          if (t.seen) continue;
          const d = Math.abs(t.f - p.f);
          if (d < Math.max(4, t.f * 0.006) && d < bd) {
            bd = d;
            best = t;
          }
        }
        const harm = this._harmonic(p.f);
        const inRef = this.hasRef ? this._peakNear(this.refDb, p.f, 3) > 10 : false;
        if (!best) {
          best = { id: this.nextId++, born: nowMs, hist: [], f: p.f };
          this.tracks.push(best);
        }
        best.seen = true;
        best.last = nowMs;
        best.f = p.f;
        const sharp = p.halfW <= 1.35 && p.shape >= Math.min(25, p.prom - 3);
        best.hist.push({ t: nowMs, f: p.f, level: p.level, prom: p.prom, harm, inRef, sharp });
        // Build-up: feedback climbs steadily (a few to ~80 dB/s) for a while; a note's attack is near-instant
        const hh = best.hist;
        if (hh.length >= 4) {
          const a = hh[hh.length - 4],
            b = hh[hh.length - 1];
          const dt = b.t - a.t;
          const rate = dt > 0 ? ((b.level - a.level) / dt) * 1000 : 0;
          // must rise continuously: any dip (e.g. vibrato's wobble) restarts the count
          // An instant note attack looks like a ~170 ms rise through the analysis window, then stops;
          // feedback keeps climbing. So: a continuous rise lasting 250 ms or more, at almost any speed.
          if (rate > 2 && rate < 400) best.growMs = (best.growMs || 0) + (b.t - hh[hh.length - 2].t);
          else best.growMs = 0;
          if (best.growMs >= 250) best.grew = true;
        }
        while (best.hist.length && nowMs - best.hist[0].t > 600) best.hist.shift();
      }
      this.tracks = this.tracks.filter((t) => nowMs - t.last <= this.o.trackGapMs);

      // ── Score each track on the six tests ──
      const threshold = this.o.threshold - (nowMs < this.boostUntil ? 10 : 0);
      const out = [];
      for (const t of this.tracks) {
        const h = t.hist;
        if (h.length < 3) continue;
        const age = nowMs - t.born;
        const n = h.length;
        const meanF = h.reduce((s, x) => s + x.f, 0) / n;
        const sdF = Math.sqrt(h.reduce((s, x) => s + (x.f - meanF) ** 2, 0) / n);
        const meanProm = h.reduce((s, x) => s + x.prom, 0) / n;
        const harmFrac = h.filter((x) => x.harm > 0).length / n;
        const refFrac = h.filter((x) => x.inRef).length / n;
        // level slope (dB/s) over the recent history
        const tm = h.reduce((s, x) => s + x.t, 0) / n;
        const lm = h.reduce((s, x) => s + x.level, 0) / n;
        let num = 0,
          den = 0;
        for (const x of h) {
          num += (x.t - tm) * (x.level - lm);
          den += (x.t - tm) ** 2;
        }
        const slope = den > 0 ? (num / den) * 1000 : 0;
        const level = h[n - 1].level;

        const sharpFrac = h.filter((x) => x.sharp).length / n;
        const sProm = clamp((meanProm - 10) / 12, 0, 1) * 25; // 1
        const sPure = (1 - harmFrac) * 15 + sharpFrac * 20; // 2 (no harmonics + a needle-sharp peak)
        const sSteady = clamp((2.5 - sdF) / 2, 0, 1) * 15; // 3 (≤0.5 Hz full marks, ≥2.5 Hz none)
        const grew = !!t.grew;
        const sGrowth = grew ? 15 : slope > 2 && slope < 400 ? 8 : 0; // 4
        const sPersist = clamp(age / 400, 0, 1) * 10; // 5
        let score = sProm + sPure + sSteady + sGrowth + sPersist;
        if (refFrac > 0.3) score *= 0.2; // 6 — it's in our own playback

        const r = {
          id: t.id,
          f: meanF,
          level,
          score: Math.round(score),
          age,
          prom: meanProm,
          sdHz: sdF,
          slope,
          harmonic: harmFrac,
          inPlayback: refFrac > 0.3,
          grew,
          sharp: sharpFrac,
          runaway: false,
          // Feedback must have been seen building up and be a needle-sharp pure tone; anything else can only warn
          state: score >= threshold && age >= this.o.minAgeMs && grew && sharpFrac >= 0.6 && harmFrac < 0.5 ? 'feedback' : score >= threshold - this.o.warnMargin ? 'warning' : 'ok',
        };
        out.push(r);
      }
      // Runaway rule: a howl that is already loud and steady may never be seen "building" again —
      // it saturates and grows distortion harmonics. Loud + dominant + needle-sharp + rock-steady
      // + not fading + not our playback = feedback, whatever the other tests say.
      // Only while the room is already unstable: feedback confirmed in the last 10 s, or a ring
      // that survived a notch. A loud keyboard sine in a calm room is left alone.
      const loudest = out.reduce((m, r) => Math.max(m, r.level), -Infinity);
      const unstable = nowMs - this.lastFbAt < 10000;
      for (const r of out) {
        if (r.state === 'feedback' || r.inPlayback) continue;
        const survivedCut = this.notched.some((f) => Math.abs(Math.log2(f / r.f)) < 1 / 6);
        const looksLikeHowl = r.level >= -24 && r.level >= loudest - 3 && r.prom >= 30 && r.sharp >= 0.8 && r.sdHz < 0.4 && r.slope > -3 && r.age >= 500;
        if (looksLikeHowl && !unstable && !survivedCut) {
          // Could be a howl that started before we listened, or a held keyboard note: ask, don't cut
          r.suspect = true;
          if (r.state === 'ok') r.state = 'warning';
          continue;
        }
        if (looksLikeHowl) {
          r.state = 'feedback';
          r.runaway = true;
          r.score = Math.max(r.score, threshold);
        }
      }
      out.sort((a, b) => b.score - a.score);
      if (out.some((r) => r.state === 'feedback')) this.lastFbAt = nowMs;
      return {
        spectrum: this.db,
        tracks: out,
        feedback: out.filter((x) => x.state === 'feedback'),
        warnings: out.filter((x) => x.state === 'warning'),
        threshold,
      };
    }
  }

  // ───────── Notch planner (desk-independent) ─────────
  // Decides what to do with each detection; the app turns its actions into desk messages.
  class NotchPlanner {
    constructor(opts = {}) {
      this.o = {
        bands: [4, 5, 6], // EQ bands we own
        firstCut: -3,
        step: -3,
        maxCut: -12,
        q: 9,
        mergeOct: 1 / 6,
        settleMs: 2000, // after a cut, give the ring this long to die before deepening
        releaseAfterMs: 10 * 60 * 1000,
        releaseStep: 3,
        ...opts,
      };
      this.notches = []; // { band, f, gain, q, fixed, lastHit, changedAt }
    }

    setBands(bands) {
      this.o.bands = bands.slice().sort((a, b) => a - b);
      // drop notches on bands we no longer own
      const gone = this.notches.filter((n) => !this.o.bands.includes(n.band));
      this.notches = this.notches.filter((n) => this.o.bands.includes(n.band));
      return gone.map((n) => ({ kind: 'clear', band: n.band }));
    }

    near(f) {
      return this.notches.find((n) => Math.abs(Math.log2(f / n.f)) < this.o.mergeOct);
    }

    /** A ring was confirmed at f. Returns actions: [{kind:'set', band, f, gain, q, fixed, isNew}] or [{kind:'full', f}] */
    hit(f, nowMs, { fixed = false, force = false } = {}) {
      const o = this.o;
      const ex = this.near(f);
      if (ex) {
        ex.lastHit = nowMs;
        if (fixed && !ex.fixed) ex.fixed = true;
        if (!force && nowMs - ex.changedAt < o.settleMs) return []; // still settling from the last cut
        if (ex.gain <= o.maxCut) return [{ kind: 'max', band: ex.band, f: ex.f }];
        ex.gain = Math.max(o.maxCut, ex.gain + o.step);
        ex.changedAt = nowMs;
        return [{ kind: 'set', band: ex.band, f: ex.f, gain: ex.gain, q: ex.q, fixed: ex.fixed, isNew: false }];
      }
      let band = o.bands.find((b) => !this.notches.some((n) => n.band === b));
      if (band == null) {
        // Out of bands: re-use the shallowest live notch
        const live = this.notches.filter((n) => !n.fixed).sort((a, b) => b.gain - a.gain);
        if (!live.length) return [{ kind: 'full', f }];
        band = live[0].band;
        this.notches = this.notches.filter((n) => n !== live[0]);
      }
      const n = { band, f, gain: o.firstCut, q: o.q, fixed, lastHit: nowMs, changedAt: nowMs };
      this.notches.push(n);
      return [{ kind: 'set', band, f, gain: n.gain, q: n.q, fixed, isNew: true }];
    }

    /** Lift live notches that haven't rung for a while. Call about once a minute. */
    release(nowMs) {
      const acts = [];
      for (const n of [...this.notches]) {
        if (n.fixed || nowMs - n.lastHit < this.o.releaseAfterMs || nowMs - n.changedAt < this.o.releaseAfterMs) continue;
        n.gain = Math.min(0, n.gain + this.o.releaseStep);
        n.changedAt = nowMs;
        if (n.gain >= 0) {
          this.notches = this.notches.filter((x) => x !== n);
          acts.push({ kind: 'clear', band: n.band });
        } else acts.push({ kind: 'set', band: n.band, f: n.f, gain: n.gain, q: n.q, fixed: false, isNew: false });
      }
      return acts;
    }

    remove(band) {
      this.notches = this.notches.filter((n) => n.band !== band);
      return [{ kind: 'clear', band }];
    }

    clear(which = 'live') {
      const gone = this.notches.filter((n) => which === 'all' || !n.fixed);
      this.notches = this.notches.filter((n) => !gone.includes(n));
      return gone.map((n) => ({ kind: 'clear', band: n.band }));
    }

    /** Replace the fixed notches with a saved set (e.g. the ones rung out for a mic scene). */
    loadFixed(set, nowMs) {
      const acts = this.notches.filter((n) => n.fixed).map((n) => ({ kind: 'clear', band: n.band }));
      this.notches = this.notches.filter((n) => !n.fixed);
      for (const s of set || []) {
        let band = this.o.bands.find((b) => !this.notches.some((n) => n.band === b));
        if (band == null) {
          const live = this.notches.filter((n) => !n.fixed).sort((a, b) => b.gain - a.gain);
          if (!live.length) break;
          band = live[0].band;
          this.notches = this.notches.filter((n) => n !== live[0]);
        }
        this.notches.push({ band, f: s.f, gain: s.gain, q: s.q || this.o.q, fixed: true, lastHit: nowMs, changedAt: nowMs });
        acts.push({ kind: 'set', band, f: s.f, gain: s.gain, q: s.q || this.o.q, fixed: true, isNew: true });
      }
      // a band both cleared and set → keep only the set
      const setBands = new Set(acts.filter((a) => a.kind === 'set').map((a) => a.band));
      return acts.filter((a) => a.kind === 'set' || !setBands.has(a.band));
    }

    fixedSet() {
      return this.notches.filter((n) => n.fixed).map((n) => ({ f: n.f, gain: n.gain, q: n.q }));
    }
  }

  const api = { Detector, NotchPlanner, makeFFT, DEFAULTS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FBCore = api;
})(typeof self !== 'undefined' ? self : this);
