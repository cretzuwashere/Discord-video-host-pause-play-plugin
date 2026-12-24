// Direct link: long polling to the bot on the same computer.
import { runCommand } from './control.js';
import { sleep } from './sleep.js';

const POLL_TIMEOUT_MS = 25_000; // the bot holds a poll for at most 20 s
const RESULT_TIMEOUT_MS = 3_000;
const CONNECTED_AFTER_MS = 3_000;

export function directLink({ server, code }) {
  const request = (path, options) => fetch(server + path, {
    ...options,
    headers: { Authorization: `Bearer ${code}`, ...options.headers },
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
  });
  let silent = false; // the last attempt timed out without any answer

  // Polls until something goes wrong, then returns the status that says what.
  return async (signal, onConnected) => {
    while (!signal.aborted) {
      const started = Date.now();
      // A bad address or code fails fast. A poll that stays open means the bot is holding it,
      // so there is no need to wait up to 20 s before showing "connected".
      const hint = silent ? 0 : setTimeout(onConnected, CONNECTED_AFTER_MS);
      let response;
      let command;
      try {
        const timeout = AbortSignal.timeout(POLL_TIMEOUT_MS);
        response = await request('/video-remote/poll', { signal: AbortSignal.any([signal, timeout]) });
        if (response.status === 200) ({ command } = await response.json());
        silent = false;
      } catch (error) {
        response = null;
        silent = error?.name === 'TimeoutError';
      } finally {
        clearTimeout(hint);
      }
      if (signal.aborted) return;
      if (response?.status === 401) return 'bad-code';
      if (response?.status === 409) return 'replaced';
      if (response?.status !== 200) return 'offline';

      await onConnected();
      if (command) {
        const result = { id: command.id, status: await runCommand(command.action) };
        await request('/video-remote/result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(result),
          signal: AbortSignal.timeout(RESULT_TIMEOUT_MS),
        }).catch(() => {});
      } else if (Date.now() - started < 1000) {
        await sleep(1000, signal); // never spin if the server answers at once
      }
    }
  };
}
