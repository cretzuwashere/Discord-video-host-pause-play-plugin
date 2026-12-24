export const DEFAULTS = { code: '', server: 'http://127.0.0.1:8092', enabled: true };

export const loadSettings = () => chrome.storage.local.get(DEFAULTS);

// Returns the address without a trailing slash, or null if it is not a plain http(s) URL.
export function cleanServer(text) {
  try {
    const url = new URL(text.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return (url.origin + url.pathname).replace(/\/+$/, '');
  } catch {
    return null;
  }
}

const RELAY_CODE = /^v1\.\d{1,20}\.\d{1,20}\.[\w-]{43}$/;
const LOCAL = ['localhost', '127.0.0.1'];

// Reads what /video connect gave: a plain code for the bot on this computer, or
// "wss://host#code" for a relay. Returns { text, code }, plus { relay, host } for a relay,
// or { error } with a message for the popup.
export function parseCode(input) {
  const text = input.replace(/^[\s`]+|[\s`]+$/g, ''); // people also copy Discord's backticks
  if (!/[#/]/.test(text)) {
    if (/^[\x21-\x7e]+$/.test(text)) return { text, code: text };
    return { error: 'Codul nu e bun. Copiază-l din nou din Discord.' };
  }

  const [address, code = ''] = text.split(/#(.*)/s);
  const url = URL.canParse(address) ? new URL(address) : null;
  const secure = url?.protocol === 'wss:' || (url?.protocol === 'ws:' && LOCAL.includes(url.hostname));
  if (!secure) return { error: 'Adresa releului trebuie să înceapă cu wss://' };
  // Only a bare host: no path, query, user or password.
  if (url.href !== `${url.origin}/` || !RELAY_CODE.test(code)) {
    return { error: 'Codul nu e întreg. Copiază-l din nou din Discord, cu tot cu wss://' };
  }
  return { text: `${url.origin}#${code}`, code, relay: url.origin, host: url.host };
}
