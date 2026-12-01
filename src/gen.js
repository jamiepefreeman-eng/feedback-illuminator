// Feedback Illuminator — Signal generator (pink, white, brown noise, sine tone, log sweep)
// Used on its own (Generator tab) and by Auto-EQ. Plays into the chosen output device,
// or into the practice room. `tap` carries exactly what we play, for measuring against.
(function () {
  'use strict';
  const { ctx, room } = window.FI;
  const SIG = {
    pink: 'Pink noise',
    white: 'White noise',
    brown: 'Brown noise',
    sweep: 'Sine sweep (20 Hz – 20 kHz)',
    sine: 'Sine tone',
  };
  const RMS = 0.25; // buffers are made at −12 dBFS RMS; the level control sits on top
  const SWEEP_SEC = 4;
  const bufs = {};

  function normalise(d) {
    let s = 0;
    for (let i = 0; i < d.length; i++) s += d[i] * d[i];
    const k = RMS / Math.sqrt(s / d.length);
    for (let i = 0; i < d.length; i++) d[i] *= k;
  }
  function makeBuffer(type) {
    if (bufs[type]) return bufs[type];
    const sr = ctx.sampleRate;
    const len = type === 'sweep' ? SWEEP_SEC * sr : 10 * sr;
    const b = ctx.createBuffer(1, len, sr);
    const d = b.getChannelData(0);
    if (type === 'white') for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    else if (type === 'pink') {
      // Paul Kellet's pink filter: −3 dB per octave, equal energy per octave
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      for (let i = 0; i < len; i++) {
        const w = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + w * 0.0555179;
        b1 = 0.99332 * b1 + w * 0.0750759;
        b2 = 0.969 * b2 + w * 0.153852;
        b3 = 0.8665 * b3 + w * 0.3104856;
        b4 = 0.55 * b4 + w * 0.5329522;
        b5 = -0.7616 * b5 - w * 0.016898;
        d[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
        b6 = w * 0.115926;
      }
    } else if (type === 'brown') {
      let x = 0;
      for (let i = 0; i < len; i++) {
        x = (x + 0.02 * (Math.random() * 2 - 1)) / 1.02;
        d[i] = x;
      }
    } else if (type === 'sweep') {
      // exponential sweep, so each octave gets equal time (like pink noise)
      const f0 = 20, f1 = 20000, T = SWEEP_SEC;
      const K = Math.log(f1 / f0);
      for (let i = 0; i < len; i++) {
        const t = i / sr;
        d[i] = Math.sin(((2 * Math.PI * f0 * T) / K) * (Math.exp((t / T) * K) - 1));
      }
      const fade = Math.round(sr * 0.01);
      for (let i = 0; i < fade; i++) {
        d[i] *= i / fade;
        d[len - 1 - i] *= i / fade;
      }
    }
    // gentle edges on the noise loops (they are long enough that the seam is inaudible)
    normalise(d);
    bufs[type] = b;
    return b;
  }

  const out = ctx.createGain(); // level
  out.gain.value = 0;
  const tap = ctx.createGain(); // what we play (for Auto-EQ's reference)
  out.connect(tap);
  const toDevice = ctx.createGain();
  toDevice.gain.value = 0;
  out.connect(toDevice);
  toDevice.connect(ctx.destination);
  const toRoom = ctx.createGain();
  toRoom.gain.value = 0;
  out.connect(toRoom);
  const keep = ctx.createGain();
  keep.gain.value = 0;
  tap.connect(keep);
  keep.connect(ctx.destination); // keeps the tap processing even when nothing plays out

  let src = null,
    playing = false,
    cfg = { type: 'pink', level: -30, freq: 1000, dest: 'device' },
    listeners = new Set();
  const emit = () => listeners.forEach((fn) => fn(playing, cfg));

  function route(dest) {
    cfg.dest = dest;
    const t = ctx.currentTime;
    toDevice.gain.setTargetAtTime(dest === 'device' ? 1 : 0, t, 0.01);
    if (dest === 'room') {
      const r = room();
      if (!toRoom.__connected) {
        toRoom.connect(r.deskIn);
        toRoom.__connected = true;
      }
    }
    toRoom.gain.setTargetAtTime(dest === 'room' ? 1 : 0, t, 0.01);
  }

  const gainFor = (dbfs) => Math.pow(10, (dbfs + 12) / 20); // dbfs = RMS level we want out

  const gen = {
    SIG,
    tap,
    get playing() {
      return playing;
    },
    get cfg() {
      return { ...cfg };
    },
    on(fn) {
      listeners.add(fn);
    },
    async start(opts = {}) {
      await window.FI.resume();
      Object.assign(cfg, opts);
      if (src) {
        try {
          src.stop();
        } catch {}
        src.disconnect();
      }
      if (cfg.type === 'sine') {
        src = ctx.createOscillator();
        src.frequency.value = cfg.freq;
        const g = ctx.createGain();
        g.gain.value = RMS * Math.SQRT2; // sine at the same RMS as the noises
        src.connect(g);
        g.connect(out);
        src.__g = g;
      } else {
        src = ctx.createBufferSource();
        src.buffer = makeBuffer(cfg.type);
        src.loop = true;
        src.connect(out);
      }
      route(cfg.dest);
      src.start();
      const t = ctx.currentTime;
      out.gain.cancelScheduledValues(t);
      out.gain.setValueAtTime(out.gain.value, t);
      out.gain.linearRampToValueAtTime(gainFor(cfg.level), t + (opts.fadeIn ?? 1)); // never slam the PA
      playing = true;
      emit();
    },
    setLevel(dbfs) {
      cfg.level = dbfs;
      if (playing) out.gain.setTargetAtTime(gainFor(dbfs), ctx.currentTime, 0.05);
      emit();
    },
    setFreq(f) {
      cfg.freq = f;
      if (src && src.frequency) src.frequency.setTargetAtTime(f, ctx.currentTime, 0.02);
    },
    setDest(dest) {
      route(dest);
      emit();
    },
    stop(fade = 0.25) {
      if (!playing) return;
      const t = ctx.currentTime;
      out.gain.cancelScheduledValues(t);
      out.gain.setValueAtTime(out.gain.value, t);
      out.gain.linearRampToValueAtTime(0, t + fade);
      const s = src;
      setTimeout(() => {
        try {
          s.stop();
        } catch {}
        s.disconnect();
      }, fade * 1000 + 50);
      src = null;
      playing = false;
      emit();
    },
    // Where the test signal plays (a real output device), or '' for the system default
    async setOutputDevice(id) {
      if (typeof ctx.setSinkId !== 'function') return false;
      try {
        await ctx.setSinkId(id || '');
        return true;
      } catch {
        return false;
      }
    },
  };
  window.FI.gen = gen;
})();
