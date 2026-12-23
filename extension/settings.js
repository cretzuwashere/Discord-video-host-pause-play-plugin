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
