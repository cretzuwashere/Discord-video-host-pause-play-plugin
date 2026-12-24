# Protocolul releului

Releul leagă botul de extensiile de pe alte calculatoare. Botul și extensiile se conectează la el prin WebSocket. Releul nu decide nimic: botul verifică fiecare cod.

Mesajele sunt text JSON, de cel mult 1024 de octeți, cu excepția `ping` și `pong`, care sunt text simplu.

## Șirul de conectare

`/video connect` dă `wss://<releu>#<cod>`, de exemplu `wss://video-remote.exemplu.workers.dev#v1.1001.2001.<semnătură>`. Un cod simplu, fără `#`, înseamnă conexiune directă la botul de pe același calculator, prin HTTP, ca în versiunea 0.1.0. `ws://` e permis numai pentru `127.0.0.1` și `localhost`, la teste.

## Conectare

| Cine | Cerere | Autentificare |
| --- | --- | --- |
| Botul | `GET /bot`, upgrade la WebSocket | headerul `Authorization: Bearer <RELAY_SECRET>` |
| Extensia | `GET /host`, upgrade la WebSocket | subprotocoalele `dvr1` și `<cod>`; releul răspunde cu `dvr1` |

Codul nu apare niciodată în adresă și nu se scrie în loguri. Releul refuză înainte de upgrade: `401` secret greșit, `403` `Origin` de tip `http(s)`, `400` cod cu formă greșită sau lipsă, `426` fără upgrade, `404` altă rută. `GET /health` răspunde `200` cu `ok`.

Forma unui cod: `^v1\.\d{1,20}\.\d{1,20}\.[\w-]{43}$`.

## Mesaje între releu și bot

| Direcție | Mesaj | Înseamnă |
| --- | --- | --- |
| releu → bot | `{"t":"open","conn":"<id>","code":"<cod>"}` | s-a conectat o extensie |
| bot → releu | `{"t":"accept","conn":"<id>"}` | cod bun |
| bot → releu | `{"t":"close","conn":"<id>","code":4401}` | închide extensia cu acest cod de închidere |
| bot → releu | `{"t":"command","conn":"<id>","id":"<uuid>","action":"pause"}` | comandă (`pause` sau `play`) |
| releu → bot | `{"t":"result","conn":"<id>","id":"<uuid>","status":"paused"}` | rezultatul comenzii |
| releu → bot | `{"t":"closed","conn":"<id>"}` | extensia s-a deconectat |

## Mesaje între releu și extensie

| Direcție | Mesaj |
| --- | --- |
| releu → extensie | `{"t":"ready"}` după `accept` |
| releu → extensie | `{"t":"command","id":"<uuid>","action":"pause"}` |
| extensie → releu | `{"t":"result","id":"<uuid>","status":"paused"}` |

Valorile pentru `status` sunt cele din README. Înainte de `accept`, extensia nu primește nimic, iar mesajele ei sunt ignorate.

### Volum (de la versiunea 0.3.0 a extensiei)

- Comanda are în plus un nivel: `{"t":"command", ..., "action":"volume","value":30}`. `value` este un număr întreg de la 0 la 100 și apare numai la `volume`, unde e obligatoriu.
- Rezultatul are `"status":"volume"` și același câmp `value`, cu nivelul de după schimbare. `no-video`, `blocked` și `error` rămân valabile, fără `value`.
- Releul le acceptă de la prima lui versiune.

## Coduri de închidere

| Cod | Înseamnă | Ce face extensia |
| --- | --- | --- |
| `4401` | cod greșit sau anulat | se oprește și cere alt cod |
| `4409` | alt browser a preluat codul (la bot: s-a conectat alt bot) | se oprește până când omul apasă „Folosește aici” (înainte de 0.4.0: reîncearcă după 5 s) |
| `4503` | botul nu e conectat la releu | reîncearcă, tot mai rar |
| `4429` | prea multe conexiuni | reîncearcă, tot mai rar |
| `4400` | mesaj greșit sau prea mare | reîncearcă, tot mai rar |

## Reguli

- Botul și extensia trimit un `ping` imediat după conectare, apoi la 20 s. Releul răspunde `pong` fără să se trezească. Fără `pong` în 10 s, conexiunea e considerată moartă.
- Un refuz înainte de conectare (400, 401, 403, 404) arată în extensie la fel ca un releu oprit: browserul nu îi spune motivul.
- O extensie neacceptată în 10 s e închisă cu `4503`.
- Când botul se deconectează, releul închide toate extensiile cu `4503`. Un bot nou îl închide pe cel vechi cu `4409`, la fel și extensiile lui cu `4503`.
- Cel mult 50 de extensii conectate deodată.
- Pauza între reîncercări crește de la 5 s la cel mult 60 s, cu o mică variație la întâmplare, și revine la 5 s după o conectare reușită.
