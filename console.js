// Feedback Illuminator — sound console control over OSC (UDP)
// (shared design with FC Theatre)
// Supports Behringer/Midas X32, M32 (port 10023) and X Air XR12/XR16/XR18/MR18 (port 10024).
// No external dependencies.

const dgram = require('dgram');
const os = require('os');

const PORTS = { x32: 10023, xair: 10024 };

// ───────── OSC encode / decode ─────────
function padStr(s) {
  const b = Buffer.from(String(s) + '\0', 'utf8');
  const pad = (4 - (b.length % 4)) % 4;
  return Buffer.concat([b, Buffer.alloc(pad)]);
}

function oscMessage(address, args = []) {
  let types = ',';
  const parts = [];
  for (const a of args) {
    if (typeof a === 'string') {
      types += 's';
      parts.push(padStr(a));
    } else if (typeof a === 'object' && a && a.f != null) {
      types += 'f';
      const b = Buffer.alloc(4);
      b.writeFloatBE(a.f);
      parts.push(b);
    } else {
      types += 'i';
      const b = Buffer.alloc(4);
      b.writeInt32BE(a | 0);
      parts.push(b);
    }
  }
  return Buffer.concat([padStr(address), padStr(types), ...parts]);
}

function readStr(buf, off) {
  let end = off;
  while (end < buf.length && buf[end] !== 0) end++;
  const s = buf.toString('utf8', off, end);
  return [s, off + Math.ceil((end - off + 1) / 4) * 4];
}

function parseOsc(buf) {
  try {
    let [address, off] = readStr(buf, 0);
    if (!address.startsWith('/')) return null;
    if (off >= buf.length) return { address, args: [] };
    let types;
    [types, off] = readStr(buf, off);
    const args = [];
    for (const t of types.slice(1)) {
      if (t === 'i') {
        args.push(buf.readInt32BE(off));
        off += 4;
      } else if (t === 'f') {
        args.push(buf.readFloatBE(off));
        off += 4;
      } else if (t === 's') {
        let s;
        [s, off] = readStr(buf, off);
        args.push(s);
      } else if (t === 'b') {
        const len = buf.readInt32BE(off);
        off += 4 + Math.ceil(len / 4) * 4;
        args.push(null);
      }
    }
    return { address, args, types: types.slice(1) };
  } catch {
    return null;
  }
}

const ch2 = (n) => String(n).padStart(2, '0');

// ───────── Console connection ─────────
class ConsoleLink {
  constructor({ onEvent }) {
    this.onEvent = onEvent || (() => {});
    this.sock = null;
    this.type = 'x32';
    this.ip = '';
    this.port = PORTS.x32;
    this.connected = false;
    this.info = null;
    this.lastReply = 0;
    this.timer = null;
    this.discoverResults = null;
  }

  _ensureSocket() {
    if (this.sock) return this.sock;
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    s.on('message', (buf, rinfo) => this._onMessage(buf, rinfo));
    s.on('error', (err) => this.onEvent({ type: 'error', message: err.message }));
    s.bind(0, () => {
      try {
        s.setBroadcast(true);
      } catch {}
    });
    this.sock = s;
    return s;
  }

  _send(address, args, ip = this.ip, port = this.port) {
    if (!ip) return;
    const s = this._ensureSocket();
    const msg = oscMessage(address, args);
    s.send(msg, 0, msg.length, port, ip);
  }

  status() {
    return { board: this.type, ip: this.ip, connected: this.connected, info: this.info };
  }

  connect(type, ip) {
    this.disconnect(true);
    this.type = type === 'xair' ? 'xair' : 'x32';
    this.port = PORTS[this.type];
    this.ip = String(ip || '').trim();
    this.connected = false;
    this.info = null;
    this.lastReply = 0;
    this._ensureSocket();
    const tick = () => {
      // /xremote subscribes to change notifications for ~10s; /xinfo doubles as a heartbeat
      this._send('/xremote');
      this._send('/xinfo');
      const alive = Date.now() - this.lastReply < 7000;
      if (alive !== this.connected) {
        this.connected = alive;
        this.onEvent({ type: 'status', ...this.status() });
      }
    };
    tick();
    this.timer = setInterval(tick, 3000);
    // Quick first check so the UI updates fast
    setTimeout(() => {
      const alive = Date.now() - this.lastReply < 7000;
      if (alive !== this.connected) {
        this.connected = alive;
        this.onEvent({ type: 'status', ...this.status() });
      }
    }, 800);
    return this.status();
  }

  disconnect(silent) {
    clearInterval(this.timer);
    this.timer = null;
    const was = this.connected;
    this.connected = false;
    this.ip = '';
    if (!silent && was) this.onEvent({ type: 'status', ...this.status() });
  }

  // Ask the console for channel names + mute states
  queryChannels(channels) {
    for (const n of channels) {
      this._send(`/ch/${ch2(n)}/config/name`);
      this._send(`/ch/${ch2(n)}/mix/on`);
    }
  }

  // DCA names
  queryDcas(count) {
    for (let n = 1; n <= count; n++) this._send(`/dca/${n}/config/name`);
  }
  setDcaName(n, name) {
    this._send(`/dca/${n}/config/name`, [String(name || '').slice(0, 12)]);
  }

  // ── Parametric EQ on Main LR, a mix bus or a matrix (6 bands on all of them) ──
  // target: { kind: 'main' | 'bus' | 'mtx', n }
  // X32/M32: /main/st/eq, /bus/01/eq, /mtx/01/eq   X Air: /lr/eq, /bus/1/eq
  // Values are 0..1 floats: frequency log 20 Hz – 20 kHz · gain linear −15…+15 dB · Q log 10 → 0.3
  // Band types: 0 low cut, 1 low shelf, 2 PEQ, 3 VEQ, 4 high shelf, 5 high cut
  _eqBase(target) {
    const t = target || { kind: 'main' };
    const xair = this.type === 'xair';
    if (t.kind === 'bus') return xair ? `/bus/${t.n | 0}/eq` : `/bus/${ch2(t.n | 0)}/eq`;
    if (t.kind === 'mtx' && !xair) return `/mtx/${ch2(t.n | 0)}/eq`;
    return xair ? '/lr/eq' : '/main/st/eq';
  }
  setEqBand(target, band, { f, gain, q, type = 'peq' }) {
    if (!this.ip || band < 1 || band > 6) return false;
    const base = this._eqBase(target);
    const typeN = { lshv: 1, peq: 2, hshv: 4 }[type] ?? 2;
    const fN = Math.min(1, Math.max(0, Math.log(f / 20) / Math.log(1000)));
    const gN = Math.min(1, Math.max(0, (gain + 15) / 30));
    const qN = Math.min(1, Math.max(0, Math.log(10 / q) / Math.log(10 / 0.3)));
    this._send(`${base}/on`, [1]);
    this._send(`${base}/${band}/type`, [typeN]);
    this._send(`${base}/${band}/f`, [{ f: fN }]);
    this._send(`${base}/${band}/q`, [{ f: qN }]);
    this._send(`${base}/${band}/g`, [{ f: gN }]);
    return this.connected;
  }
  // Flatten a band (0 dB) so it no longer affects the sound
  clearEqBand(target, band) {
    if (!this.ip || band < 1 || band > 6) return false;
    this._send(`${this._eqBase(target)}/${band}/g`, [{ f: 0.5 }]);
    return this.connected;
  }
  // Ask the desk what the bands are set to now (so Auto-EQ can undo). Resolves to [{band,type,f,gain,q}]
  readEq(target, bands = [1, 2, 3, 4, 5, 6], waitMs = 600) {
    return new Promise((resolve) => {
      if (!this.ip) return resolve(null);
      const base = this._eqBase(target);
      const got = new Map();
      this._capture = { prefix: base + '/', got };
      for (const b of bands) for (const k of ['type', 'f', 'g', 'q']) this._send(`${base}/${b}/${k}`);
      setTimeout(() => {
        this._capture = null;
        const TYPES = { 1: 'lshv', 2: 'peq', 4: 'hshv' };
        const out = [];
        for (const b of bands) {
          const v = (k) => got.get(`${b}/${k}`)?.args[0];
          if (v('f') == null || v('g') == null) continue;
          const tN = v('type');
          out.push({
            band: b,
            type: TYPES[tN] || 'peq',
            typeN: tN == null ? 2 : tN,
            f: 20 * Math.pow(1000, v('f')),
            gain: v('g') * 30 - 15,
            q: v('q') == null ? 2 : 10 * Math.pow(0.3 / 10, v('q')),
          });
        }
        resolve(out.length ? out : null);
      }, waitMs);
    });
  }
  // Put a band back exactly as it was (including types Auto-EQ never uses, like a low cut)
  restoreEqBand(target, b) {
    if (!this.ip) return false;
    const base = this._eqBase(target);
    this._send(`${base}/${b.band}/type`, [b.typeN == null ? 2 : b.typeN]);
    this._send(`${base}/${b.band}/f`, [{ f: Math.min(1, Math.max(0, Math.log(b.f / 20) / Math.log(1000))) }]);
    this._send(`${base}/${b.band}/q`, [{ f: Math.min(1, Math.max(0, Math.log(10 / b.q) / Math.log(10 / 0.3))) }]);
    this._send(`${base}/${b.band}/g`, [{ f: Math.min(1, Math.max(0, (b.gain + 15) / 30)) }]);
    return this.connected;
  }
  // Bus / matrix names, for the target list
  queryBusNames() {
    const buses = this.type === 'xair' ? 6 : 16;
    for (let n = 1; n <= buses; n++) this._send(this.type === 'xair' ? `/bus/${n}/config/name` : `/bus/${ch2(n)}/config/name`);
    if (this.type !== 'xair') for (let n = 1; n <= 6; n++) this._send(`/mtx/${ch2(n)}/config/name`);
  }

  // states: [{ ch, on: bool, dca?: bitmask|null, fader?: 0..1|null }]
  apply(states) {
    if (!this.ip) return false;
    for (const st of states) {
      if (st.fader != null) this._send(`/ch/${ch2(st.ch)}/mix/fader`, [{ f: Math.min(1, Math.max(0, st.fader)) }]);
      if (st.on != null) this._send(`/ch/${ch2(st.ch)}/mix/on`, [st.on ? 1 : 0]);
      if (st.dca != null) this._send(`/ch/${ch2(st.ch)}/grp/dca`, [st.dca]);
      // scribble strip colour: 0 = off (blank), 1–7 colours, 8–15 inverted
      if (st.color != null) this._send(`/ch/${ch2(st.ch)}/config/color`, [st.color | 0]);
    }
    return this.connected;
  }

  queryColors(channels) {
    for (const n of channels) this._send(`/ch/${ch2(n)}/config/color`);
  }

  queryFaders(channels) {
    for (const n of channels) this._send(`/ch/${ch2(n)}/mix/fader`);
  }

  // ── Copy a channel strip (for mic swaps): ask the console for each setting on `from`,
  // then send the same values to `to`. Settings the desk doesn't have simply don't reply.
  channelPaths() {
    const p = ['config/name', 'config/color', 'config/icon', 'preamp/hpon', 'preamp/hpf', 'preamp/invert', 'grp/mute', 'mix/fader', 'mix/pan', 'mix/st', 'mix/mono', 'mix/mlevel'];
    for (const k of ['on', 'mode', 'thr', 'range', 'attack', 'hold', 'release', 'keysrc']) p.push(`gate/${k}`);
    for (const k of ['on', 'mode', 'det', 'env', 'thr', 'ratio', 'knee', 'mgain', 'attack', 'hold', 'release', 'pos', 'mix', 'auto']) p.push(`dyn/${k}`);
    p.push('eq/on');
    for (let b = 1; b <= 4; b++) for (const k of ['type', 'f', 'g', 'q']) p.push(`eq/${b}/${k}`);
    const buses = this.type === 'xair' ? 6 : 16; // monitor / aux sends
    for (let b = 1; b <= buses; b++) for (const k of ['on', 'level', 'pan', 'type']) p.push(`mix/${ch2(b)}/${k}`);
    return p;
  }

  copyChannel(from, to, waitMs = 600) {
    return new Promise((resolve) => {
      if (!this.ip) return resolve({ copied: 0 });
      const got = new Map();
      this._capture = { prefix: `/ch/${ch2(from)}/`, got };
      for (const rel of this.channelPaths()) this._send(`/ch/${ch2(from)}/${rel}`);
      setTimeout(() => {
        this._capture = null;
        for (const [rel, m] of got) {
          const args = m.args.map((v, i) => (m.types[i] === 'f' ? { f: v } : v));
          this._send(`/ch/${ch2(to)}/${rel}`, args);
        }
        resolve({ copied: got.size });
      }, waitMs);
    });
  }

  // Broadcast /xinfo on both ports and collect replies for ~1.2 s
  discover() {
    return new Promise((resolve) => {
      this._ensureSocket();
      this.discoverResults = new Map();
      const targets = new Set(['255.255.255.255']);
      for (const list of Object.values(os.networkInterfaces())) {
        for (const a of list || []) {
          if ((a.family === 'IPv4' || a.family === 4) && !a.internal && a.netmask) {
            const ip = a.address.split('.').map(Number);
            const mask = a.netmask.split('.').map(Number);
            targets.add(ip.map((o, i) => (o & mask[i]) | (~mask[i] & 255)).join('.'));
          }
        }
      }
      const send = () => {
        for (const t of targets) {
          for (const [type, port] of Object.entries(PORTS)) {
            try {
              this._send('/xinfo', [], t, port);
            } catch {}
          }
        }
      };
      setTimeout(send, 100);
      setTimeout(send, 500);
      setTimeout(() => {
        const res = [...this.discoverResults.values()];
        this.discoverResults = null;
        resolve(res);
      }, 1400);
    });
  }

  _onMessage(buf, rinfo) {
    const m = parseOsc(buf);
    if (!m) return;
    if (m.address === '/xinfo') {
      const [ip, name, model, version] = m.args;
      const type = rinfo.port === PORTS.xair ? 'xair' : 'x32';
      if (this.discoverResults) {
        this.discoverResults.set(rinfo.address + ':' + rinfo.port, { ip: rinfo.address, type, name, model, version });
      }
      if (rinfo.address === this.ip) {
        this.lastReply = Date.now();
        this.info = { name, model, version };
        if (!this.connected) {
          this.connected = true;
          this.onEvent({ type: 'status', ...this.status() });
        }
      }
      return;
    }
    if (rinfo.address !== this.ip) return;
    this.lastReply = Date.now();
    if (this._capture && m.address.startsWith(this._capture.prefix) && m.args.length) {
      this._capture.got.set(m.address.slice(this._capture.prefix.length), m);
    }
    let r;
    if ((r = m.address.match(/^\/ch\/(\d\d)\/config\/name$/))) {
      this.onEvent({ type: 'name', ch: Number(r[1]), name: m.args[0] || '' });
    } else if ((r = m.address.match(/^\/ch\/(\d\d)\/config\/color$/))) {
      this.onEvent({ type: 'color', ch: Number(r[1]), color: m.args[0] | 0 });
    } else if ((r = m.address.match(/^\/ch\/(\d\d)\/mix\/fader$/))) {
      this.onEvent({ type: 'fader', ch: Number(r[1]), value: m.args[0] });
    } else if ((r = m.address.match(/^\/ch\/(\d\d)\/mix\/on$/))) {
      this.onEvent({ type: 'on', ch: Number(r[1]), on: !!m.args[0] });
    } else if ((r = m.address.match(/^\/(bus|mtx)\/0?(\d+)\/config\/name$/))) {
      this.onEvent({ type: 'busName', kind: r[1], n: Number(r[2]), name: m.args[0] || '' });
    } else if ((r = m.address.match(/^\/dca\/(\d)\/config\/name$/))) {
      this.onEvent({ type: 'dcaName', dca: Number(r[1]), name: m.args[0] || '' });
    } else if ((r = m.address.match(/^\/ch\/(\d\d)\/grp\/dca$/))) {
      this.onEvent({ type: 'dca', ch: Number(r[1]), dca: m.args[0] | 0 });
    }
  }

  close() {
    this.disconnect(true);
    if (this.sock) {
      try {
        this.sock.close();
      } catch {}
      this.sock = null;
    }
  }
}

module.exports = { ConsoleLink, oscMessage, parseOsc, PORTS };
