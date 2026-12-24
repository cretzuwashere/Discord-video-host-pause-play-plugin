// Link through the relay: one WebSocket. The contract is in relay/PROTOCOL.md.
import { runCommand } from './control.js';

const PING_MS = 20_000; // also keeps Chrome from stopping the worker after 30 s
const PONG_TIMEOUT_MS = 10_000;
const READY_TIMEOUT_MS = 15_000; // the relay itself gives up after 10 s

const STATUS_BY_CLOSE_CODE = { 4401: 'bad-code', 4409: 'replaced', 4503: 'bot-offline' };

const handled = new Set(); // ids of the commands already run, so that none runs twice

export function relayLink({ relay, code }) {
  // Keeps one socket until it ends, then resolves with the status that says why.
  return (signal, onConnected) => new Promise((resolve) => {
    const socket = new WebSocket(`${relay}/host`, ['dvr1', code]);
    let ready = false;
    let pinger;
    let pongTimer;

    const finish = (status) => {
      clearTimeout(readyTimer);
      clearInterval(pinger);
      clearTimeout(pongTimer);
      signal.removeEventListener('abort', abort);
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close();
      resolve(status);
    };
    const abort = () => finish();
    const readyTimer = setTimeout(() => finish('relay-offline'), READY_TIMEOUT_MS);
    signal.addEventListener('abort', abort);

    const ping = () => {
      socket.send('ping');
      // A dead connection may take minutes to close, so do not wait for that.
      pongTimer = setTimeout(() => finish('relay-offline'), PONG_TIMEOUT_MS);
    };
    socket.onopen = () => {
      ping(); // until the first frame from here, a close from the relay may arrive late
      pinger = setInterval(ping, PING_MS);
    };
    socket.onclose = (event) => finish(STATUS_BY_CLOSE_CODE[event.code] ?? 'relay-offline');
    socket.onmessage = async ({ data }) => {
      if (data === 'pong') return clearTimeout(pongTimer);
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (message?.t === 'ready' && !ready) {
        ready = true;
        clearTimeout(readyTimer);
        onConnected();
      } else if (message?.t === 'command' && ready && !handled.has(message.id)) {
        const { id, action } = message;
        handled.add(id);
        const status = await runCommand(action);
        // If this socket is gone, so is whoever asked: the result never goes to another one.
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ t: 'result', id, status }));
        }
      }
    };
  });
}
