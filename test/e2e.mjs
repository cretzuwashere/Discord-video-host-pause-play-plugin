// End-to-end test: loads the real extension in Chromium against a fake bot and local pages.
// Needs Node, ffmpeg and @playwright/test. Run it from a folder that can resolve the latter.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(join(process.cwd(), 'noop.js'))('@playwright/test');
const EXTENSION = fileURLToPath(new URL('../extension', import.meta.url));
const CODE = 'v1.111.222.test-signature';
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
        this.conflictAt = Date.now();
        return res.writeHead(409).end();
      }
      this.pollAt = Date.now();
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
        if (Object.keys(body).sort().join() !== 'id,status') this.problems.push(text);
        this.waiting.get(body.id)?.(body.status);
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

  async command(action, pollWait = 8000) {
    const res = await until(() => [...this.open][0], pollWait, 'no open poll');
    const id = `c${Math.random()}`;
    const started = Date.now();
    const status = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${action}: no result in 5 s`)), 5000);
      this.waiting.set(id, (value) => { clearTimeout(timer); resolve(value); });
      this.reply(res, { id, action });
    });
    const took = Date.now() - started;
    assert.ok(took < 4000, `${action} took ${took} ms`);
    return status;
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
    onpause="fetch('/event?paused')" onplaying="fetch('/event?playing')"></video>`,
};
const siteServer = http.createServer((req, res) => {
  if (req.url === '/video.webm') {
    return res.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': video.length }).end(video);
  }
  if (req.url.startsWith('/event?')) {
    events.push(req.url.slice(7));
    return res.writeHead(204).end();
  }
  const page = pages[req.url];
  res.writeHead(page ? 200 : 404, { 'Content-Type': 'text/html' });
  res.end(page ? `<!doctype html><title>${req.url}</title>${page()}` : '');
});
site = await new Promise((resolve) => siteServer.listen(0, () => resolve(siteServer.address().port)));
const BASE = `http://127.0.0.1:${site}`;

// ---- Idle worker: a second browser with no debugger, which would keep the worker alive ----

async function idleTest() {
  const bot = await new Bot().start();
  const extension = join(work, 'idle-extension');
  cpSync(EXTENSION, extension, { recursive: true });
  const file = join(extension, 'settings.js');
  const patched = readFileSync(file, 'utf8')
    .replace("code: ''", `code: '${CODE}'`)
    .replace('http://127.0.0.1:8092', `http://127.0.0.1:${bot.port}`);
  assert.ok(patched.includes(CODE) && patched.includes(String(bot.port)));
  writeFileSync(file, patched);

  const browser = spawn(chromium.executablePath(), [
    '--headless=new', '--no-sandbox', '--no-first-run', `--user-data-dir=${join(work, 'idle-profile')}`,
    `--disable-extensions-except=${extension}`, `--load-extension=${extension}`, `${BASE}/idle`,
  ], { stdio: 'ignore' });
  try {
    await until(() => bot.open.size && events.includes('playing'), 15_000, 'idle browser start');
    await sleep(46_000);
    const polls = bot.polls;
    assert.equal(await bot.command('pause', 1000), 'paused');
    await until(() => events.at(-1) === 'paused', 2000, 'idle page really paused');
    assert.equal(await bot.command('play', 1000), 'playing');
    assert.ok(polls >= 3 && polls <= 5, `expected about 3 polls in 46 s, got ${polls}`);
    assert.equal(bot.maxOpen, 1);
    assert.deepEqual(bot.problems, []);
  } finally {
    browser.kill('SIGKILL');
    bot.stop();
  }
}

// ---- Main scenarios ----

async function mainTests() {
  const bot = await new Bot().start();
  const context = await chromium.launchPersistentContext(join(work, 'profile'), {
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
    return page;
  };
  const status = (page, text, timeout) =>
    page.locator('#status').filter({ hasText: text }).waitFor({ timeout });
  const save = async (page, code) => {
    await page.fill('#code', code);
    await page.click('button[type=submit]');
  };
  const test = async (name, body) => {
    const started = Date.now();
    await body();
    console.log(`ok   ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  };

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
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, 'popup.png') });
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

    await test('popup buttons use the same path', async () => {
      const page = await open('/plain');
      await start(page);
      const pop = await popup();
      await pop.click('[data-action=pause]');
      await pop.locator('#result').filter({ hasText: 'Am pus pauză.' }).waitFor({ timeout: 4000 });
      assert.equal(await paused(page), true);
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

    await test('two tabs: only the right one is touched', async () => {
      const series = await open('/plain');
      const other = await open('/plain'); // stays the active tab
      await start(series);
      await start(other, 'video', true);
      assert.equal(await bot.command('pause'), 'paused');
      assert.deepEqual([await paused(series), await paused(other)], [true, false]);
      await other.locator('video').evaluate((el) => el.pause());
      assert.equal(await bot.command('play'), 'playing');
      assert.deepEqual([await paused(series), await paused(other)], [false, true]);
      // The forgotten paused tab must not start on a second play.
      assert.equal(await bot.command('play'), 'already-playing');
      assert.equal(await paused(other), true);
      await series.close();
      await other.close();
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

    await test('409: waits about 5 s, then reconnects', async () => {
      const pop = await popup();
      await status(pop, 'Conectat la bot', 3000);
      bot.conflicts = 1;
      bot.reply(await until(() => [...bot.open][0], 3000, 'open poll'), null);
      await status(pop, 'alt browser', 3000);
      const { conflictAt } = bot;
      await until(() => bot.open.size, 8000, 'poll after 409');
      const waited = bot.pollAt - conflictAt;
      assert.ok(waited > 4500 && waited < 7000, `waited ${waited} ms`);
      await status(pop, 'Conectat la bot', 5000);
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
      const cdp = await context.newCDPSession(pop);
      await cdp.send('ServiceWorker.enable');
      await cdp.send('ServiceWorker.stopAllWorkers');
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

const started = Date.now();
let failed = false;
const report = (name) => (error) => {
  failed = true;
  console.error(`FAIL ${name}:`, error);
};
await Promise.all([
  mainTests().catch(report('main')),
  idleTest().then(() => console.log('ok   worker still answers after 46 s idle, no debugger attached'), report('idle')),
]);
siteServer.close();
siteServer.closeAllConnections();
rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(`${failed ? 'FAILED' : 'PASSED'} in ${((Date.now() - started) / 1000).toFixed(0)} s`);
process.exit(failed ? 1 : 0);
