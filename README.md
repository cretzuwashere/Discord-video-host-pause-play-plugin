# Discord Video Remote

Extensie de Chrome care lasă botul de Discord să pună pauză sau play la videoul din browserul tău. E făcută pentru serile de seriale: unul dă share la ecran, iar ceilalți pot opri filmul din Discord.

Merge pe orice site cu player video obișnuit. Se instalează doar la cel care dă share.

## Instalare

1. Descarcă proiectul (**Code > Download ZIP**) și dezarhivează-l.
2. Deschide `chrome://extensions` și pornește **Developer mode**.
3. Apasă **Load unpacked** și alege folderul `extension`.
4. Scrie `/video connect` în Discord. Botul îți dă un cod.
5. Apasă pe iconița extensiei, pune codul și apasă **Salvează**. Trebuie să apară „Conectat la bot”.

Botul trebuie să ruleze pe același PC cu browserul: din motive de siguranță, acceptă doar conexiuni locale. Dacă i-ai schimbat portul, schimbă adresa la **Avansat**.

## Folosire

| În Discord | Ce face |
| --- | --- |
| `/video pause` | pune pauză |
| `/video play` | dă play |

Comenzile merg numai cât timp dai share la ecran pe Discord și doar pentru cei din același canal de voce. Fără share, nimeni nu îți poate opri videoul. Botul vede că dai share, dar nu și ce anume arăți.

Butoanele **Pauză** și **Play** din extensie fac același lucru, chiar și fără bot. Sunt bune de probă.

Dacă sunt mai multe videouri deschise, se schimbă unul singur:

- la pauză, cel care rulează, întâi cel controlat ultima dată, apoi cel cu sunet;
- la play, cel oprit ultima dată, apoi cel din tabul activ.

## Limite

- Face doar pauză și play. Nu derulează și nu schimbă episodul.
- Chrome poate refuza play pe o pagină în care nu ai dat încă niciun click. Pornește videoul o dată cu mouse-ul.
- Folosește codul într-un singur browser. Două browsere cu același cod își iau conexiunea unul altuia.
- Codul e ca o parolă: nu îl da altcuiva.
- Netflix și YouTube nu sunt acoperite de testele automate.

Extensia cere acces la toate site-urile fiindcă playerul poate fi oriunde. Botul primește doar rezultatul comenzii, niciodată titluri sau adrese de pagini.

## Protocol

Fiecare cerere are headerul `Authorization: Bearer <cod>`. Adresa implicită este `http://127.0.0.1:8092`.

| Cerere | Răspuns |
| --- | --- |
| `GET /video-remote/poll` | Ține conexiunea cel mult 20 s. `200` cu `{"command":null}` sau `{"command":{"id":"...","action":"pause"}}` (ori `"play"`). `401`: cod greșit. `409`: alt browser a preluat codul. |
| `POST /video-remote/result` cu `{"id":"...","status":"..."}` | `204`. Botul așteaptă rezultatul cel mult 5 s. |

| `status` | Înseamnă |
| --- | --- |
| `paused`, `playing` | comanda a mers |
| `already-paused`, `already-playing` | era deja așa |
| `no-video` | nu există niciun video deschis |
| `blocked` | browserul a refuzat play |
| `error` | altă problemă |

## Teste

`test/e2e.mjs` încarcă extensia într-un Chromium adevărat, cu un bot fals și pagini locale. Are nevoie de Node, `ffmpeg` și `@playwright/test` și durează cam un minut. Se rulează dintr-un folder în care este instalat `@playwright/test`:

```sh
node <calea-spre-proiect>/test/e2e.mjs
```
