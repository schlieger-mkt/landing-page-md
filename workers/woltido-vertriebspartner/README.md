# Worker `woltido-vertriebspartner`

Servíruje LP na `karriere.woltido.de/vertriebspartner/` (HTML z KV) a přijímá přihlášky.

Zdroják workeru dřív nebyl nikde ve verzování – tato kopie je stažená z Cloudflare
(account `Cloudflare@schlieger.cz`, `c8e833267935caf5195bb98bde326ae7`) a upravená.

## Routy

| Cesta | Co dělá |
|---|---|
| `/vertriebspartner/` | HTML z KV `PAGE` (klíč `b64`, gzip+base64), cache 10 min |
| `/vertriebspartner/api/lead` (POST) | mapuje payload z formuláře → `POST {DRAIVE_API_URL}/careers/make-intake` |
| `/vertriebspartner/___seed` | natáhne aktuální b64 z GitHubu, ověří SHA-256, uloží do KV |
| `/vertriebspartner/v2` | preview z KV klíče `b64_v2`, `noindex` |

## Bindings

| Název | Typ | Hodnota |
|---|---|---|
| `PAGE` | KV | `b9a34473eb7c4c86807a00dca8694cf0` |
| `DRAIVE_API_URL` | var | `https://backend-production-4d94f.up.railway.app/api` |
| `DRAIVE_API_KEY` | **secret** | = `MAKE_INTAKE_API_KEY` z Draive backendu (Railway) |

Staré `GATEWAY_URL` / `TENANT_ID` / `GATEWAY_KEY` už se nepoužívají – leady jdou
místo Supabase lead gateway přímo do Draive HR.

## Změna LP

HTML žije v `landing-pages/woltido-vertriebspartner/woltido-page.b64.txt`
(gzip + base64, jeden řádek bez konce řádku). Postup:

1. dekódovat, upravit HTML, znovu zabalit (`gzip -9`, `mtime=0`) a base64
2. přepsat `SEED_SHA` v `src/worker.js` na SHA-256 nového base64 textu
3. commit + push na `main` (odtud čte `SEED_SRC` přes raw.githubusercontent)
4. `npx wrangler deploy`
5. `GET https://karriere.woltido.de/vertriebspartner/___seed` → nahraje HTML do KV

Bez kroku 2 vrátí `___seed` `409 sha mismatch` a v KV zůstane stará verze.

## Mapování formulář → `MakeIntakeDto`

| Draive | Zdroj z LP |
|---|---|
| `fullName` | `vorname` + `nachname` |
| `email`, `phone` | `email`, `telefon` (LP obojí vyžaduje) |
| `position` | konstanta `Woltido Vertriebspartner DE` (id 219) – LP už roli nevybírá |
| `region` | `land` (Bundesland), fallback `Deutschland` (LP ho od 2026-08-14 neposílá) |
| `candidateSource` | `Woltido LP / <utm_source>` |
| `adId` | `utm_content` → `gclid` → `fbclid` |
| `yearsExperience` | odpověď na krok 1 |
| `driversLicense` | odpověď na krok 3 (Gewerbeschein + auto) |
| `note` | všechny 3 otázky s odpověďmi + LinkedIn + talent pool + URL + UTM |
| `raw` | celý payload z LP pro audit |

LP posílá odpovědi jako **indexy** do `optionSteps`, proto jsou texty otázek
duplikované v `QUESTIONS`. Když se otázky na LP změní, změň je i tady.

Od 2026-08-14 je LP jen německá a má 4 kroky (3 otázky + kontakt); zrušený krok
s Bundesland + Wunschrolle znamená, že všichni kandidáti míří na jednu pozici.
Pozice `Woltido Regionální manažer DE` (id 213) v Draive zůstává, jen na ni už
z této LP nevede cesta. Starý payload z cache prohlížeče (`lang: 'cz'`, `role`)
worker ignoruje – otázky i pozice jsou fixní.

`Idempotency-Key` = SHA-256 z `email|phone|position` → dvojklik nebo retry do 24 h
skončí v Draive jako `DUPLICATE` místo druhého kandidáta.

Worker vrací `202` na úspěch – LP na 2xx pushne `jobs_form_sent` do dataLayeru
(kontrakt `gtm-tracking-manual.md` §4).

## Deploy

```bash
cd workers/woltido-vertriebspartner
CLOUDFLARE_ACCOUNT_ID=c8e833267935caf5195bb98bde326ae7 npx wrangler secret put DRAIVE_API_KEY
CLOUDFLARE_ACCOUNT_ID=c8e833267935caf5195bb98bde326ae7 npx wrangler deploy
```

Kandidáti padnou pod ownera z `DEFAULT_OWNER_ID` v Draive backendu (default `1`).
Kontrola po nasazení: `GET {DRAIVE_API_URL}/careers/make-intake/logs` s hlavičkou `X-API-Key`.
