# Discord Video Remote

Extensie de Chrome care lasă botul de Discord să pună pauză sau play la videoul din browserul tău. E făcută pentru serile de seriale: unul dă share la ecran, iar ceilalți pot opri filmul din Discord.

Merge pe orice site cu player video obișnuit. Se instalează doar la cel care dă share.

## Instalare

1. Descarcă proiectul (**Code > Download ZIP**) și dezarhivează-l.
2. Deschide `chrome://extensions` și pornește **Developer mode**.
3. Apasă **Load unpacked** și alege folderul `extension`.
4. Scrie `/video connect` în Discord. Botul îți dă un cod.
5. Apasă pe iconița extensiei, pune codul întreg și apasă **Salvează**. Trebuie să apară „Conectat la bot”.

Pașii sunt aceiași și pentru un prieten, pe PC-ul lui. Fiecare își ia codul lui cu `/video connect`.

Botul trebuie să fie pornit, oriunde ar rula. Codul arată de unde te poți conecta:

| Cod | Merge |
| --- | --- |
| `wss://releu#cod` | de pe orice PC, printr-un releu. Extensia îți arată numele releului. Cere cel puțin versiunea 0.2.0; 0.1.0 nu înțelege codul acesta. |
| fără `wss://` | doar de pe PC-ul pe care rulează botul. Dacă i-ai schimbat portul, schimbă adresa la **Avansat**. |

Ca să treci la o versiune nouă, înlocuiește fișierele din folder și apasă butonul de reîncărcare al extensiei în `chrome://extensions`. Doar repornirea browserului nu ajunge. Codul rămâne salvat.

## Folosire

| În Discord | Ce face |
| --- | --- |
| `/video pause` | pune pauză |
| `/video play` | dă play |
| `/video volume` | pune volumul la nivelul cerut, de la 0 la 100. De la 1 în sus pornește și sunetul oprit. Cere versiunea 0.3.0. |
| `/video disconnect` | îți anulează codul. Pentru altul, scrie iar `/video connect`. |

Comenzile merg numai cât timp dai share la ecran pe Discord și doar pentru cei din același canal de voce. Fără share, nimeni nu îți poate opri videoul. Botul vede că dai share, dar nu și ce anume arăți.

Butoanele **Pauză** și **Play** și controlul **Volum** din extensie fac același lucru, chiar și fără bot. Sunt bune de probă.

Comenzile ating doar tabul activ. Un video dintr-un tab din fundal rămâne cum e.

Ca să poți trece pe alt tab în timpul filmului, deschide extensia pe tabul cu filmul și apasă **Controlează tabul acesta**. De atunci, comenzile merg doar pe el, până îl închizi, repornești Chrome sau apeși **Revino la tabul activ**. Folosește butonul și dacă ai Discord deschis tot în Chrome.

Cu mai multe ferestre Chrome, contează tabul activ din fiecare. Dacă rămân mai multe videouri, se schimbă unul singur:

- la pauză, cel care rulează, întâi cel controlat ultima dată, apoi cel cu sunet;
- la play, cel controlat ultima dată, apoi cel din fereastra folosită ultima;
- la volum, cel care rulează, ales ca la pauză. Dacă nu rulează niciunul, cel pe care l-ar porni play.

## Limite

- Face doar pauză, play și volum. Nu derulează și nu schimbă episodul.
- Chrome poate refuza play pe o pagină în care nu ai dat încă niciun click. Pornește videoul o dată cu mouse-ul. La fel, poate refuza să pornească sunetul unui video fără sonor.
- Volumul se schimbă direct pe video, așa că bara de volum a site-ului poate arăta alt nivel. Site-ul îl poate schimba la loc, de exemplu la episodul următor.
- Un cod merge într-un singur browser sau profil Chrome la un moment dat. Rămâne conectat ultimul; în celălalt apare **Folosește aici**, dacă vrei să-l muți înapoi. După o repornire, Chrome se conectează iar singur.
- Codul e ca o parolă: nu îl da altcuiva. Dacă a ajuns la altcineva, anulează-l cu `/video disconnect`.
- Netflix și YouTube nu sunt acoperite de testele automate.

Extensia cere acces la toate site-urile fiindcă playerul poate fi oriunde. Botul primește doar rezultatul comenzii, niciodată titluri sau adrese de pagini. Releul vede numai codul, comanda (pauză, play sau volum) și rezultatul ei.

## Protocol

Prin releu, extensia folosește un WebSocket, descris în [relay/PROTOCOL.md](relay/PROTOCOL.md). Fără releu, vorbește direct cu botul prin HTTP, ca mai jos.

Fiecare cerere are headerul `Authorization: Bearer <cod>`. Adresa implicită este `http://127.0.0.1:8092`.

| Cerere | Răspuns |
| --- | --- |
| `GET /video-remote/poll` | Ține conexiunea cel mult 20 s. `200` cu `{"command":null}` sau `{"command":{"id":"...","action":"pause"}}` (ori `"play"`; `"volume"` are și `"value"`, de la 0 la 100). `401`: cod greșit. `409`: alt browser a preluat codul. |
| `POST /video-remote/result` cu `{"id":"...","status":"..."}` | `204`. Botul așteaptă rezultatul cel mult 5 s. |

| `status` | Înseamnă |
| --- | --- |
| `paused`, `playing` | comanda a mers |
| `already-paused`, `already-playing` | era deja așa |
| `no-video` | nu există niciun video deschis |
| `volume` | volumul s-a schimbat; `value` e nivelul de acum, 0 dacă sunetul e oprit |
| `blocked` | browserul a refuzat play sau sunetul |
| `error` | altă problemă |

## Teste

`test/e2e.mjs` încarcă extensia într-un Chromium adevărat, cu un bot fals, un releu fals și pagini locale. Are nevoie de Node, `ffmpeg`, `@playwright/test` și `ws` și durează cam un minut. Se rulează dintr-un folder în care sunt instalate ultimele două:

```sh
node <calea-spre-proiect>/test/e2e.mjs
```
