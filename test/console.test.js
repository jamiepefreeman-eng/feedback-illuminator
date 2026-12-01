// Tests the console link against a pretend X32 on this computer (UDP, OSC).
// Run: node test/console.test.js
const dgram = require('dgram');
const { ConsoleLink, oscMessage, parseOsc } = require('../console.js');

let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!cond) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // A pretend console: remembers what it's sent and answers queries with the stored value
  const store = new Map();
  const srv = dgram.createSocket('udp4');
  srv.on('message', (buf, r) => {
    const m = parseOsc(buf);
    if (!m) return;
    const reply = (addr, args) => {
      const b = oscMessage(addr, args);
      srv.send(b, 0, b.length, r.port, r.address);
    };
    if (m.address === '/xinfo') return reply('/xinfo', ['127.0.0.1', 'Test Desk', 'X32', '4.06']);
    if (m.args.length) store.set(m.address, { v: m.args[0], t: m.types[0] });
    else if (store.has(m.address)) {
      const s = store.get(m.address);
      reply(m.address, [s.t === 'f' ? { f: s.v } : s.v]);
    }
  });
  await new Promise((r) => srv.bind(0, '127.0.0.1', r));
  const port = srv.address().port;

  const desk = new ConsoleLink({});
  desk.connect('x32', '127.0.0.1');
  desk.port = port; // point at the pretend desk
  await sleep(400);
  desk._send('/xinfo');
  await sleep(200);
  ok(desk.status().connected && desk.info.model === 'X32', 'connects and reads the console model');

  const bus = { kind: 'bus', n: 3 };
  desk.setEqBand(bus, 2, { type: 'lshv', f: 160, gain: -4.5, q: 0.707 });
  desk.setEqBand({ kind: 'main' }, 5, { type: 'peq', f: 2512, gain: -6, q: 9 });
  await sleep(150);
  ok(store.has('/bus/03/eq/2/f') && store.get('/bus/03/eq/2/type').v === 1, 'writes a low shelf to Bus 3 band 2');
  ok(store.has('/main/st/eq/5/g'), 'writes a notch to Main LR band 5');

  const read = await desk.readEq(bus, [2]);
  const b = read && read[0];
  ok(b && b.type === 'lshv' && Math.abs(b.f - 160) < 1 && Math.abs(b.gain + 4.5) < 0.05 && Math.abs(b.q - 0.707) < 0.01, `reads it back (${b ? `${b.type} ${b.f.toFixed(1)} Hz ${b.gain.toFixed(2)} dB Q ${b.q.toFixed(3)}` : 'nothing'})`);

  desk.clearEqBand(bus, 2);
  await sleep(100);
  ok(store.get('/bus/03/eq/2/g').v === 0.5, 'flattening sets the gain to 0 dB');
  desk.restoreEqBand(bus, b);
  await sleep(100);
  const again = await desk.readEq(bus, [2]);
  ok(again && Math.abs(again[0].gain + 4.5) < 0.05 && again[0].type === 'lshv', 'Undo puts the band back exactly');

  desk.type = 'xair';
  ok(desk._eqBase({ kind: 'main' }) === '/lr/eq' && desk._eqBase({ kind: 'bus', n: 4 }) === '/bus/4/eq', 'uses X Air addresses for X Air desks');

  desk.close();
  srv.close();
  console.log(failures ? `\n${failures} FAILED` : '\nAll console tests passed');
  process.exit(failures ? 1 : 0);
})();
