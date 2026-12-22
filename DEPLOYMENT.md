# Nasazení a provoz

Fakturomat běží na Cloudflare Workers, používá D1 pro všechna databázová data
včetně Better Auth a privátní R2 pro PDF, loga a přílohy. Kompletní první
nasazení, přenos PostgreSQL dat a přepnutí domény popisuje
[CLOUDFLARE_MIGRATION.md](CLOUDFLARE_MIGRATION.md).

## Automatické nasazení z GitHubu

Workflow [CI and deploy](.github/workflows/deploy.yml) spouští stejné kontroly
při otevření, znovuotevření a aktualizaci pull requestu i při každém pushi do
`main`. Po úspěšných kontrolách na `main` následuje nasazení do produkce. Ruční
nasazení lze spustit přes GitHub → Actions → CI and deploy → Run workflow
výběrem větve `main`.

### Jednorázové nastavení

1. V Cloudflare vytvořte API token ze šablony **Edit Cloudflare Workers**.
   Omezte jej na účet, ve kterém je Worker `fakturomat`, a ověřte oprávnění
   **Account → Workers Scripts → Edit**, **Account → D1 → Edit** a **Account →
   Workers R2 Storage → Edit**. Ponechte potřebná oprávnění šablony pro čtení
   účtu. Doménu připojte předem ručně; workflow DNS ani routy nezakládá.
   [Oficiální postup Cloudflare](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/).
2. Zkopírujte Cloudflare **Account ID** z přehledu účtu. Není to Zone ID ani D1
   ID.
3. V
   [nastavení environments repozitáře](https://github.com/czmavi/fakturomat/settings/environments)
   vytvořte environment `production`. Přidejte dvě **Environment secrets**:

   | Název                   | Hodnota               |
   | ----------------------- | --------------------- |
   | `CLOUDFLARE_API_TOKEN`  | API token z kroku 1   |
   | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID |

   Povolte nasazování pouze z větve `main`. Pro plně automatický deploy
   nezapínejte required reviewers ani čekací dobu. Repository secrets stejného
   jména lze použít také, pokud environments váš GitHub plán nepodporuje.
4. Ve `wrangler.jsonc` musí být správná produkční D1 pod bindingem `DB`, R2
   buckety `DOCUMENTS` a `FILES`, `APP_ENV=production` a
   `BETTER_AUTH_URL=https://fakturomat.caretsix.com`. Prostředky musí již
   existovat. Doména musí být připojena k Workeru a veřejný `/health` dostupný
   bez Access přihlášení či challenge, viz níže.
5. U Workeru jednorázově nastavte `BETTER_AUTH_SECRET`,
   `BANK_CREDENTIALS_ENCRYPTION_KEY` a případně `OPENAI_API_KEY` pomocí
   `wrangler secret put` nebo v Cloudflare dashboardu. Existující hodnoty
   ponechte. Workflow je nevytváří ani neobnovuje; `.dev.vars` se do GitHubu
   neposílá. Testovací uživatel se vytváří pouze jednou podle předchozího
   postupu, nikoli při každém deployi.
6. Pokud už máte zapnuté automatické nasazování přes Cloudflare Workers Builds,
   vypněte je pro tento Worker, aby jeden push nespouštěl dvě nasazení.
7. Commitněte a pushněte změny do `main` (nebo je mergněte přes pull request).
   Průběh sledujte v
   [GitHub Actions](https://github.com/czmavi/fakturomat/actions).

### Kontroly a nasazení

Workflow nainstaluje Deno 2.9.7 a závislosti podle lockfile, spustí formátování,
lint, typy a všechny testy, sestaví aplikaci a ověří ji v izolovaném workerd.
Tím běh pro pull request končí. Na `main` si krok nasazení převezme otestovaný
build, s produkčním tokenem aplikuje dosud neprovedené D1 migrace a nasadí
Worker z `_fresh/server/wrangler.json`. Nakonec až šestkrát ověří veřejný
`/health`: HTTP 200, správný JSON, no-store, bez redirectu či cookies. Kontrola
dostupnosti sama nepotvrzuje, kterou verzi kódu obsluhuje doména.

Nasazení se nepřekrývají a nový push nepřeruší probíhající migraci. Chyba
kontrol nebo migrace zastaví deploy. Chyba healthchecku označí workflow jako
neúspěšné, ale již nasazený Worker ani migrace se automaticky nevracejí zpět. D1
migrace proto pište zpětně kompatibilně se stávající verzí aplikace. Workflow
neprovádí import PostgreSQL, reset databáze ani opakované vytváření uživatelů.

### Přihlášení přes CaretSix SSO

Registrace veřejného klienta `fakturomat` u issueru `https://sso.caretsix.com`
musí povolovat přesně `https://fakturomat.caretsix.com/auth/callback` a PKCE
S256. Worker potřebuje odchozí HTTPS spojení k issueru pro výměnu kódu, veřejné
podpisové klíče, obnovu tokenů a kontrolu `/api/me/role`. Pro šifrování tokenů v
D1 používá stávající `BETTER_AUTH_SECRET`. Migraci `0008_caretsix_sso.sql`
aplikujte před nasazením Workeru. Produkční workflow ji provede automaticky.

Uživatel se shodným místním e-mailem při prvním propojení ověří místní heslo a
znovu potvrdí SSO přihlášení. Nově vytvořeným účtům přiřaďte potřebná členství v
organizacích ve správě uživatelů.

### Automatické slučování Dependabot PR

Workflow `Merge Dependabot updates` automaticky sloučí do `main` PR s jedním
podepsaným commitem od Dependabotu, pokud všechny změny závislostí označil jako
minor nebo patch a prošly kontroly včetně testů a sestavení ve Workers runtime.
U skupinových PR se pravidlo vztahuje na každý balíček. Změny hlavní verze a
aktualizace bez určeného typu vyžadují ruční posouzení. Automatické sloučení
pozastaví také štítek `compatibility-issue`, konflikt nebo požadovaná revize.

Po sloučení pomocí vestavěného `GITHUB_TOKEN` spustí workflow na větvi `main`
produkční CI přes `workflow_dispatch`. Pokud tento krok selže, lze v GitHub
Actions zopakovat neúspěšný job. Je-li nastavený repository secret
`DEPENDABOT_MERGE_TOKEN`, použije se pro sloučení a produkční CI spustí běžný
push. Pro tento volitelný fine-grained PAT stačí oprávnění **Contents: Read and
write** k tomuto repozitáři. Pro změny v `.github/workflows` potřebuje také
**Workflows: Read and write**.

## Běžný release

1. Ověřte `deno task check`, `deno task test` a `deno task test:startup`.
2. Zkontrolujte cílovou Cloudflare konfiguraci, D1 ID, bucket bindingy a veřejný
   `BETTER_AUTH_URL`. Staging a produkce musí mít oddělené prostředky.
3. Zazálohujte D1 a R2, uchovejte bankovní šifrovací klíč a auth secret.
4. Nové D1 migrace aplikujte pomocí `deno task migrate`. Při prvním importu
   PostgreSQL použijte místo toho samostatný postup v migračním návodu.
5. Spusťte `deno task deploy`. Pro produkční HTTPS nastavte
   `APP_ENV=production`.
6. Ověřte login, organizace, vystavení a stažení PDF, přílohy a bankovní import.

Migrace jsou v `migrations/d1/`. PostgreSQL migrace v kořeni `migrations/` jsou
pouze historické a nejsou součástí nového releasu.

## Konfigurace

Bindingy `DB`, `DOCUMENTS` a `FILES` jsou povinné. Tajemství jsou
`BETTER_AUTH_SECRET`, `BANK_CREDENTIALS_ENCRYPTION_KEY` a případně
`OPENAI_API_KEY`. `OPENAI_EXPENSE_MODEL` je volitelná běžná proměnná. AWS
credentials, PostgreSQL URL ani lokální storage cesty se v runtime nepoužívají.

Při lokálním vývoji používejte `.dev.vars`, nikoli původní `.env`. Pro čistou
instalaci spusťte `deno task migrate:local`, vygenerujte SQL uživatele pomocí
`deno task user:create --output /tmp/fakturomat-user.sql` a importujte je přes
Wrangler D1 execute. Potom spusťte `deno task dev`.

## Monitoring a obnova

Sledujte Worker chyby a CPU, D1 chyby a konflikty transakcí, selhání R2 a stáří
posledního bankovního importu. Podepsané bankovní tokeny, credentials, SQL
exporty ani obsah dokladů nepatří do logů. Chráněné odpovědi necachujte.

Při vyčerpání pěti pokusů o zápis při souběžných změnách se operace ukončí bez
částečného DB zápisu. Velké importy sledujte vůči limitům D1/Workers. Neúspěšné
vystavení po uploadu může zanechat R2 objekt bez DB reference; čistěte jej až po
kontrole proti DB a s ochrannou lhůtou pro běžící operace.

Zálohujte D1 a oba R2 buckety společně a testujte obnovu. Využívejte D1 Time
Travel jako doplněk záloh. Worker rollback nevrací změny databáze ani R2. Po
přijetí nových dat v D1 nelze bezpečně přepnout zpět na starou PostgreSQL bez
zpětného přenosu těchto dat.

Lokální `deno task dev` nejprve vytvoří build a spustí jej ve Wrangleru na portu
5173 se skutečnými lokálními D1/R2 bindingy. Po změně zdrojů příkaz spusťte
znovu; automatické HMR nyní není zapnuté kvůli nekompatibilitě vývojových
runnerů Fresh a Cloudflare Vite pluginu. `deno task start` spustí již existující
build.

## CaretSix Control healthcheck

Veřejný `GET https://fakturomat.caretsix.com/health` vrací přímo JSON
`{"status":"ok"}` s HTTP 200, nebo `{"status":"error"}` s HTTP 503. Obě odpovědi
mají `Content-Type: application/json` a `Cache-Control: no-store`. Endpoint
nevyžaduje přihlášení ani token, nenačítá session a nevytváří cookies. Výjimka z
načítání autentizace platí pouze pro metodu GET a přesnou cestu `/health`.

Každý požadavek čte jediný záznam `_write_epoch` v D1 (ověří i inicializaci
schématu) a souběžně provádí R2 HEAD pro klíč `__health_probe__` v bucketech
DOCUMENTS a FILES. Objekt nemusí existovat; chybějící objekt je zdravý výsledek.
Kontroly nic nezapisují, nestahují soubory, negenerují PDF a nevolají banku ani
OpenAI. Společný limit odpovědi je 5 sekund. Při jeho vypršení vrátí Worker
HTTP 503. D1 a R2 mohou rozběhnuté operace dokončit na pozadí. Kontrola čtení
nepotvrzuje schopnost zapisovat. Při selhání Worker loguje důvod (`timeout` nebo
`dependency_error`), uplynulý čas a stav každého bindingu (`pending`, `ok`,
`error`), bez původních chybových zpráv či citlivých údajů. Pro externí monitor
doporučujeme timeout 10 sekund.

V **Fakturomat → Traces** otevřete serverový span `GET /health`. Atribut
`health.result` má hodnotu `ok`, `timeout` nebo `dependency_error`. Pro každý
binding (`db`, `documents`, `files`) najdete stav a dobu měření, například
`health.documents.status` a `health.documents.duration_ms`. Při timeoutu
označuje `pending` kontrolu, která do společného limitu nedoběhla. Při
`dependency_error` označuje `error` selhávající kontrolu. Souběžné kontroly
mohou být při vrácení odpovědi ještě `pending` a jejich doba měření končí v
okamžiku odpovědi. Stav `not_started` označuje kontrolu, která se vůbec
nespustila.

`health.db.duration_ms` měří celé volání D1 z pohledu Workeru. Když D1 vrátí
metadata, `health.db.sql_duration_ms` udává čas samotného SQL včetně zlomků
milisekundy, `health.db.total_attempts` počet pokusů včetně prvního a
`health.db.served_by_colo` kód datacentra, které dotaz zpracovalo.

Pokud je D1 při timeoutu stále ve stavu `pending`, Worker přes `ctx.waitUntil()`
sleduje původní dotaz dalších nejvýše 25 sekund. Ve stejné trace pak najdete
podřízený span `health.db.after_timeout` s celkovou dobou od zahájení dotazu,
dostupnými metadaty a výsledkem `ok` nebo `error`. Stav `pending` v tomto spanu
znamená, že dotaz nedoběhl ani v prodlouženém intervalu. Původní HTTP span
zachycuje stav při vrácení 503.

Nasazení: `deno task deploy`; nejsou potřeba nové secrets ani DB migrace. V
CaretSix Control nastavte výše uvedenou HTTPS URL, metodu GET a očekávaný
status 200. Ověřte bez cookies a bez následování přesměrování:

```sh
curl -i --max-time 10 https://fakturomat.caretsix.com/health
```

Pokud je před aplikací Cloudflare Access, přidejte veřejnou výjimku pouze pro
host `fakturomat.caretsix.com` a přesnou cestu `/health` (ne `/health/*` ani
celý web). Stejně úzce případně upravte WAF/challenge a redirect pravidla. V
Cache Rules zajistěte pro tento host a přesnou cestu bypass cache, pokud
existuje pravidlo přepisující origin Cache-Control. Kód tyto vnější ochrany ani
pravidla nemění. Lokální test ve workerd ověřuje routing, zdravý a chybový stav
i ochranu ostatních cest; nenahrazuje ověření na produkční doméně po nasazení.

## Nasazení správy uživatelů

Před nasazením buildu se správou uživatelů aplikujte D1 migraci
`0004_user_management.sql`. Určený správce je existující aktivní účet
`mail@martinvich.net`; migrace nikoho dalšího nepovyšuje. Před nasazením ověřte,
že účet existuje a po migraci má `is_admin = 1`. Přístup k současným i novým
organizacím zajišťují členství a databázové triggery. Nové běžné účty mají
výchozí `is_admin = 0` a zakládají se přes `/users`.

## CaretSix Control: příjem traces

Produkční backend je Cloudflare Worker (`server.js` → Fresh); Deno slouží pro
vývoj a build. Ve Workeru se export dokončuje přes `ctx.waitUntil()`. Chybějící
secret vypne pouze serverové traces. Worker exportuje jeden HTTP span na
požadavek ve formátu OTLP/HTTP JSON a při timeoutu s rozběhnutým dotazem D1
navíc podřízený span popsaný výše. Statické soubory vydané přímo Cloudflare
Assets tímto vstupem neprocházejí. Span obsahuje metodu, stav a trvání; při
výjimce event bez původní zprávy či stacku. U rozpoznaných tras obsahuje název
spanu metodu a šablonu Fresh (`http.route`). V atributu `url.full` je origin a
tato šablona. Jen při selhání se přidá atribut `url.path`. U serverových
požadavků s HTTP 4xx, 5xx nebo výjimkou obsahuje skutečnou cestu požadavku
včetně hodnot parametrů v cestě. U selhaných prohlížečových operací a výjimek
obsahuje cestu otevřené stránky. Oba zdroje ukládají prvních 8 192 znaků cesty a
vynechávají query, fragment, těla a hlavičky. Export ze serveru se neopakuje, má
timeout 3 s; lokální limit je 2 000 spanů/min na izolát, společný limit napříč
izoláty vynucuje Control (429).

Pokud Fresh nenajde odpovídající trasu a vrátí HTTP 404, span si zachová
`url.path` i HTTP stav. Do Controlu se odešle se stavem `UNSET` bez události
`exception`. Zůstane v běžné historii 24 hodin a nespustí upozornění na Slacku.
HTTP 404 na rozpoznané trase (například chybějící doklad) se dál hlásí jako
chyba, stejně jako ostatní HTTP 4xx a 5xx.

1. V CaretSix Control otevřete **Fakturomat → Traces**. Použijte serverový klíč
   této aplikace; pokud ho nemá, vygenerujte ho. Rotace zneplatní starý klíč.
2. V Cloudflare otevřete **Workers & Pages → fakturomat → Settings → Variables
   and Secrets → Add**, typ **Secret**, název `CONTROL_TELEMETRY_API_KEY`,
   hodnota je samotný klíč bez prefixu Bearer. Uložte pro produkční Worker. Klíč
   nepatří do Vite proměnných, repozitáře ani klientského buildu.
3. V Controlu nastavte produkční URL aplikace na
   `https://fakturomat.caretsix.com` a v **Traces** zapněte **Enable browser
   ingestion**. Sběr z prohlížeče používá přesný origin, nikoli klíč. Na
   hostingu Controlu musí být veřejně dostupné cesty `/telemetry/browser-v1.js`
   a `/v1/traces` (včetně preflight).
4. Po nasazení otevřete veřejný `/health` a poté ve formuláři kontaktu použijte
   **Načíst údaje z ARES podle IČO**. V **Traces** zkontrolujte zdroj server a
   službu `fakturomat` (GET, HTTP 200) a samostatný zdroj browser, službu
   `fakturomat-browser`, span `contact.ares.lookup`. V nástrojích prohlížeče
   ověřte úspěšné načtení skriptu a OTLP POST bez Authorization.

Lokální integrační test `deno task test:startup` používá syntetický klíč,
workerd a mock exportér; nepotřebuje přístup do Controlu. Pro volitelný test v
Chromiu nejprve připravte produkční build a jednorázový soubor stránky:

```sh
deno task build
deno run -A scripts/check_worker_startup.ts --browser-fixture /tmp/fakturomat-telemetry-fixture.json
node scripts/check_browser_telemetry.mjs /tmp/fakturomat-telemetry-fixture.json ../caretsix-control/static/telemetry/browser-v1.js
```

Poslední příkaz používá Playwright s Chromiem. Při instalaci mimo projekt lze
nastavit `PLAYWRIGHT_MODULE` na jeho `index.mjs` a `CHROMIUM_PATH` na binárku.
Test používá skutečný SDK skript z checkoutu Controlu, všechny HTTP požadavky
zachytí lokální mock. Fixture obsahuje jen syntetický formulář a nesmí předem
existovat.
