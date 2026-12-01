// Feedback Illuminator — shared helpers, audio context, console state
// Freeman Creative · 2026
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const fc = window.fc || { isDesktop: false };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtHz = (f) => (f >= 1000 ? `${(f / 1000).toFixed(f >= 10000 ? 0 : 1)}k` : `${Math.round(f)}`) + 'Hz';
  const fmtDb = (g) => `${g > 0 ? '+' : ''}${(Math.round(g * 10) / 10).toFixed(1)} dB`;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const now = () => performance.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let toastTimer;
  function toast(msg, err = false, ms = 3200) {
    const t = $('toast');
    t.textContent = msg;
    t.className = 'toast' + (err ? ' err' : '');
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), ms);
  }

  function load(key, def) {
    try {
      return { ...def, ...JSON.parse(localStorage.getItem(key) || '{}') };
    } catch {
      return { ...def };
    }
  }
  const save = (key, v) => localStorage.setItem(key, JSON.stringify(v));

  // One audio context for everything. Its output device is where the test signal plays.
  const ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
  const resume = () => (ctx.state === 'suspended' ? ctx.resume() : Promise.resolve());
  document.addEventListener('mousedown', () => resume(), { once: false, passive: true });

  async function inputs() {
    try {
      return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default');
    } catch {
      return [];
    }
  }
  async function outputs() {
    try {
      return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default');
    } catch {
      return [];
    }
  }

  // Open an input with every voice-processing feature off (we want the raw feed)
  async function openInput(deviceId) {
    return navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 2 },
      },
    });
  }

  // Pick L+R, left or right out of a source, as a mono node
  function pickChannel(src, which, keep) {
    const pick = ctx.createGain();
    pick.channelCount = 1;
    pick.channelCountMode = 'explicit';
    pick.channelInterpretation = 'speakers';
    if (which === 'sum' || which == null) src.connect(pick);
    else {
      const sp = ctx.createChannelSplitter(2);
      src.connect(sp);
      sp.connect(pick, Number(which));
      keep && keep.push(sp);
    }
    keep && keep.push(pick);
    return pick;
  }

  // ───────── Console state ─────────
  const D = { status: { connected: false }, names: {} };
  const deskOn = () => fc.isDesktop && D.status && D.status.connected;
  const MAIN = { kind: 'main' };
  const targetName = (t) => {
    if (!t || t.kind === 'main') return 'Main LR';
    const nm = D.names[`${t.kind}${t.n}`];
    return `${t.kind === 'bus' ? 'Bus' : 'Matrix'} ${t.n}${nm ? ` (${nm})` : ''}`;
  };
  const sameTarget = (a, b) => (a?.kind || 'main') === (b?.kind || 'main') && (a?.kind === 'main' || !a || a.n === b?.n);

  window.FI = { $, fc, esc, fmtHz, fmtDb, clamp, now, sleep, toast, load, save, ctx, resume, inputs, outputs, openInput, pickChannel, D, deskOn, MAIN, targetName, sameTarget, SIM: '__sim__' };
})();
