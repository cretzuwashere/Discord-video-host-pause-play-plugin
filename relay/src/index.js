// The relay between the Discord bot and the browser extensions. PROTOCOL.md is the contract.
// Never log a code, the secret or a message here.
import { DurableObject } from 'cloudflare:workers';

const CODE = /^v1\.\d{1,20}\.\d{1,20}\.[\w-]{43}$/;
const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
const ACTIONS = new Set(['pause', 'play', 'volume']);
const STATUSES = new Set([
  'paused', 'playing', 'already-paused', 'already-playing', 'no-video', 'blocked', 'error', 'volume',
]);

const PROTOCOL = 'dvr1';
const MIN_SECRET = 32;
const MAX_BYTES = 1024;
const MAX_HOSTS = 50;
const ACCEPT_MS = 10_000;

const CLOSE = {
  bad: [4400, 'bad message'],
  replaced: [4409, 'replaced'],
  full: [4429, 'too many connections'],
  offline: [4503, 'bot offline'],
};

const encoder = new TextEncoder();
const refuse = (status, text) => new Response(text, { status });

// Hashing first gives both sides the same length, which timingSafeEqual needs.
async function sameText(a, b) {
  const [x, y] = await Promise.all(
    [a, b].map((text) => crypto.subtle.digest('SHA-256', encoder.encode(text))),
  );
  return crypto.subtle.timingSafeEqual(x, y);
}

async function isBot(request, secret) {
  if (typeof secret !== 'string' || secret.length < MIN_SECRET) return false;
  const token = /^Bearer (.+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  return token !== undefined && sameText(token, secret);
}

function readCode(request) {
  const offered = (request.headers.get('Sec-WebSocket-Protocol') ?? '').split(',').map((p) => p.trim());
  if (offered.length !== 2 || !offered.includes(PROTOCOL)) return undefined;
  return offered.find((p) => CODE.test(p));
}

export default {
  // Everything that can be refused is refused here, without waking the Durable Object.
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/health' && request.method === 'GET') return new Response('ok');
    if (pathname !== '/bot' && pathname !== '/host') return refuse(404, 'not found');

    if (pathname === '/bot' && !(await isBot(request, env.RELAY_SECRET))) return refuse(401, 'unauthorized');
    // Web pages are never clients. A sandboxed frame or a local file sends "null".
    if (/^(https?:|null$)/i.test(request.headers.get('Origin') ?? '')) return refuse(403, 'forbidden origin');
    const code = pathname === '/host' ? readCode(request) : undefined;
    if (pathname === '/host' && !code) return refuse(400, 'bad code');
    if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('websocket only', { status: 426, headers: { Upgrade: 'websocket' } });
    }

    // A fresh request, so the secret and the client's other headers go no further.
    const headers = { Upgrade: 'websocket' };
    if (code) headers['X-Code'] = code;
    return env.RELAY.getByName('relay').fetch(`https://relay${pathname}`, { headers });
  },
};

// The object may leave memory between any two events, so all state sits in the socket attachments:
//   bot:  { id, gone }
//   host: { conn, bot, accepted, deadline, gone }
// "gone" marks a socket that is already dealt with but whose close handshake may not be over.
export class Relay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    const code = request.headers.get('X-Code');
    const { 0: client, 1: server } = new WebSocketPair();
    if (code) await this.addHost(server, code);
    else this.addBot(server);
    const headers = code ? { 'Sec-WebSocket-Protocol': PROTOCOL } : undefined;
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  addBot(ws) {
    for (const old of this.live('bot')) this.drop(old, CLOSE.replaced);
    this.dropHosts();
    this.ctx.acceptWebSocket(ws, ['bot']);
    ws.serializeAttachment({ id: crypto.randomUUID() });
  }

  async addHost(ws, code) {
    const deadline = Date.now() + ACCEPT_MS;
    // One alarm serves all: a pending alarm is never later than a new deadline.
    if (this.bot() && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(deadline);

    const bot = this.bot();
    const refusal = !bot ? CLOSE.offline : this.live('host').length >= MAX_HOSTS ? CLOSE.full : undefined;
    if (refusal) {
      // Not worth hibernating: it ends as soon as the client answers.
      ws.accept();
      return ws.close(...refusal);
    }
    this.ctx.acceptWebSocket(ws, ['host']);

    const conn = crypto.randomUUID();
    ws.serializeAttachment({ conn, bot: bot.deserializeAttachment().id, accepted: false, deadline });
    this.send(bot, { t: 'open', conn, code });
  }

  async alarm() {
    const now = Date.now();
    let next = Infinity;
    for (const ws of this.live('host')) {
      const { accepted, deadline } = ws.deserializeAttachment();
      if (accepted) continue;
      if (deadline <= now) this.dropHost(ws, CLOSE.offline);
      else next = Math.min(next, deadline);
    }
    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
  }

  webSocketMessage(ws, data) {
    const state = ws.deserializeAttachment();
    if (!state || state.gone) return;
    const isHost = 'conn' in state;

    const small = typeof data === 'string' && data.length <= MAX_BYTES && encoder.encode(data).length <= MAX_BYTES;
    if (small && isHost && !state.accepted) return;
    const message = small ? parse(data) : undefined;
    const ok = message && (isHost ? this.fromHost(state, message) : this.fromBot(message));
    if (ok) return;
    if (isHost) this.dropHost(ws, CLOSE.bad);
    else this.dropBot(ws, CLOSE.bad);
  }

  // Both return false for a message that breaks the contract. Only known fields are passed on.
  fromHost({ conn }, { t, id, status, value }) {
    if (t !== 'result' || !isUuid(id) || !STATUSES.has(status) || !valueFits(status, value)) return false;
    this.send(this.bot(), { t, conn, id, status, value });
    return true;
  }

  fromBot({ t, conn, id, action, value, code }) {
    if (typeof conn !== 'string') return false;
    if (t === 'command' && !(isUuid(id) && ACTIONS.has(action) && valueFits(action, value))) return false;
    if (t === 'close' && !(Number.isInteger(code) && code >= 4000 && code <= 4999)) return false;
    if (!['accept', 'close', 'command'].includes(t)) return false;

    const host = this.live('host').find((ws) => ws.deserializeAttachment().conn === conn);
    if (!host) return true;
    const state = host.deserializeAttachment();
    if (t === 'close') this.dropHost(host, [code, '']);
    else if (t === 'command' && state.accepted) this.send(host, { t, id, action, value });
    else if (t === 'accept' && !state.accepted) {
      host.serializeAttachment({ ...state, accepted: true });
      this.send(host, { t: 'ready' });
    }
    return true;
  }

  webSocketClose(ws) {
    // Hibernatable sockets must answer the close frame themselves, or the client waits for 10 s.
    try {
      ws.close(1000);
    } catch {
      // The connection broke; there is nobody to answer.
    }
    this.ended(ws);
  }

  webSocketError(ws) {
    this.ended(ws);
  }

  ended(ws) {
    const state = ws.deserializeAttachment();
    if (!state || state.gone) return;
    if ('conn' in state) this.dropHost(ws);
    else this.dropBot(ws);
  }

  live(tag) {
    return this.ctx.getWebSockets(tag).filter(
      (ws) => ws.readyState === WebSocket.OPEN && !ws.deserializeAttachment()?.gone,
    );
  }

  bot() {
    return this.live('bot')[0];
  }

  // Without a reason, the socket is closed already.
  drop(ws, reason) {
    ws.serializeAttachment({ ...ws.deserializeAttachment(), gone: true });
    if (reason) ws.close(...reason);
  }

  // The bot hears "closed" exactly once for each "open", whoever ended the connection.
  dropHost(ws, reason) {
    const { conn, bot: owner } = ws.deserializeAttachment();
    this.drop(ws, reason);
    const bot = this.bot();
    if (bot?.deserializeAttachment().id === owner) this.send(bot, { t: 'closed', conn });
  }

  dropBot(ws, reason) {
    const { id } = ws.deserializeAttachment();
    this.drop(ws, reason);
    this.dropHosts(id);
  }

  dropHosts(owner) {
    for (const ws of this.live('host')) {
      if (!owner || ws.deserializeAttachment().bot === owner) this.drop(ws, CLOSE.offline);
    }
  }

  send(ws, message) {
    try {
      ws?.send(JSON.stringify(message));
    } catch {
      // It has just disconnected; its close event does the rest.
    }
  }
}

const isUuid = (value) => typeof value === 'string' && UUID.test(value);

// The level goes with "volume" (the action and the status have the same name) and with nothing else.
const valueFits = (kind, value) => (kind === 'volume'
  ? Number.isInteger(value) && value >= 0 && value <= 100
  : value === undefined);

function parse(text) {
  try {
    const value = JSON.parse(text);
    return typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
