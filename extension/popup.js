import { cleanServer, loadSettings, parseCode } from './settings.js';

const STATUS = {
  connected: ['Conectat la bot', 'ok'],
  connecting: ['Se conectează…', ''],
  offline: ['Botul nu răspunde', 'bad'],
  'bad-code': ['Cod greșit sau anulat. Ia altul cu /video connect', 'bad'],
  'bot-offline': ['Botul nu e conectat la releu', 'bad'],
  'relay-offline': ['Releul nu răspunde', 'bad'],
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

// Shows whom a relay string trusts. The address under "Avansat" is only for plain codes.
function showRelay() {
  const { host } = parseCode($('code').value);
  $('relay').hidden = !host;
  $('relay').querySelector('strong').textContent = host ?? '';
  $('advanced').hidden = Boolean(host);
}
$('code').addEventListener('input', showRelay);
$('form').addEventListener('input', () => { $('saved').textContent = ''; });

$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const { text, relay, error } = parseCode($('code').value);
  const server = cleanServer($('server').value);
  if (error) {
    $('saved').textContent = error;
    return;
  }
  if (!relay && !server) {
    $('saved').textContent = 'Adresa trebuie să înceapă cu http:// sau https://';
    return;
  }
  $('code').value = text;
  if (!relay) $('server').value = server;
  await send({ type: 'save', changes: relay ? { code: text } : { code: text, server } });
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
showRelay();
showStatus((await chrome.storage.session.get('status')).status);
