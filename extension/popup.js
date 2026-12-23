import { cleanServer, loadSettings } from './settings.js';

const STATUS = {
  connected: ['Conectat la bot', 'ok'],
  connecting: ['Se conectează…', ''],
  offline: ['Botul nu răspunde', 'bad'],
  'bad-code': ['Cod greșit. Ia altul cu /video connect', 'bad'],
  replaced: ['Codul e folosit în alt browser', 'bad'],
  'no-code': ['Pune codul din Discord', ''],
  off: ['Oprit', ''],
};
const RESULT = {
  paused: 'Am pus pauză.',
  playing: 'Am dat play.',
  'already-paused': 'Era deja pe pauză.',
  'already-playing': 'Rulează deja.',
  'no-video': 'Nu am găsit niciun video.',
  blocked: 'Browserul a blocat play. Pornește videoul o dată cu mouse-ul.',
  error: 'Nu a mers. Reîncarcă pagina cu videoul.',
};

const $ = (id) => document.getElementById(id);
const send = (message) => chrome.runtime.sendMessage(message);

function showStatus(status = 'connecting') {
  const [text, kind] = STATUS[status];
  $('status').textContent = text;
  $('status').className = kind;
}

chrome.storage.session.onChanged.addListener((changes) => {
  if (changes.status) showStatus(changes.status.newValue);
});

$('enabled').addEventListener('change', () => {
  send({ type: 'save', changes: { enabled: $('enabled').checked } });
});

$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const code = $('code').value.trim();
  const server = cleanServer($('server').value);
  if (!/^[\x21-\x7e]+$/.test(code)) {
    $('saved').textContent = 'Codul nu e bun. Copiază-l din nou din Discord.';
    return;
  }
  if (!server) {
    $('saved').textContent = 'Adresa trebuie să înceapă cu http:// sau https://';
    return;
  }
  $('server').value = server;
  await send({ type: 'save', changes: { code, server } });
  $('saved').textContent = 'Salvat.';
});

const buttons = document.querySelectorAll('[data-action]');
for (const button of buttons) {
  button.addEventListener('click', async () => {
    buttons.forEach((b) => { b.disabled = true; });
    $('result').textContent = '';
    const status = await send({ type: 'command', action: button.dataset.action }).catch(() => 'error');
    $('result').textContent = RESULT[status] ?? RESULT.error;
    buttons.forEach((b) => { b.disabled = false; });
  });
}

const settings = await loadSettings();
$('code').value = settings.code;
$('server').value = settings.server;
$('enabled').checked = settings.enabled;
showStatus((await chrome.storage.session.get('status')).status);
