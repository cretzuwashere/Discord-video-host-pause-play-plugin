import { runCommand } from './control.js';
import { directLink } from './direct.js';
import { relayLink } from './relay.js';
import { loadSettings, parseCode } from './settings.js';
import { sleep } from './sleep.js';

const ALARM = 'keep-polling';
const RETRY_MS = 5_000;
const RETRY_MAX_MS = 60_000;

const BADGES = {
  off: ['off', '#6b7280'],
  'no-code': ['!', '#d97706'],
  'bad-code': ['!', '#dc2626'],
  offline: ['!', '#dc2626'],
  'relay-offline': ['!', '#dc2626'],
  'bot-offline': ['!', '#dc2626'],
  replaced: ['!', '#d97706'],
};

// 5, 10, 20, 40, 50 s, plus up to 20 % so that browsers do not all come back at once.
const backoff = (tries) =>
  Math.min(RETRY_MS * 2 ** tries, RETRY_MAX_MS / 1.2) * (1 + Math.random() * 0.2);

// ---- The connection loop. `loop` guarantees that only one runs at a time. ----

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
  const { relay, code, error } = parseCode(settings.code);
  const { stopped, status, retry } = await chrome.storage.session.get(['stopped', 'status', 'retry']);
  const idle = !settings.enabled ? 'off'
    : !settings.code ? 'no-code'
    : error ? 'bad-code'
    : stopped;
  if (idle) {
    await setStatus(idle);
    await chrome.alarms.clear(ALARM);
    return;
  }
  // If Chrome kills the worker anyway, this wakes it up again.
  await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
  // A socket dies with its worker, so "connected" from before means nothing for a relay.
  if (!status || (relay && status === 'connected')) await setStatus('connecting');

  // Chrome may stop the worker during a long pause, so the pause is kept in storage too.
  let tries = retry?.tries ?? 0;
  if (retry) await sleep(Math.min(retry.at - Date.now(), RETRY_MAX_MS), signal);

  const connect = relay ? relayLink({ relay, code }) : directLink({ server: settings.server, code });
  const onConnected = () => {
    tries = 0;
    return setStatus('connected');
  };
  while (!signal.aborted) {
    const ended = await connect(signal, onConnected);
    if (signal.aborted) return;
    // Coming back by itself after 'replaced' would only take the code from the other browser again.
    if (ended === 'bad-code' || ended === 'replaced') {
      await chrome.storage.session.set({ stopped: ended });
      await setStatus(ended);
      await chrome.alarms.clear(ALARM);
      return;
    }
    await setStatus(ended);
    if (signal.aborted) return;
    const pause = relay ? backoff(tries++) : RETRY_MS;
    await chrome.storage.session.set({ retry: { at: Date.now() + pause, tries } });
    await sleep(pause, signal);
  }
}

// ---- Events ----

async function saveSettings(changes) {
  stopLoop();
  await chrome.storage.local.set(changes);
  await chrome.storage.session.remove(['stopped', 'status', 'retry']);
  stopLoop();
  ensureLoop();
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'save') saveSettings(message.changes).then(() => sendResponse(true));
  else if (message.type === 'command') runCommand(message).then(sendResponse);
  else return false;
  return true;
});

chrome.runtime.onStartup.addListener(ensureLoop);
chrome.runtime.onInstalled.addListener(ensureLoop);
chrome.alarms.onAlarm.addListener(ensureLoop);

ensureLoop();
