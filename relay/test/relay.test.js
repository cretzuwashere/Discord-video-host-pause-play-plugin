// Real WebSockets against the real Worker in workerd, with the settings from wrangler.jsonc.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { after, afterEach, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_readConfig as readConfig } from 'wrangler';

const SECRET = randomBytes(32).toString('base64url');
const CODE = `v1.1001.2001.${'a'.repeat(43)}`;
const QUIET_MS = 150;
const BAD_LEVELS = [undefined, null, -1, 101, 30.5, '30', true];
const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const auth = (secret) => ({ Authorization: `Bearer ${secret}` });

let relay;
const sockets = new Set();

async function startRelay(secret) {
  const config = readConfig({ config: here('../wrangler.jsonc') });
  const [{ name, class_name: className }] = config.durable_objects.bindings;
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: 'relay',
    compatibilityDate: config.compatibility_date,
    durableObjects: { [name]: { className, useSQLite: config.exports[className].storage === 'sqlite' } },
    modules: true,
    scriptPath: here('../src/index.js'),
    bindings: secret === undefined ? {} : { RELAY_SECRET: secret },
    host: '127.0.0.1',
    port: 0,
  }));
  const url = await mf.ready;
  return { mf, url, ws: url.href.replace(/^http/, 'ws') };
}

before(async () => { relay = await startRelay(SECRET); });
after(() => relay?.mf.dispose());
afterEach(async () => {
  for (const socket of sockets) socket.ws.close();
  await Promise.all([...sockets].map((socket) => socket.closed));
  sockets.clear();
});

const evict = () => relay.mf.unsafeEvictDurableObject('relay', 'Relay', { name: 'relay' });

// A socket whose messages are read one by one, so an unexpected one cannot go unnoticed.
function connect(path, options, base = relay.ws) {
  const ws = new WebSocket(new URL(path, base), options);
  const queue = [];
  const waiting = [];
  const socket = {
    ws,
    queue,
    send: (message) => ws.send(typeof message === 'string' ? message : JSON.stringify(message)),
    async next(ms = 3000) {
      if (queue.length) return queue.shift();
      const { promise, resolve } = Promise.withResolvers();
      waiting.push(resolve);
      const message = await Promise.race([promise, sleep(ms, undefined, { ref: false })]);
      assert.ok(message, 'no message came');
      return message;
    },
    async silent() {
      await sleep(QUIET_MS);
      assert.deepEqual(queue, []);
      assert.equal(ws.readyState, WebSocket.OPEN);
    },
  };
  let greeted = false;
  ws.onmessage = ({ data }) => {
    if (data === 'pong' && !greeted) {
      greeted = true;
      return;
    }
    const message = data.startsWith('{') ? JSON.parse(data) : data;
    if (waiting.length) waiting.shift()(message);
    else queue.push(message);
  };
  socket.opened = new Promise((resolve, reject) => {
    ws.onopen = () => {
      // workerd ends the TCP connection of a closed socket late (10 s) if it never got a frame on it.
      // The close frame itself is not late, but Node reports the close only when the connection ends.
      ws.send('ping');
      resolve(socket);
    };
    ws.onerror = () => reject(new Error('refused'));
  });
  socket.opened.catch(() => {});
  socket.closed = new Promise((resolve) => { ws.onclose = ({ code }) => resolve(code); });
  sockets.add(socket);
  return socket.opened;
}

const connectBot = () => connect('/bot', { headers: auth(SECRET) });
const connectHost = (code = CODE) => connect('/host', { protocols: ['dvr1', code] });

async function pendingHost(bot, code = CODE) {
  const host = await connectHost(code);
  const { conn, ...open } = await bot.next();
  assert.deepEqual(open, { t: 'open', code });
  return { host, conn };
}

async function acceptedHost(bot, code) {
  const pair = await pendingHost(bot, code);
  bot.send({ t: 'accept', conn: pair.conn });
  assert.deepEqual(await pair.host.next(), { t: 'ready' });
  return pair;
}

async function closedWith(socket, code) {
  assert.equal(await Promise.race([socket.closed, sleep(3000, 'still open', { ref: false })]), code);
}

// The HTTP status, which WebSocket clients hide. 101 means the upgrade went through.
function status(path, headers = {}, { upgrade = true, method = 'GET', base = relay.url } = {}) {
  const ws = { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') };
  return new Promise((resolve, reject) => {
    const request = http.request(new URL(path, base), { method, headers: { ...(upgrade && ws), ...headers } });
    request.on('upgrade', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
    request.on('response', (response) => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject);
    request.end();
  });
}

const protocols = (value) => ({ 'Sec-WebSocket-Protocol': value });

test('health and unknown paths', async () => {
  const response = await fetch(new URL('/health', relay.url));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'ok');
  for (const path of ['/', '/bot/', '/hosts', '/health/x']) assert.equal(await status(path), 404, path);
});

test('refusals come before the upgrade and never reach the Durable Object', async () => {
  assert.equal(await status('/bot'), 401);
  assert.equal(await status('/bot', auth('x'.repeat(43))), 401);
  assert.equal(await status('/bot', auth(SECRET.slice(0, -1))), 401);
  assert.equal(await status('/bot', { Authorization: SECRET }), 401);

  for (const Origin of ['https://example.com', 'http://localhost:3000', 'HTTPS://example.com', 'null']) {
    assert.equal(await status('/host', { ...protocols(`dvr1, ${CODE}`), Origin }), 403, Origin);
    assert.equal(await status('/bot', { ...auth(SECRET), Origin }), 403, Origin);
  }

  const bad = [
    undefined, 'dvr1', CODE, `dvr2, ${CODE}`, 'dvr1, nope', `dvr1, ${CODE}, ${CODE}`, `dvr1, ${CODE}a`,
    `dvr1, ${CODE.slice(0, -1)}`, `dvr1, v2${CODE.slice(2)}`, `dvr1, v1.${'1'.repeat(21)}.2.${'a'.repeat(43)}`,
    `dvr1, v1.a.2.${'a'.repeat(43)}`,
  ];
  for (const value of bad) assert.equal(await status('/host', value ? protocols(value) : {}), 400, value);

  assert.equal(await status('/host', protocols(`dvr1, ${CODE}`), { upgrade: false }), 426);
  assert.equal(await status('/bot', auth(SECRET), { upgrade: false }), 426);

  // Eviction works only on an object that is running, and none has been started yet.
  await assert.rejects(evict());
});

test('without a proper secret nobody can be the bot', async () => {
  for (const secret of [undefined, '', 'short', 'x'.repeat(31)]) {
    const other = await startRelay(secret);
    try {
      assert.equal(await status('/bot', auth(secret ?? 'undefined'), { base: other.url }), 401);
      assert.equal(await status('/bot', { Authorization: 'Bearer ' }, { base: other.url }), 401);
    } finally {
      await other.mf.dispose();
    }
  }
  const other = await startRelay('x'.repeat(32));
  try {
    assert.equal(await status('/bot', auth('x'.repeat(32)), { base: other.url }), 101);
  } finally {
    await other.mf.dispose();
  }
});

test('extension origin is let in, dvr1 is the answer, and the bot gets the code', async () => {
  const bot = await connectBot();
  const host = await connect('/host', {
    protocols: ['dvr1', CODE],
    headers: { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' },
  });
  assert.equal(host.ws.protocol, 'dvr1');
  const open = await bot.next();
  assert.match(open.conn, /^[\da-f-]{36}$/);
  assert.deepEqual(open, { t: 'open', conn: open.conn, code: CODE });
});

test('command and result, start to end', async () => {
  const bot = await connectBot();
  const { host, conn } = await acceptedHost(bot);
  for (const [action, result] of [['pause', 'paused'], ['play', 'playing'], ['play', 'already-playing'],
    ['pause', 'already-paused'], ['pause', 'no-video'], ['play', 'blocked'], ['play', 'error']]) {
    const id = randomUUID();
    bot.send({ t: 'command', conn, id, action });
    assert.deepEqual(await host.next(), { t: 'command', id, action });
    host.send({ t: 'result', id, status: result, conn: randomUUID(), extra: 'x' });
    assert.deepEqual(await bot.next(), { t: 'result', conn, id, status: result });
  }
  host.ws.close();
  assert.deepEqual(await bot.next(), { t: 'closed', conn });
  await bot.silent();
});

test('volume carries its level both ways', async () => {
  const bot = await connectBot();
  const { host, conn } = await acceptedHost(bot);
  for (const value of [0, 30, 100]) {
    const id = randomUUID();
    bot.send({ t: 'command', conn, id, action: 'volume', value });
    assert.deepEqual(await host.next(), { t: 'command', id, action: 'volume', value });
    host.send({ t: 'result', id, status: 'volume', value });
    assert.deepEqual(await bot.next(), { t: 'result', conn, id, status: 'volume', value });
  }
});

test('before accept a host gets nothing and is ignored', async () => {
  const bot = await connectBot();
  const { host, conn } = await pendingHost(bot);
  bot.send({ t: 'command', conn, id: randomUUID(), action: 'pause' });
  host.send({ t: 'result', id: randomUUID(), status: 'paused' });
  host.send('not json');
  await host.silent();
  await bot.silent();
  bot.send({ t: 'accept', conn });
  assert.deepEqual(await host.next(), { t: 'ready' });
  bot.send({ t: 'accept', conn });
  await host.silent();
});

test('the bot closes a host with its own code', async () => {
  const bot = await connectBot();
  const pending = await pendingHost(bot);
  bot.send({ t: 'close', conn: pending.conn, code: 4401 });
  await closedWith(pending.host, 4401);
  assert.deepEqual(await bot.next(), { t: 'closed', conn: pending.conn });

  const accepted = await acceptedHost(bot);
  bot.send({ t: 'close', conn: accepted.conn, code: 4409 });
  await closedWith(accepted.host, 4409);
  assert.deepEqual(await bot.next(), { t: 'closed', conn: accepted.conn });
  await bot.silent();
});

test('two hosts are kept apart', async () => {
  const bot = await connectBot();
  const a = await acceptedHost(bot);
  const b = await acceptedHost(bot, `v1.1.2.${'b'.repeat(43)}`);
  const id = randomUUID();
  bot.send({ t: 'command', conn: a.conn, id, action: 'pause' });
  assert.deepEqual(await a.host.next(), { t: 'command', id, action: 'pause' });
  await b.host.silent();
  // b claims to be a; the relay goes by the socket.
  b.host.send({ t: 'result', conn: a.conn, id, status: 'paused' });
  assert.equal((await bot.next()).conn, b.conn);
  bot.send({ t: 'close', conn: a.conn, code: 4401 });
  await closedWith(a.host, 4401);
  assert.deepEqual(await bot.next(), { t: 'closed', conn: a.conn });
  await b.host.silent();
});

test('unknown conns are ignored', async () => {
  const bot = await connectBot();
  const { host } = await acceptedHost(bot);
  for (const conn of [randomUUID(), 'nope', '']) {
    bot.send({ t: 'accept', conn });
    bot.send({ t: 'close', conn, code: 4401 });
    bot.send({ t: 'command', conn, id: randomUUID(), action: 'pause' });
  }
  await host.silent();
  await bot.silent();
});

test('a bad or oversized host message closes only that host with 4400', async () => {
  const bot = await connectBot();
  const good = await acceptedHost(bot);
  const id = randomUUID();
  const result = { t: 'result', id, status: 'paused' };
  const padded = (bytes) => {
    const text = JSON.stringify({ ...result, pad: '' });
    return text.replace('"pad":""', `"pad":"${'x'.repeat(bytes - text.length)}"`);
  };
  const bad = [
    'not json', 'null', '[]', '"x"', {}, { t: 'result', id }, { ...result, id: 'x' }, { ...result, status: 'other' },
    { ...result, value: 30 }, { ...result, value: null }, { ...result, status: 'no-video', value: 30 },
    ...BAD_LEVELS.map((value) => ({ ...result, status: 'volume', value })),
    { t: 'open', conn: good.conn, code: CODE }, { t: 'accept', conn: good.conn }, { t: 'close', conn: good.conn, code: 4401 },
    { t: 'command', conn: good.conn, id, action: 'pause' }, padded(1025),
    // 1024 characters or fewer, but more bytes
    JSON.stringify({ ...result, pad: 'ș'.repeat(500) }),
    new Uint8Array([1, 2, 3]),
  ];
  for (const message of bad) {
    const { host, conn } = await acceptedHost(bot);
    if (message instanceof Uint8Array) host.ws.send(message);
    else host.send(message);
    await closedWith(host, 4400);
    assert.deepEqual(await bot.next(), { t: 'closed', conn });
  }
  assert.equal(Buffer.byteLength(padded(1024)), 1024);
  good.host.send(padded(1024));
  assert.deepEqual(await bot.next(), { ...result, conn: good.conn });
  await good.host.silent();

  const pending = await pendingHost(bot);
  pending.host.send('x'.repeat(1025));
  await closedWith(pending.host, 4400);
});

test('a bad bot message closes the bot with 4400 and its hosts with 4503', async () => {
  const id = randomUUID();
  const conn = randomUUID();
  const bad = [
    'not json', { t: 'open', conn, code: CODE }, { t: 'accept' }, { t: 'close', conn }, { t: 'close', conn, code: 1000 },
    { t: 'command', conn, id, action: 'stop' }, { t: 'command', conn, id: 'x', action: 'play' }, 'x'.repeat(1025),
    { t: 'command', conn, id, action: 'pause', value: 30 },
    ...BAD_LEVELS.map((value) => ({ t: 'command', conn, id, action: 'volume', value })),
  ];
  for (const message of bad) {
    const bot = await connectBot();
    const { host } = await acceptedHost(bot);
    bot.send(message);
    await closedWith(bot, 4400);
    await closedWith(host, 4503);
  }
});

test('without a bot a host is closed with 4503', async () => {
  await closedWith(await connectHost(), 4503);
});

test('a bot that leaves takes its hosts with it', async () => {
  const bot = await connectBot();
  const accepted = await acceptedHost(bot);
  const pending = await pendingHost(bot);
  bot.ws.close();
  await closedWith(accepted.host, 4503);
  await closedWith(pending.host, 4503);
  await closedWith(await connectHost(), 4503);
});

test('a bot whose connection breaks takes its hosts with it', async () => {
  const headers = {
    ...auth(SECRET), Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
  };
  const raw = await new Promise((resolve, reject) => {
    http.get(new URL('/bot', relay.url), { headers }).on('upgrade', (_, socket) => resolve(socket)).on('error', reject);
  });
  raw.on('error', () => {});
  const host = await connectHost();
  raw.resetAndDestroy();
  await closedWith(host, 4503);
});

test('a new bot replaces the old one and starts with no hosts', async () => {
  const old = await connectBot();
  const accepted = await acceptedHost(old);
  const pending = await pendingHost(old);
  const bot = await connectBot();
  await closedWith(old, 4409);
  await closedWith(accepted.host, 4503);
  await closedWith(pending.host, 4503);
  await bot.silent();
  // The end of the old bot must not touch the hosts of the new one.
  const { host } = await acceptedHost(bot);
  await host.silent();
});

test('ping gets pong, also before accept', async () => {
  const bot = await connectBot();
  const { host } = await pendingHost(bot);
  for (const socket of [bot, host]) {
    socket.send('ping');
    assert.equal(await socket.next(), 'pong');
  }
});

test('at most 50 hosts, pending ones included', async () => {
  const bot = await connectBot();
  const pairs = [];
  for (let i = 0; i < 25; i += 1) pairs.push(await acceptedHost(bot), await pendingHost(bot));
  await closedWith(await connectHost(), 4429);
  await bot.silent();
  pairs[0].host.ws.close();
  assert.deepEqual(await bot.next(), { t: 'closed', conn: pairs[0].conn });
  await acceptedHost(bot);
  await closedWith(await connectHost(), 4429);
});

test('everything goes on after the object has left memory', async () => {
  const bot = await connectBot();
  const accepted = await acceptedHost(bot);
  const pending = await pendingHost(bot);

  await evict();
  bot.send('ping');
  accepted.host.send('ping');
  assert.equal(await bot.next(), 'pong');
  assert.equal(await accepted.host.next(), 'pong');
  await assert.rejects(evict(), 'ping woke the object');

  const id = randomUUID();
  bot.send({ t: 'command', conn: accepted.conn, id, action: 'pause' });
  assert.deepEqual(await accepted.host.next(), { t: 'command', id, action: 'pause' });
  await evict();
  accepted.host.send({ t: 'result', id, status: 'paused' });
  assert.deepEqual(await bot.next(), { t: 'result', conn: accepted.conn, id, status: 'paused' });
  await evict();
  pending.host.send({ t: 'result', id, status: 'paused' });
  await bot.silent();
  await evict();
  bot.send({ t: 'accept', conn: pending.conn });
  assert.deepEqual(await pending.host.next(), { t: 'ready' });
  await evict();
  pending.host.ws.close();
  assert.deepEqual(await bot.next(), { t: 'closed', conn: pending.conn });
  await evict();
  bot.ws.close();
  await closedWith(accepted.host, 4503);

  const old = await connectBot();
  const { host } = await acceptedHost(old);
  await evict();
  await connectBot();
  await closedWith(old, 4409);
  await closedWith(host, 4503);
});

test('a host that is not accepted in 10 s is closed with 4503', async () => {
  const bot = await connectBot();
  const accepted = await acceptedHost(bot);
  const waitFor = async ({ host }, start) => [await host.closed, (performance.now() - start) / 1000];
  const first = waitFor(await pendingHost(bot), performance.now());
  await sleep(2000);
  const second = waitFor(await pendingHost(bot), performance.now());
  await evict();
  for (const [code, seconds] of await Promise.all([first, second])) {
    assert.equal(code, 4503);
    assert.ok(seconds > 9.5 && seconds < 11.5, `closed after ${seconds} s`);
  }
  assert.equal((await bot.next()).t, 'closed');
  assert.equal((await bot.next()).t, 'closed');
  await accepted.host.silent();
  await bot.silent();
});
