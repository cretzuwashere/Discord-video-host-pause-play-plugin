import { runCommand } from './control.js';
import { loadSettings } from './settings.js';

const ALARM = 'keep-polling';
const POLL_TIMEOUT_MS = 25_000; // the bot holds a poll for at most 20 s
const RESULT_TIMEOUT_MS = 3_000;
const RETRY_MS = 5_000;
const CONNECTED_AFTER_MS = 3_000;

const BADGES = {
  off: ['off', '#6b7280'],
  'no-code': ['!', '#d97706'],
  'bad-code': ['!', '#dc2626'],
  offline: ['!', '#dc2626'],
  replaced: ['!', '#d97706'],
};

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

function request(settings, path, options) {
  return fetch(settings.server + path, {
    ...options,
    headers: { Authorization: `Bearer ${settings.code}`, ...options.headers },
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
  });
}

// ---- The polling loop. `loop` guarantees that only one runs at a time. ----

let loop = null;

function ensureLoop() {
  if (loop) return;
  const mine = (loop = new AbortController());
  run(mine.signal)
    .catch(() => {})
    .finally(() => { if (loop === mine) loop = null; });
}

function stopLoop() {
  loop?.abort();
  loop = null;
}

async function run(signal) {
  const setStatus = async (status) => {
    if (signal.aborted) return;
    const [text, color] = BADGES[status] ?? ['', '#6b7280'];
    // These extension API calls also reset Chrome's 30 s idle timer on every round.
    await Promise.all([
      chrome.storage.session.set({ status }),
      chrome.action.setBadgeText({ text }),
      chrome.action.setBadgeBackgroundColor({ color }),
    ]);
  };

  const settings = await loadSettings();
  const { rejected, status } = await chrome.storage.session.get(['rejected', 'status']);
  const idle = !settings.enabled ? 'off' : !settings.code ? 'no-code' : rejected ? 'bad-code' : null;
  if (idle) {
    await setStatus(idle);
    await chrome.alarms.clear(ALARM);
    return;
  }
  // If Chrome kills the worker anyway, this wakes it up again.
  await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
  if (!['connected', 'offline', 'replaced'].includes(status)) await setStatus('connecting');

  let silent = false; // the last attempt timed out without any answer
  while (!signal.aborted) {
    const started = Date.now();
    // A bad address or code fails fast. A poll that stays open means the bot is holding it,
    // so there is no need to wait up to 20 s before showing "connected".
    const hint = silent ? 0 : setTimeout(() => setStatus('connected'), CONNECTED_AFTER_MS);
    let response;
    let command;
    try {
      const timeout = AbortSignal.timeout(POLL_TIMEOUT_MS);
      response = await request(settings, '/video-remote/poll', {
        signal: AbortSignal.any([signal, timeout]),
      });
      if (response.status === 200) ({ command } = await response.json());
      silent = false;
    } catch (error) {
      response = null;
      silent = error?.name === 'TimeoutError';
    } finally {
      clearTimeout(hint);
    }
    if (signal.aborted) return;

    if (response?.status === 401) {
      await chrome.storage.session.set({ rejected: true });
      await setStatus('bad-code');
      await chrome.alarms.clear(ALARM);
      return;
    }
    if (response?.status !== 200) {
      await setStatus(response?.status === 409 ? 'replaced' : 'offline');
      await sleep(RETRY_MS, signal);
      continue;
    }

    await setStatus('connected');
    if (command) {
      const result = { id: command.id, status: await runCommand(command.action) };
      await request(settings, '/video-remote/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(result),
        signal: AbortSignal.timeout(RESULT_TIMEOUT_MS),
      }).catch(() => {});
    } else if (Date.now() - started < 1000) {
      await sleep(1000, signal); // never spin if the server answers at once
    }
  }
}

// ---- Events ----

async function saveSettings(changes) {
  stopLoop();
  await chrome.storage.local.set(changes);
  await chrome.storage.session.remove(['rejected', 'status']);
  stopLoop();
  ensureLoop();
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'save') saveSettings(message.changes).then(() => sendResponse(true));
  else if (message.type === 'command') runCommand(message.action).then(sendResponse);
  else return false;
  return true;
});

chrome.runtime.onStartup.addListener(ensureLoop);
chrome.runtime.onInstalled.addListener(ensureLoop);
chrome.alarms.onAlarm.addListener(ensureLoop);

ensureLoop();
