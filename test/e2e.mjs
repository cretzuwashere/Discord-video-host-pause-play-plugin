// End-to-end test: loads the real extension in Chromium against a fake bot, a fake relay
// (relay/PROTOCOL.md) and local pages.
// Needs Node, ffmpeg, @playwright/test and ws. Run it from a folder that can resolve the last two.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const load = createRequire(join(process.cwd(), 'noop.js'));
const { chromium } = load('@playwright/test');
const { WebSocketServer } = load('ws');
const EXTENSION = fileURLToPath(new URL('../extension', import.meta.url));
const CODE = 'v1.111.222.test-signature';
const RELAY_CODE = `v1.111.222.${'relay-signature_'.repeat(3).slice(0, 43)}`;
const work = mkdtempSync(join(tmpdir(), 'dvr-test-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (server, port) => new Promise((resolve, reject) => {
  server.once('error', reject).listen(port, '127.0.0.1', () => resolve(server.address().port));
});

async function until(check, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await sleep(50);
  }
}

// ---- Fake bot, same protocol as the real one ----

class Bot {
  polls = 0;
  open = new Set();
  maxOpen = 0;
  conflicts = 0;
  waiting = new Map();
  problems = [];
  port = 0;

  async start() {
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.port = await listen(this.server, this.port);
    return this;
  }

  stop() {
    this.server.close();
    this.server.closeAllConnections();
    this.open.clear();
  }

  handle(req, res) {
    if (req.headers.authorization !== `Bearer ${CODE}`) {
      if (req.url === '/video-remote/poll') this.polls++;
      return res.writeHead(401).end();
    }
    if (req.method === 'GET' && req.url === '/video-remote/poll') {
      this.polls++;
      if (this.conflicts > 0) {
        this.conflicts--;
        return res.writeHead(409).end();
      }
      this.open.add(res);
      this.maxOpen = Math.max(this.maxOpen, this.open.size);
      const hold = setTimeout(() => this.reply(res, null), 20_000);
      res.on('close', () => { clearTimeout(hold); this.open.delete(res); });
      return;
    }
    if (req.method === 'POST' && req.url === '/video-remote/result') {
      let text = '';
      req.on('data', (chunk) => { text += chunk; }).on('end', () => {
        const body = JSON.parse(text);
        // Privacy: nothing but the id and the status may ever leave the browser.
        const { id, status, value, ...rest } = body;
        if (Object.keys(rest).length || (status === 'volume') !== ('value' in body)) this.problems.push(text);
        this.waiting.get(id)?.(status === 'volume' ? `volume ${value}` : status);
        res.writeHead(204).end();
      });
      return;
    }
    this.problems.push(`${req.method} ${req.url}`);
    res.writeHead(404).end();
  }

  reply(res, command) {
    this.open.delete(res);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ command }));
  }

  async command(action, { wait = 8000, value } = {}) {
    const res = await until(() => [...this.open][0], wait, 'no open poll');
    const id = `c${Math.random()}`;
    const started = Date.now();
    const status = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${action}: no result in 5 s`)), 5000);
      this.waiting.set(id, (value) => { clearTimeout(timer); resolve(value); });
      this.reply(res, { id, action, value });
    });
    const took = Date.now() - started;
    assert.ok(took < 4000, `${action} took ${took} ms`);
    return status;
  }
}

// ---- Fake relay, with the bot behind it ----

class Relay {
  port = 0;
  open = new Set();
  maxOpen = 0;
  connectedAt = [];
  pings = 0;
  mute = false; // true: no pong
  hold = false; // true: the bot does not accept yet
  refuse = []; // close codes for the next connections
  results = [];
  problems = [];

  async start() {
    const sockets = new WebSocketServer({ noServer: true, handleProtocols: () => 'dvr1' });
    this.server = http.createServer().on('upgrade', (req, socket, head) => {
      const [version, code, ...rest] = (req.headers['sec-websocket-protocol'] ?? '').split(/, */);
      if (req.url !== '/host' || version !== 'dvr1' || rest.length
        || !req.headers.origin?.startsWith('chrome-extension://')) {
        this.problems.push(`${req.url} ${version} ${rest.length} ${req.headers.origin}`);
      }
      sockets.handleUpgrade(req, socket, head, (ws) => this.connect(ws, code));
    });
    this.port = await listen(this.server, this.port);
    return this;
  }

  stop() {
    this.server.close();
    for (const ws of this.open) ws.terminate();
    this.server.closeAllConnections();
  }

  get string() { return `ws://127.0.0.1:${this.port}#${RELAY_CODE}`; }

  connect(ws, code) {
    this.connectedAt.push(Date.now());
    this.open.add(ws);
    this.maxOpen = Math.max(this.maxOpen, this.open.size);
    ws.on('close', () => this.open.delete(ws));
    ws.on('message', (data) => {
      const text = String(data);
      if (text === 'ping') {
        this.pings++;
        if (!this.mute) ws.send('pong');
        return;
      }
      const { t, id, status, value, ...rest } = JSON.parse(text);
      // Privacy: nothing but the id and the status may ever leave the browser.
      if (t !== 'result' || Object.keys(rest).length || (status === 'volume') !== (value !== undefined)) {
        this.problems.push(text);
      }
      this.results.push({ ws, id, status: status === 'volume' ? `volume ${value}` : status });
    });
    if (this.refuse.length) ws.close(this.refuse.shift());
    else if (code !== RELAY_CODE) ws.close(4401);
    else if (!this.hold) this.accept(ws);
  }

  accept(ws) {
    ws.ready = true;
    ws.send('{"t":"ready"}');
  }

  close(code) {
    for (const ws of this.open) ws.close(code);
  }

  socket(wait = 8000) {
    return until(() => [...this.open].find((ws) => ws.ready && ws.readyState === 1), wait, 'no ready socket');
  }

  // Waits for the next connection and returns how long after `since` it came.
  async gap(since, wait) {
    const at = await until(() => this.connectedAt.find((time) => time > since), wait, 'no new connection');
    return at - since;
  }

  async command(action, { id = `c${Math.random()}`, wait, value } = {}) {
    const ws = await this.socket(wait);
    const started = Date.now();
    ws.send(JSON.stringify({ t: 'command', id, action, value }));
    const result = await until(() => this.results.find((r) => r.id === id), 5000, `${action}: no result`);
    assert.ok(Date.now() - started < 4000, `${action} took too long`);
    assert.equal(result.ws, ws);
    return result.status;
  }
}

// ---- Local pages ----

const videoFile = join(work, 'video.webm');
execFileSync('ffmpeg', [
  '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10', '-f', 'lavfi',
  '-i', 'sine=frequency=440', '-t', '30', '-c:v', 'libvpx', '-b:v', '150k', '-c:a', 'libopus', videoFile,
]);
const video = readFileSync(videoFile);

const VIDEO = '<video src="/video.webm" width="480" height="270" loop></video>';
const events = [];
let site;
const pages = {
  '/plain': () => VIDEO,
  '/iframe': () => `<iframe src="http://localhost:${site}/plain" width="600" height="400"></iframe>`,
  '/shadow': () => `<div id="host"></div><script>
    const outer = host.attachShadow({ mode: 'open' });
    outer.innerHTML = '<section></section>';
    outer.firstChild.attachShadow({ mode: 'open' }).innerHTML = '${VIDEO}';
  </script>`,
  '/two': () => `<video id="small" src="/video.webm" width="200" height="112" loop></video>
    <video id="big" src="/video.webm" width="640" height="360" loop></video>`,
  // A tracking-pixel sized video that plays, and a player that never got a source.
  '/none': () => `<video src="/video.webm" muted autoplay loop style="width:2px;height:2px"></video>
    <video width="480" height="270"></video>`,
  // The video is fine, but an iframe from another process is stuck.
  '/hung': () => `${VIDEO}<iframe src="http://localhost:${site}/busy"></iframe>`,
  '/busy': () => '<script>onmessage = () => { const end = Date.now() + 7000; while (Date.now() < end); }</script>',
  // Reports by itself, because the idle test runs without a debugger attached.
  '/idle': () => `<video src="/video.webm" width="480" height="270" muted autoplay loop
    onpause="report('paused')" onplaying="report('playing')"></video>
    <script>const report = (what) => fetch('/event?' + location.search.slice(1) + '-' + what)</script>`,
};
const siteServer = http.createServer((req, res) => {
  if (req.url === '/video.webm') {
    return res.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': video.length }).end(video);
  }
  if (req.url.startsWith('/event?')) {
    events.push(req.url.slice(7));
    return res.writeHead(204).end();
  }
  const page = pages[req.url.split('?')[0]];
  res.writeHead(page ? 200 : 404, { 'Content-Type': 'text/html' });
  res.end(page ? `<!doctype html><title>${req.url}</title>${page()}` : '');
});
site = await new Promise((resolve) => siteServer.listen(0, () => resolve(siteServer.address().port)));
const BASE = `http://127.0.0.1:${site}`;

// ---- Idle worker: a second browser with no debugger, which would keep the worker alive ----

// Starts a browser whose extension already has the given code (and bot address) saved.
function spawnIdle(name, code, server = 'http://127.0.0.1:8092') {
  const extension = join(work, `${name}-extension`);
  cpSync(EXTENSION, extension, { recursive: true });
  const file = join(extension, 'settings.js');
  const patched = readFileSync(file, 'utf8')
    .replace("code: ''", `code: '${code}'`)
    .replace('http://127.0.0.1:8092', server);
  assert.ok(patched.includes(code) && patched.includes(server));
  writeFileSync(file, patched);
  return spawn(chromium.executablePath(), [
    '--headless=new', '--no-sandbox', '--no-first-run', `--user-data-dir=${join(work, `${name}-profile`)}`,
    `--disable-extensions-except=${extension}`, `--load-extension=${extension}`, `${BASE}/idle?${name}`,
  ], { stdio: 'ignore' });
}

async function idleTest(name, peer, browser, checkTraffic) {
  const seen = () => events.filter((event) => event.startsWith(name)).at(-1);
  try {
    await until(() => peer.open.size && seen() === `${name}-playing`, 15_000, `${name} browser start`);
    await sleep(46_000);
    checkTraffic();
    assert.equal(await peer.command('pause', { wait: 1000 }), 'paused');
    await until(() => seen() === `${name}-paused`, 2000, 'idle page really paused');
    assert.equal(await peer.command('play', { wait: 1000 }), 'playing');
    assert.equal(peer.maxOpen, 1);
    assert.deepEqual(peer.problems, []);
  } finally {
    browser.kill('SIGKILL');
    peer.stop();
  }
}

async function directIdle() {
  const bot = await new Bot().start();
  const browser = spawnIdle('direct', CODE, `http://127.0.0.1:${bot.port}`);
  await idleTest('direct', bot, browser, () => {
    assert.ok(bot.polls >= 3 && bot.polls <= 5, `expected about 3 polls in 46 s, got ${bot.polls}`);
  });
}

async function relayIdle() {
  const relay = await new Relay().start();
  await idleTest('relay', relay, spawnIdle('relay', relay.string), () => {
    assert.equal(relay.connectedAt.length, 1);
    assert.equal(relay.pings, 3); // at 0, 20 and 40 s
  });
}

// ---- A browser with the extension, and what the scenarios do with it ----

async function launch(name) {
  const context = await chromium.launchPersistentContext(join(work, name), {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`],
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const extensionId = new URL(worker.url()).host;

  const open = async (path) => {
    const page = await context.newPage();
    await page.goto(BASE + path);
    return page;
  };
  const start = (target, selector = 'video', muted = false) =>
    target.locator(selector).evaluate((el, m) => { el.muted = m; return el.play(); }, muted);
  const paused = (target, selector = 'video') => target.locator(selector).evaluate((el) => el.paused);
  const popup = async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 280, height: 420 });
    await page.goto(`chrome-extension://${extensionId}/popup.html`);
    // Typing before the saved settings are shown would be overwritten by them.
    await until(() => page.inputValue('#server'), 3000, 'popup loaded');
    return page;
  };
  const killWorker = async (page) => {
    const cdp = await context.newCDPSession(page);
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
  };
  return { context, worker, open, start, paused, popup, killWorker };
}

// A click in a popup that is not the visible tab here.
const press = (pop, selector) => pop.locator(selector).evaluate((el) => el.click());
const status = (page, text, timeout) =>
  page.locator('#status').filter({ hasText: text }).waitFor({ timeout });
const save = async (page, code) => {
  await page.fill('#code', code);
  await page.click('button[type=submit]');
};
const shot = async (page, name) => {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
};
const test = async (name, body) => {
  const started = Date.now();
  await body();
  console.log(`ok   ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
};

async function ignoresUnknown(peer, page, start) {
  const video = page.locator('video');
  const state = () => video.evaluate((el) => [el.paused, el.volume, el.muted]);
  await start(page);
  await video.evaluate((el) => { el.volume = 0.8; });
  assert.equal(await peer.command('seek', { value: 30 }), 'error');
  for (const value of [undefined, null, '30', 30.5, -1, 101]) {
    assert.equal(await peer.command('volume', { value }), 'error');
  }
  assert.deepEqual(await state(), [false, 0.8, false]);
  await video.evaluate((el) => el.pause());
  assert.equal(await peer.command('seek', { value: 30 }), 'error');
  assert.deepEqual(await state(), [true, 0.8, false]);
}

async function setsVolume(peer, open, start) {
  const state = (page, selector = 'video') =>
    page.locator(selector).evaluate((el) => [el.paused, el.volume, el.muted]);
  const page = await open('/plain');
  await start(page);
  assert.equal(await peer.command('volume', { value: 30 }), 'volume 30');
  assert.deepEqual(await state(page), [false, 0.3, false]);
  assert.equal(await peer.command('volume', { value: 0 }), 'volume 0');
  assert.deepEqual(await state(page), [false, 0, false]);
  await page.locator('video').evaluate((el) => { el.muted = true; });
  assert.equal(await peer.command('volume', { value: 0 }), 'volume 0');
  assert.deepEqual(await state(page), [false, 0, true]);
  assert.equal(await peer.command('volume', { value: 100 }), 'volume 100'); // also unmutes
  assert.deepEqual(await state(page), [false, 1, false]);
  assert.equal(await peer.command('pause'), 'paused');
  assert.equal(await peer.command('volume', { value: 55 }), 'volume 55'); // does not start it
  assert.deepEqual(await state(page), [true, 0.55, false]);
  await page.close();

  const two = await open('/two');
  await start(two, '#small');
  await start(two, '#big', true); // a silent preview
  assert.equal(await peer.command('volume', { value: 20 }), 'volume 20');
  assert.deepEqual([await state(two, '#small'), await state(two, '#big')], [[false, 0.2, false], [false, 1, true]]);
  assert.equal(await peer.command('pause'), 'paused');
  assert.equal(await peer.command('volume', { value: 40 }), 'volume 40'); // still ours, not the preview
  assert.deepEqual([await state(two, '#small'), await state(two, '#big')], [[true, 0.4, false], [false, 1, true]]);
  await two.close();
}

// Playwright's evaluate counts as a click, so nothing here may touch the page before the command.
async function keepsPlayingWhenSoundIsRefused(peer, open, name) {
  const page = await open(`/idle?${name}`);
  await until(() => events.includes(`${name}-playing`), 5000, 'autoplay');
  assert.equal(await peer.command('volume', { value: 60 }), 'blocked');
  assert.deepEqual(await page.locator('video').evaluate((el) => [el.paused, el.volume, el.muted]), [false, 1, true]);
  await page.close();
}

// ---- Direct link ----

async function directTests() {
  const bot = await new Bot().start();
  const { context, worker, open, start, paused, popup, killWorker } = await launch('direct');
  try {
    await test('popup: rejects a non-http address, then connects', async () => {
      const page = await popup();
      await status(page, 'Pune codul din Discord', 3000);
      await page.fill('#code', CODE);
      await page.click('summary');
      await page.fill('#server', 'file:///etc');
      await page.click('button[type=submit]');
      await page.locator('#saved').filter({ hasText: 'http://' }).waitFor({ timeout: 2000 });
      assert.equal(bot.polls, 0);
      await page.fill('#server', `http://127.0.0.1:${bot.port}/`);
      await page.click('button[type=submit]');
      await status(page, 'Conectat la bot', 6000);
      await shot(page, 'direct');
      await page.close();
    });

    await test('pause, repeated pause, play, repeated play', async () => {
      const page = await open('/plain');
      await start(page);
      const before = await page.locator('video').evaluate((el) => el.currentTime);
      assert.equal(await bot.command('pause'), 'paused');
      assert.equal(await paused(page), true);
      assert.equal(await bot.command('pause'), 'already-paused');
      assert.equal(await paused(page), true);
      assert.equal(await bot.command('play'), 'playing');
      assert.equal(await paused(page), false);
      assert.equal(await bot.command('play'), 'already-playing');
      await until(() => page.locator('video').evaluate((el, t) => el.currentTime > t, before), 3000, 'time moves');
      await page.close();
    });

    await test('a command from a newer bot changes nothing', async () => {
      const page = await open('/plain');
      await ignoresUnknown(bot, page, start);
      await page.close();
    });

    await test('volume: level, mute, paused video, right video', () => setsVolume(bot, open, start));
    await test('volume: a muted video keeps playing when Chrome refuses the sound', () =>
      keepsPlayingWhenSoundIsRefused(bot, open, 'muted-direct'));

    await test('popup buttons use the same path', async () => {
      const page = await open('/plain');
      await start(page);
      const pop = await popup();
      await page.bringToFront(); // the real popup does not take the place of the active tab
      await press(pop, '[data-action=pause]');
      await pop.locator('#result').filter({ hasText: 'Am pus pauză.' }).waitFor({ timeout: 4000 });
      assert.equal(await paused(page), true);
      await pop.locator('#volume').fill('35');
      await pop.locator('#result').filter({ hasText: 'Volumul e la 35%.' }).waitFor({ timeout: 4000 });
      assert.equal(await page.locator('video').evaluate((el) => el.volume), 0.35);
      await shot(pop, 'volume');
      await pop.close();
      await page.close();
    });

    await test('video in a cross-origin iframe', async () => {
      const page = await open('/iframe');
      const frame = page.frameLocator('iframe');
      await start(frame);
      assert.equal(await bot.command('pause'), 'paused');
      assert.equal(await paused(frame), true);
      assert.equal(await bot.command('play'), 'playing');
      assert.equal(await paused(frame), false);
      await page.close();
    });

    await test('video in nested shadow DOM', async () => {
      const page = await open('/shadow');
      await start(page);
      assert.equal(await bot.command('pause'), 'paused');
      assert.equal(await paused(page), true);
      assert.equal(await bot.command('play'), 'playing');
      assert.equal(await paused(page), false);
      await page.close();
    });

    await test('two videos in one page: only the right one is touched', async () => {
      const page = await open('/two');
      await start(page, '#small');
      await start(page, '#big', true);
      // The small one has sound, the big one is a silent preview.
      assert.equal(await bot.command('pause'), 'paused');
      assert.deepEqual([await paused(page, '#small'), await paused(page, '#big')], [true, false]);
      assert.equal(await bot.command('pause'), 'already-paused');
      assert.equal(await paused(page, '#big'), false);
      await page.locator('#big').evaluate((el) => el.pause());
      // Both paused now: the last controlled one wins over the larger one.
      assert.equal(await bot.command('play'), 'playing');
      assert.deepEqual([await paused(page, '#small'), await paused(page, '#big')], [false, true]);
      await page.close();
    });

    await test('tabs: only the active one, also when the other was controlled last', async () => {
      const series = await open('/plain');
      await start(series);
      assert.equal(await bot.command('pause'), 'paused');
      assert.equal(await bot.command('play'), 'playing');
      const empty = await open('/none'); // now the active tab
      for (const action of ['pause', 'play', 'volume']) {
        assert.equal(await bot.command(action, { value: 10 }), 'no-video');
      }
      const other = await open('/plain');
      await start(other, 'video', true); // silent, but active
      assert.equal(await bot.command('pause'), 'paused');
      assert.deepEqual([await paused(series), await paused(other)], [false, true]);
      await series.bringToFront();
      assert.equal(await bot.command('pause'), 'paused');
      assert.equal(await bot.command('play'), 'playing');
      assert.deepEqual([await paused(series), await paused(other)], [false, true]);
      assert.equal(await series.locator('video').evaluate((el) => el.volume), 1);
      for (const page of [series, empty, other]) await page.close();
    });

    await test('pinned tab: only that one, until it is unpinned or closed', async () => {
      const series = await open('/plain');
      await start(series);
      const pop = await popup();
      await press(pop, '#pin'); // the popup itself is the active tab here
      await pop.locator('#target').filter({ hasText: 'Deschide întâi' }).waitFor({ timeout: 2000 });
      await series.bringToFront();
      await press(pop, '#pin');
      await pop.locator('#target').filter({ hasText: 'tabul fixat: /plain' }).waitFor({ timeout: 2000 });
      const other = await open('/plain');
      await start(other);
      assert.equal(await bot.command('pause'), 'paused');
      assert.deepEqual([await paused(series), await paused(other)], [true, false]);
      assert.equal(await bot.command('volume', { value: 25 }), 'volume 25');
      assert.equal(await other.locator('video').evaluate((el) => el.volume), 1);
      await press(pop, '#pin');
      await pop.locator('#target').filter({ hasText: 'pe tabul activ' }).waitFor({ timeout: 2000 });
      assert.equal(await bot.command('pause'), 'paused');
      assert.equal(await paused(other), true);

      await series.bringToFront();
      await press(pop, '#pin');
      await pop.locator('#target').filter({ hasText: 'tabul fixat' }).waitFor({ timeout: 2000 });
      await pop.bringToFront();
      await shot(pop, 'pinned');
      await series.close();
      await other.bringToFront();
      assert.equal(await bot.command('play'), 'playing'); // the pin is gone with its tab
      assert.equal(await paused(other), false);
      await pop.close();
      await other.close();
    });

    await test('two windows: the one controlled last, else the one with sound', async () => {
      const first = await open('/plain');
      await start(first);
      const opened = context.waitForEvent('page');
      await worker.evaluate((url) => chrome.windows.create({ url }), `${BASE}/plain`);
      const second = await opened;
      await second.waitForLoadState();
      await start(second, 'video', true); // silent, in the window in front
      assert.equal(await bot.command('pause'), 'paused');
      assert.deepEqual([await paused(first), await paused(second)], [true, false]);
      assert.equal(await bot.command('pause'), 'already-paused');
      await second.locator('video').evaluate((el) => el.pause());
      assert.equal(await bot.command('play'), 'playing');
      assert.deepEqual([await paused(first), await paused(second)], [false, true]);
      assert.equal(await bot.command('play'), 'already-playing');
      await second.close();
      await first.close();
    });

    await test('no usable video', async () => {
      const page = await open('/none');
      assert.equal(await bot.command('pause'), 'no-video');
      assert.equal(await bot.command('play'), 'no-video');
      await page.close();
    });

    await test('browser refuses play() without a user gesture', async () => {
      const page = await open('/plain');
      assert.equal(await bot.command('play'), 'blocked');
      assert.equal(await paused(page), true);
      await page.close();
    });

    await test('a stuck iframe does not block the video next to it', async () => {
      const page = await open('/hung');
      await start(page);
      await page.evaluate(() => document.querySelector('iframe').contentWindow.postMessage('go', '*'));
      await sleep(200);
      assert.equal(await bot.command('pause'), 'paused');
      assert.equal(await paused(page), true);
      await page.close();
    });

    await test('409: stays away until "use here" is pressed', async () => {
      const pop = await popup();
      await status(pop, 'Conectat la bot', 3000);
      bot.conflicts = 1;
      bot.reply(await until(() => [...bot.open][0], 3000, 'open poll'), null);
      await status(pop, 'alt browser', 3000);
      const { polls } = bot;
      await killWorker(pop);
      await sleep(6500);
      await pop.evaluate(() => chrome.runtime.sendMessage({ type: 'none' }).catch(() => {})); // wakes the worker
      await sleep(500);
      assert.equal(bot.polls, polls);
      await status(pop, 'alt browser', 100);
      await pop.click('#takeover');
      await status(pop, 'Conectat la bot', 5000);
      assert.equal(await pop.isVisible('#takeover'), false);
      await pop.close();
    });

    await test('bot goes down and comes back', async () => {
      const pop = await popup();
      bot.stop();
      await status(pop, 'Botul nu răspunde', 3000);
      assert.equal(await worker.evaluate(() => chrome.action.getBadgeText({})), '!');
      await sleep(1000);
      await bot.start();
      assert.equal(await bot.command('pause'), 'no-video');
      await status(pop, 'Conectat la bot', 5000);
      await pop.close();
    });

    await test('wrong code: stops polling until the code changes', async () => {
      const pop = await popup();
      await save(pop, 'v1.111.222.wrong');
      await status(pop, 'Cod greșit', 3000);
      const { polls } = bot;
      await sleep(6500);
      assert.equal(bot.polls, polls);
      await save(pop, CODE);
      assert.equal(await bot.command('pause'), 'no-video');
      await pop.close();
    });

    await test('switch off stops polling, switch on resumes', async () => {
      const pop = await popup();
      await pop.uncheck('#enabled');
      await status(pop, 'Oprit', 3000);
      await until(() => bot.open.size === 0, 2000, 'poll closed');
      assert.equal(await worker.evaluate(() => chrome.action.getBadgeText({})), 'off');
      await pop.check('#enabled');
      assert.equal(await bot.command('pause'), 'no-video');
      await pop.close();
    });

    await test('never two loops, even when restarts pile up', async () => {
      const pop = await popup();
      await pop.evaluate(() => Promise.all([1, 2, 3, 4].map(() =>
        chrome.runtime.sendMessage({ type: 'save', changes: { enabled: true } }))));
      await sleep(1000);
      assert.equal(bot.open.size, 1);
      await pop.close();
    });

    await test('killed worker is woken up by the alarm', async () => {
      const pop = await popup();
      await killWorker(pop);
      await until(() => bot.open.size === 0, 3000, 'worker killed');
      await until(() => bot.open.size === 1, 35_000, 'worker restarted');
      assert.equal(await bot.command('pause'), 'no-video');
      await pop.close();
    });

    assert.deepEqual(bot.problems, []);
  } finally {
    await context.close();
    bot.stop();
  }
}

// ---- Link through the relay ----

async function relayTests() {
  const relay = await new Relay().start();
  const bot = await new Bot().start();
  const { context, worker, open, start, paused, popup } = await launch('relay');
  try {
    const pop = await popup();

    await test('relay: wrong input gets a clear error and connects nowhere', async () => {
      const again = 'Copiază-l din nou din Discord';
      for (const [input, error] of [
        ['', again],
        ['cod cu spații', again],
        [`https://releu.example#${RELAY_CODE}`, 'wss://'],
        [`ws://releu.example#${RELAY_CODE}`, 'wss://'],
        [`releu.example#${RELAY_CODE}`, 'wss://'],
        ['wss://releu.example', again],
        ['wss://releu.example#v1.111.222.scurt', again],
        [`wss://releu.example/host#${RELAY_CODE}`, again],
        [`wss://ana@releu.example#${RELAY_CODE}`, again],
        [`wss://releu.example#${RELAY_CODE}#x`, again],
      ]) {
        await pop.locator('#saved').evaluate((el) => { el.textContent = ''; });
        await save(pop, input);
        const shown = await until(() => pop.textContent('#saved'), 2000, `error for ${input}`);
        assert.ok(shown.includes(error), `${input}: ${shown}`);
        assert.equal(await pop.isVisible('#relay'), false);
      }
      await shot(pop, 'relay-input-error');
      assert.deepEqual(await worker.evaluate(() => chrome.storage.local.get()), {});
      assert.equal(relay.connectedAt.length + bot.polls, 0);
    });

    await test('relay: the popup names the host before anything is saved', async () => {
      await pop.fill('#code', `wss://video-remote.exemplu.workers.dev#${RELAY_CODE}`);
      assert.equal(await pop.textContent('#relay'), 'Prin releul video-remote.exemplu.workers.dev');
      assert.equal(await pop.isVisible('#advanced'), false);
      await shot(pop, 'relay-host');
      await pop.fill('#code', CODE);
      assert.equal(await pop.isVisible('#relay'), false);
      assert.equal(await pop.isVisible('#advanced'), true);
    });

    await test('relay: "connected" only after ready; backticks and spaces are trimmed', async () => {
      relay.hold = true;
      await save(pop, ` \`\`\`${relay.string}\`\`\` `);
      const ws = await until(() => [...relay.open][0], 3000, 'socket');
      // A command from before the bot accepted the code must do nothing.
      ws.send('{"t":"command","id":"early","action":"pause"}');
      await sleep(1000);
      await status(pop, 'Se conectează', 100);
      await shot(pop, 'relay-connecting');
      assert.equal(await pop.inputValue('#code'), relay.string);
      assert.equal(relay.results.length, 0);
      relay.hold = false;
      relay.accept(ws);
      await status(pop, 'Conectat la bot', 1000);
      await shot(pop, 'relay-connected');
      assert.equal(await worker.evaluate(() => chrome.action.getBadgeText({})), '');
    });

    await test('relay: pause, play, and a repeated command runs once', async () => {
      const page = await open('/plain');
      await start(page);
      assert.equal(await relay.command('pause', { id: 'same' }), 'paused');
      assert.equal(await paused(page), true);
      await start(page);
      (await relay.socket()).send('{"t":"command","id":"same","action":"pause"}');
      (await relay.socket()).send('not json');
      assert.equal(await relay.command('play'), 'already-playing');
      assert.equal(await paused(page), false);
      assert.equal(relay.results.filter((r) => r.id === 'same').length, 1);
      await page.close();
    });

    await test('relay: a command from a newer bot changes nothing', async () => {
      const page = await open('/plain');
      await ignoresUnknown(relay, page, start);
      await page.close();
    });

    await test('relay: volume', () => setsVolume(relay, open, start));

    await test('relay 4503: waits longer each time, then recovers', async () => {
      relay.refuse = [4503];
      const closedAt = Date.now();
      relay.close(4503);
      await status(pop, 'Botul nu e conectat la releu', 2000);
      await shot(pop, 'relay-bot-offline');
      assert.equal(await worker.evaluate(() => chrome.action.getBadgeText({})), '!');
      const first = await relay.gap(closedAt, 8000);
      const second = await relay.gap(relay.connectedAt.at(-1), 14_000);
      assert.ok(first > 4900 && first < 7000, `first pause ${first} ms`);
      assert.ok(second > 9900 && second < 13_000, `second pause ${second} ms`);
      await status(pop, 'Conectat la bot', 1000);
    });

    await test('relay drops mid-command: short pause again, result not sent elsewhere', async () => {
      const page = await open('/plain');
      await start(page);
      const ws = await relay.socket();
      ws.send('{"t":"command","id":"lost","action":"pause"}');
      await sleep(50);
      const closedAt = Date.now();
      relay.stop();
      await status(pop, 'Releul nu răspunde', 2000);
      await shot(pop, 'relay-offline');
      await relay.start();
      const pause = await relay.gap(closedAt, 8000);
      assert.ok(pause > 4900 && pause < 7000, `pause ${pause} ms`);
      assert.equal(await relay.command('pause'), 'already-paused');
      assert.equal(relay.results.some((r) => r.id === 'lost'), false);
      await page.close();
    });

    await test('relay 4409: stays away until "use here" is pressed', async () => {
      const { length } = relay.connectedAt;
      relay.close(4409);
      await status(pop, 'alt browser', 2000);
      await shot(pop, 'relay-replaced');
      await sleep(6500);
      assert.equal(relay.connectedAt.length, length);
      assert.deepEqual(await worker.evaluate(() => chrome.alarms.getAll()), []);
      await pop.click('#takeover');
      await status(pop, 'Conectat la bot', 2000);
    });

    await test('relay 4401: stops until the code is saved again', async () => {
      const { length } = relay.connectedAt;
      relay.close(4401);
      await status(pop, 'Cod greșit sau anulat', 2000);
      await shot(pop, 'relay-bad-code');
      await sleep(6500);
      assert.equal(relay.connectedAt.length, length);
      assert.deepEqual(await worker.evaluate(() => chrome.alarms.getAll()), []);
      await save(pop, relay.string);
      await status(pop, 'Conectat la bot', 2000);
    });

    await test('switching between a plain code and a relay string leaves nothing open', async () => {
      await pop.fill('#code', CODE);
      await pop.click('summary');
      await pop.fill('#server', `http://127.0.0.1:${bot.port}`);
      await pop.click('button[type=submit]');
      assert.equal(await bot.command('pause'), 'no-video');
      await until(() => relay.open.size === 0, 2000, 'relay socket closed');
      await save(pop, relay.string);
      assert.equal(await relay.command('pause'), 'no-video');
      await until(() => bot.open.size === 0, 2000, 'poll closed');
      // The bot address stays saved for the next plain code.
      const { server } = await worker.evaluate(() => chrome.storage.local.get());
      assert.equal(server, `http://127.0.0.1:${bot.port}`);
    });

    await test('relay: switch off closes the socket, piled up restarts leave one', async () => {
      await pop.uncheck('#enabled');
      await status(pop, 'Oprit', 2000);
      await until(() => relay.open.size === 0, 2000, 'socket closed');
      await pop.evaluate(() => Promise.all([1, 2, 3, 4].map(() =>
        chrome.runtime.sendMessage({ type: 'save', changes: { enabled: true } }))));
      await sleep(1000);
      assert.equal(relay.open.size, 1);
      assert.equal(await relay.command('pause'), 'no-video');
    });

    assert.deepEqual([...relay.problems, ...bot.problems], []);
  } finally {
    await context.close();
    relay.stop();
    bot.stop();
  }
}

async function relayPongTest() {
  const relay = await new Relay().start();
  const { context, popup } = await launch('relay-pong');
  try {
    await test('relay without pong: a new socket after 30 s', async () => {
      const pop = await popup();
      await save(pop, relay.string);
      await status(pop, 'Conectat la bot', 3000);
      await until(() => relay.pings === 1, 1000, 'first ping');
      relay.mute = true;
      const connectedAt = relay.connectedAt[0];
      await status(pop, 'Releul nu răspunde', 32_000);
      const noticed = Date.now() - connectedAt;
      assert.ok(noticed > 29_000 && noticed < 32_000, `noticed after ${noticed} ms`);
      relay.mute = false;
      await relay.gap(connectedAt, 8000);
      await status(pop, 'Conectat la bot', 1000);
      assert.equal(relay.open.size, 1);
      assert.equal(relay.maxOpen, 1);
      assert.equal(await relay.command('pause'), 'no-video');
      assert.deepEqual(relay.problems, []);
    });
  } finally {
    await context.close();
    relay.stop();
  }
}

async function relayKillTest() {
  const relay = await new Relay().start();
  const { context, popup, killWorker } = await launch('relay-kill');
  try {
    await test('relay unreachable from the start', async () => {
      const pop = await popup();
      relay.stop(); // only now, so that no other server here takes the free port
      await save(pop, relay.string);
      await status(pop, 'Releul nu răspunde', 3000);
      await relay.start();
      await save(pop, relay.string);
      await status(pop, 'Conectat la bot', 2000);
      await pop.close();
    });

    await test('relay: a killed worker wakes up and still waits out its pause', async () => {
      const pop = await popup();
      await killWorker(pop);
      const killedAt = Date.now();
      await until(() => relay.open.size === 0, 3000, 'worker killed');
      // As if it had been stopped during a long pause. The alarm comes after 30 s at most.
      await pop.evaluate((at) => chrome.storage.session.set({ retry: { at, tries: 3 } }), killedAt + 34_000);
      const pause = await relay.gap(killedAt, 40_000);
      assert.ok(pause > 33_900 && pause < 36_000, `came back after ${pause} ms`);
      assert.equal(await relay.command('pause'), 'no-video');
      assert.equal(relay.open.size, 1);
      assert.deepEqual(relay.problems, []);
    });
  } finally {
    await context.close();
    relay.stop();
  }
}

const started = Date.now();
let failed = false;
const report = (name) => (error) => {
  failed = true;
  console.error(`FAIL ${name}:`, error);
};
await Promise.all([
  directTests().catch(report('direct')),
  relayTests().catch(report('relay')),
  relayPongTest().catch(report('relay pong')),
  relayKillTest().catch(report('relay kill')),
  test('direct: worker still answers after 46 s idle, no debugger attached', directIdle).catch(report('direct idle')),
  test('relay: worker still answers after 46 s idle, no debugger attached', relayIdle).catch(report('relay idle')),
]);
siteServer.close();
siteServer.closeAllConnections();
rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(`${failed ? 'FAILED' : 'PASSED'} in ${((Date.now() - started) / 1000).toFixed(0)} s`);
process.exit(failed ? 1 : 0);
