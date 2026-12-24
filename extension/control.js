// Finds the one video worth controlling in the pinned tab or in the active ones, and pauses it, plays it or
// sets its volume.
// The bot waits 5 s for an answer, so the timeouts below add up to less than 4 s.
import { sleep } from './sleep.js';

const SCAN_MS = 1200;
const SCAN_TOP_MS = 400;
const ACT_MS = 1500;
const CHECK_MS = 400;

const withTimeout = (promise, ms) =>
  Promise.race([promise.catch(() => null), sleep(ms).then(() => null)]);

// ---- Functions injected into pages. They must be self-contained. ----
// All of them share globalThis.__dvr, which lives in the extension's isolated world.

function scanFrame() {
  const usable = (video) => {
    const box = video.getBoundingClientRect();
    const tiny = box.width < 120 || box.height < 60;
    if (tiny && document.pictureInPictureElement !== video) return false;
    return video.readyState > 0 || Boolean(video.currentSrc || video.src || video.srcObject);
  };
  const deep = (root) => {
    const found = [...root.querySelectorAll('video')];
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) found.push(...deep(el.shadowRoot));
    }
    return found;
  };
  const visibleArea = (video) => {
    if (!video.checkVisibility({ visibilityProperty: true })) return 0;
    const box = video.getBoundingClientRect();
    const width = Math.min(box.right, innerWidth) - Math.max(box.left, 0);
    const height = Math.min(box.bottom, innerHeight) - Math.max(box.top, 0);
    return Math.max(0, width) * Math.max(0, height);
  };

  let videos = [...document.querySelectorAll('video')].filter(usable);
  if (!videos.length) videos = deep(document).filter(usable);

  const memory = (globalThis.__dvr ??= {});
  memory.videos = videos;
  return videos.map((video, index) => ({
    index,
    paused: video.paused,
    ended: video.ended,
    unmuted: !video.muted && video.volume > 0,
    area: visibleArea(video),
    wasControlled: memory.last === video,
  }));
}

function actInFrame(index, action, value, deadline) {
  const memory = globalThis.__dvr;
  const video = memory?.videos[index];
  // A page that was hung must not act on an old command once it wakes up.
  if (!video || Date.now() > deadline) return 'error';
  memory.last = video;
  if (action === 'pause') {
    video.pause();
    return 'ok';
  }
  if (action === 'volume') {
    const { paused, muted, volume } = video;
    video.volume = value / 100;
    if (value > 0) video.muted = false;
    if (paused || !video.paused) return 'ok';
    // Chrome pauses a video that gets its sound back on a page nobody clicked yet.
    video.volume = volume;
    video.muted = muted;
    return video.play().then(() => 'blocked', () => 'blocked');
  }
  return video.play().then(() => 'ok', () => 'blocked');
}

function stateInFrame(index) {
  const { paused, muted, volume } = globalThis.__dvr.videos[index];
  return { paused, level: muted ? 0 : Math.round(volume * 100) };
}

// ---- Service worker side ----

function inject(target, func, args = []) {
  return chrome.scripting.executeScript({ target, func, args, injectImmediately: true });
}

function isCandidate(tab) {
  if (tab.discarded || !/^https?:/.test(tab.url ?? '')) return false;
  const host = new URL(tab.url).hostname;
  return host !== 'discord.com' && !host.endsWith('.discord.com');
}

// Never a tab in the background: only the one the user pinned in the popup, or else the
// active tab of every window. The pin of a closed tab does not count.
async function targetTabs() {
  const [tabs, { pinned }] = await Promise.all([
    chrome.tabs.query({}),
    chrome.storage.session.get('pinned'),
  ]);
  const pin = tabs.find((tab) => tab.id === pinned);
  return (pin ? [pin] : tabs.filter((tab) => tab.active)).filter(isCandidate);
}

async function scanTab(tab, focusedTabId, last) {
  // allFrames answers only when every frame did, so fall back to the top frame if one hangs.
  const frames =
    (await withTimeout(inject({ tabId: tab.id, allFrames: true }, scanFrame), SCAN_MS)) ??
    (await withTimeout(inject({ tabId: tab.id }, scanFrame), SCAN_TOP_MS)) ??
    [];
  return frames.flatMap(({ frameId, documentId, result }) =>
    (result ?? []).map((video) => {
      const sameTab = last?.tabId === tab.id;
      const sameFrame = sameTab && last.frameId === frameId;
      return {
        ...video,
        tabId: tab.id,
        frameId,
        documentId,
        // 3 = the very same video, 2 = same frame (next episode), 1 = same tab
        last: sameFrame ? (video.wasControlled ? 3 : 2) : sameTab ? 1 : 0,
        audible: video.unmuted ? (tab.audible ? 2 : 1) : 0,
        focused: Number(tab.id === focusedTabId),
      };
    }),
  );
}

function best(videos, keys) {
  return videos.toSorted((a, b) => {
    const ka = keys(a);
    const kb = keys(b);
    const i = ka.findIndex((value, n) => value !== kb[n]);
    return i < 0 ? 0 : kb[i] - ka[i];
  })[0];
}

// Returns { status } when there is nothing to do, or { video } to act on.
export function choose(action, videos) {
  if (!videos.length) return { status: 'no-video' };
  const playing = best(
    videos.filter((v) => !v.paused),
    (v) => [Number(v.last === 3), Number(v.audible > 0), v.last, v.audible, v.focused, v.area],
  );
  const paused = best(
    videos.filter((v) => v.paused),
    (v) => [v.last, Number(!v.ended), v.focused, v.area],
  );

  // Our video is paused and only a silent clip (ad, preview) still runs: leave the clip alone.
  const onlyClip = paused?.last === 3 && !playing?.audible;

  if (action === 'volume') return { video: playing && !onlyClip ? playing : paused };

  if (action === 'pause') {
    if (!playing) return { status: 'already-paused' };
    if (onlyClip) return { status: 'already-paused' };
    return { video: playing };
  }

  if (!paused) return { status: 'already-playing' };
  // Do not start a forgotten paused video while the one being watched already plays.
  if (playing && (playing.last === 3 || playing.audible)) {
    const lead = playing.last - paused.last || playing.focused - paused.focused;
    if (lead >= 0) return { status: 'already-playing' };
  }
  return { video: paused };
}

async function execute(action, value) {
  const [tabs, [focused], { last }] = await Promise.all([
    targetTabs(),
    chrome.tabs.query({ active: true, lastFocusedWindow: true }),
    chrome.storage.session.get('last'),
  ]);
  const scans = tabs.map((tab) => scanTab(tab, focused?.id, last));
  const { status, video } = choose(action, (await Promise.all(scans)).flat());
  if (status) return { status };

  const { tabId, frameId, documentId, index } = video;
  const target = { tabId, documentIds: [documentId] };
  const args = [index, action, value ?? null, Date.now() + ACT_MS]; // Chrome refuses undefined
  await chrome.storage.session.set({ last: { tabId, frameId } });
  // No answer in time can just mean that play() is still buffering; the check below decides.
  const acted = await withTimeout(inject(target, actInFrame, args), ACT_MS);
  const outcome = acted?.[0]?.result;
  if (outcome === 'blocked' || outcome === 'error') return { status: outcome };

  // Timers inside background tabs are throttled, so the wait happens here.
  await sleep(150);
  const checked = await withTimeout(inject(target, stateInFrame, [index]), CHECK_MS);
  const state = checked?.[0]?.result;
  if (!state) return { status: 'error' };
  // The level the video really has now: a site may have its own idea about it.
  if (action === 'volume') return { status: 'volume', value: state.level };
  if (state.paused !== (action === 'pause')) return { status: 'error' };
  return { status: action === 'pause' ? 'paused' : 'playing' };
}

// Commands run one at a time, whether they come from the bot or from the popup.
let queue = Promise.resolve();
// Resolves with { status }, plus { value } for a volume.
export function runCommand({ action, value }) {
  const known = action === 'pause' || action === 'play'
    || (action === 'volume' && Number.isInteger(value) && value >= 0 && value <= 100);
  if (!known) return Promise.resolve({ status: 'error' });
  const result = queue.then(() => execute(action, value)).catch(() => ({ status: 'error' }));
  queue = result;
  return result;
}
