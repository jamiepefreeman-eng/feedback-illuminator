// Feedback Illuminator — Practice room
// A simulated system with a real feedback loop AND a room that colours the sound,
// so both the feedback engine and Auto-EQ can be tried without touching a desk.
//
//   generator ─► deskIn ─► Main LR EQ (6 bands) ─► amp ─► speakers ─┬─► room colour ─► measurement mic
//                  ▲              │                                 │
//                  │              └─► "Main LR feed" (what the USB card would send)
//                  └──── mics ◄── loop gain ◄── room resonances ◄───┘
(function () {
  'use strict';
  const { ctx } = window.FI;
  let room = null;

  function noiseBuffer(seconds, level) {
    const len = ctx.sampleRate * seconds;
    const b = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = b.getChannelData(0);
    let b0 = 0,
      b1 = 0;
    for (let i = 0; i < len; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.99 * b0 + w * 0.05;
      b1 = 0.5 * b1 + w * 0.15;
      d[i] = (b0 + b1) * level;
    }
    return b;
  }
  const bq = (type, f, g, q) => {
    const b = ctx.createBiquadFilter();
    b.type = type;
    b.frequency.value = f;
    b.gain.value = g;
    b.Q.value = q;
    return b;
  };
  const TYPE = { peq: 'peaking', lshv: 'lowshelf', hshv: 'highshelf' };

  function build() {
    const deskIn = ctx.createGain();
    // room tone the mics pick up
    const tone = ctx.createBufferSource();
    tone.buffer = noiseBuffer(2, 0.02);
    tone.loop = true;
    tone.connect(deskIn);
    tone.start();
    // the console's Main LR EQ
    const eq = Array.from({ length: 6 }, () => bq('peaking', 1000, 0, 2));
    const state = Array.from({ length: 6 }, (_, i) => ({ band: i + 1, type: 'peq', f: 1000, gain: 0, q: 2 }));
    // power amp: clips gently, so a runaway howl stays bounded
    const amp = ctx.createWaveShaper();
    const curve = new Float32Array(1024);
    for (let i = 0; i < 1024; i++) curve[i] = 0.5 * Math.tanh(((i / 1023) * 2 - 1) * 2);
    amp.curve = curve;
    const chain = [deskIn, ...eq, amp];
    for (let i = 0; i < chain.length - 1; i++) chain[i].connect(chain[i + 1]);
    const mainFeed = eq[5]; // post-EQ, pre-amp: what the USB card would carry
    // feedback loop: speakers → room resonances → mics → back into the desk
    const delay = ctx.createDelay(0.2);
    delay.delayTime.value = 0.011;
    const hp = bq('highpass', 150, 0, 0.7),
      lp = bq('lowpass', 8000, 0, 0.7);
    const reson = [
      [630, 8, 9],
      [1840, 10, 12],
      [2512, 11, 14],
      [3980, 7, 10],
    ].map(([f, g, q]) => bq('peaking', f, g, q));
    const loop = ctx.createGain();
    const lchain = [amp, delay, hp, ...reson, lp, loop, deskIn];
    for (let i = 0; i < lchain.length - 1; i++) lchain[i].connect(lchain[i + 1]);
    // the room's tonal colour as heard by a measurement mic in the seats
    const colour = [bq('lowshelf', 160, 5, 0.7), bq('peaking', 315, 4, 1.4), bq('peaking', 2500, -4, 1.2), bq('highshelf', 7000, -5, 0.7)];
    const micOut = ctx.createGain();
    micOut.gain.value = 0.5;
    const cchain = [amp, ...colour, micOut];
    for (let i = 0; i < cchain.length - 1; i++) cchain[i].connect(cchain[i + 1]);
    const seatNoise = ctx.createBufferSource();
    seatNoise.buffer = noiseBuffer(2, 0.004);
    seatNoise.loop = true;
    seatNoise.connect(micOut);
    seatNoise.start();
    // let the operator hear the room, quietly
    const listen = ctx.createGain();
    listen.gain.value = 0;
    amp.connect(listen);
    listen.connect(ctx.destination);

    room = {
      deskIn,
      mainFeed,
      micOut,
      state,
      setGain(pct) {
        loop.gain.setTargetAtTime(0.05 + (pct / 100) * 0.45, ctx.currentTime, 0.05);
      },
      setBand(band, p) {
        const b = eq[band - 1];
        if (!b) return;
        const t = TYPE[p.type || 'peq'] || 'peaking';
        if (b.type !== t) b.type = t;
        b.frequency.setValueAtTime(p.f, ctx.currentTime);
        b.Q.setValueAtTime(p.q || 0.707, ctx.currentTime);
        b.gain.setTargetAtTime(p.gain, ctx.currentTime, 0.01);
        Object.assign(state[band - 1], { type: p.type || 'peq', f: p.f, gain: p.gain, q: p.q || 0.707 });
      },
      clearBand(band) {
        const b = eq[band - 1];
        if (b) b.gain.setTargetAtTime(0, ctx.currentTime, 0.01);
        if (state[band - 1]) state[band - 1].gain = 0;
      },
      listen(on) {
        listen.gain.setTargetAtTime(on ? 0.08 : 0, ctx.currentTime, 0.05);
      },
    };
    room.setGain(35);
    return room;
  }

  window.FI.room = () => room || build();
})();
