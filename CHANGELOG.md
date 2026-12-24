# Versiuni

Numerele sunt `MAJOR.MINOR.PATCH`: PATCH pentru reparații, MINOR pentru funcții noi, MAJOR pentru schimbări care cer și o versiune nouă de bot. Până la `1.0.0`, extensia nu e încă probată pe site-uri reale. Fiecare versiune are un tag cu același număr.

## 0.4.0 (2026-12-24)

Doar tabul activ.

- Comenzile ating doar tabul activ, nu și videourile din taburile din fundal.
- Butonul „Controlează tabul acesta” fixează un tab, ca să poți trece pe altul în timpul filmului.
- Dacă același cod e folosit în două browsere sau profiluri Chrome, rămâne conectat ultimul. Celălalt se oprește și arată butonul „Folosește aici”. Înainte își luau conexiunea unul altuia la nesfârșit.
- Neprobat încă: Netflix și YouTube.

## 0.3.0 (2026-12-24)

Volum din Discord.

- `/video volume` pune volumul videoului la un nivel de la 0 la 100. Cere și un bot actualizat.
- Extensia are un control de volum, bun și de probă fără bot.
- Neprobat încă: Netflix și YouTube.

## 0.2.0 (2026-12-24)

Merge și de pe PC-ul unui prieten.

- Extensia se poate conecta la bot printr-un releu, cu un cod de forma `wss://releu#cod`. Versiunea 0.1.0 nu înțelege codul acesta.
- Codurile simple merg ca înainte, pe PC-ul pe care rulează botul. Ce era salvat rămâne salvat.
- Extensia arată numele releului și spune ce nu merge: codul, botul sau releul.
- Codul se poate lipi cu tot cu spațiile și apostrofurile din Discord.
- Neprobat încă: Netflix și YouTube.

## 0.1.0 (2026-12-23)

Prima versiune.

- Pauză și play din Discord, cu `/video pause` și `/video play`.
- Găsește videoul pe orice site, inclusiv în iframe, și schimbă unul singur.
- Se conectează la bot cu codul din `/video connect` și revine singură dacă botul repornește.
- Butoane de probă în extensie, care merg și fără bot.
- Neprobat încă: Netflix și YouTube.
