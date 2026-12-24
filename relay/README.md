# Releul

Un program mic care rulează la Cloudflare, în planul gratuit. Botul și extensiile prietenilor se conectează la el, așa că nu trebuie deschis niciun port în router. Releul doar duce mesajele dintr-o parte în alta; codurile le verifică botul. Regulile sunt în [PROTOCOL.md](PROTOCOL.md).

Ai nevoie de Node 22.19 sau mai nou. Comenzile se dau din folderul `relay`, după un `npm ci`.

## Teste

```sh
npm test
```

Pornesc releul pe calculatorul tău și durează cam 20 de secunde. Nu au nevoie de cont Cloudflare.

Ca să-l pornești local, pune un secret de probă, de cel puțin 32 de caractere, în fișierul `.dev.vars` (nu ajunge pe GitHub):

```
RELAY_SECRET=un-secret-doar-pentru-teste-0123456789
```

Apoi `npm run dev`. Releul răspunde la `ws://127.0.0.1:8787`.

## Publicare

1. Fă un secret lung și păstrează-l: același trebuie pus și la bot.

   ```sh
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ```

2. Publică:

   ```sh
   npx wrangler login
   npx wrangler secret put RELAY_SECRET
   npx wrangler deploy
   ```

   A doua comandă cere secretul. Dacă întreabă prima dată dacă să creeze Worker-ul, răspunde da.

3. Ultima comandă afișează adresa, de forma `https://video-remote.<numele-tău>.workers.dev`. Deschide `/health` la adresa asta: trebuie să apară `ok`.

Ca să schimbi secretul, repetă `secret put` și pune-l pe cel nou și la bot.

## Bine de știut

- Cine are secretul poate da comenzi extensiilor conectate. Nu îl pune în cod, în mesaje sau în capturi de ecran.
- Releul nu păstrează loguri. `npx wrangler tail` arată cererile pe loc, cu tot cu codurile extensiilor: nu trimite nimănui ce afișează.
- Planul gratuit are o limită zilnică de cereri. Dacă se termină, releul nu mai merge până a doua zi (00:00 UTC), dar nu costă nimic.
