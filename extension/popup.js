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
  blocked: 'Browserul a refuzat. Dă întâi un click pe pagina cu videoul.',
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

const controls = document.querySelectorAll('[data-action], #volume');
async function tryOut(command) {
  controls.forEach((control) => { control.disabled = true; });
  $('result').textContent = '';
  const { status, value } = await send({ type: 'command', ...command }).catch(() => ({}));
  $('result').textContent = status === 'volume' ? `Volumul e la ${value}%.` : RESULT[status] ?? RESULT.error;
  controls.forEach((control) => { control.disabled = false; });
}
for (const button of document.querySelectorAll('[data-action]')) {
  button.addEventListener('click', () => tryOut({ action: button.dataset.action }));
}
$('volume').addEventListener('change', () => tryOut({ action: 'volume', value: $('volume').valueAsNumber }));

const settings = await loadSettings();
$('code').value = settings.code;
$('server').value = settings.server;
$('enabled').checked = settings.enabled;
showRelay();
showStatus((await chrome.storage.session.get('status')).status);
