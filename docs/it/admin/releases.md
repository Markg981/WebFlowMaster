# Release riproducibili

Il workflow di rilascio costruisce tre immagini: API, worker e agente locale. Registra commit,
dipendenze bloccate, digest delle basi, impronte SQL delle migrazioni, SBOM, rapporti di vulnerabilità
e digest del registry, poi firma per digest ogni immagine pubblicata con Sigstore cosign e ne attesta
SBOM e provenienza. L'installazione usa questi digest senza ricompilare il codice o seguire tag
mobili. Il primo target verificabile è **Linux amd64**.

## Input e contratto di riproducibilità

`Dockerfile`, `Dockerfile.worker` e `Dockerfile.agent` fissano la base Playwright con versione **e
digest SHA-256**, coerenti con il lockfile npm principale. Le dipendenze usano `npm ci`.
Lighthouse ha un lockfile separato in `deployment/lighthouse`: non viene più installato globalmente
risolvendo nuovamente le dipendenze. L'agente copia l'albero di produzione costruito dal lockfile
principale. Questo aumenta il numero di dipendenze presenti; SBOM e scansione le comprendono.
L'argomento `PLAYWRIGHT_VERSION` serve soltanto alla fixture di collaudo della versione incompatibile:
il workflow di rilascio non lo passa.

`deployment/releases/toolchain.json` fissa Buildx, BuildKit e Trivy. Le action sono fissate per commit.
`SOURCE_DATE_EPOCH` deriva dalla data del commit; l'esportatore normalizza i timestamp dei file.
Per ciascun ruolo vengono eseguite due build senza cache, con stessi input, piattaforma e argomenti.
Devono coincidere i digest della configurazione Docker, che comprendono gli identificatori del
contenuto dei layer non compressi. Questo è il contratto controllato: non promette tar esterni
identici byte per byte o database degli advisory identici in giorni diversi. I registry dei pacchetti
devono restare disponibili; un pacchetto mancante causa errore, senza sostituirlo con altre versioni.

Le build rimuovono log/cache npm e cache bytecode Node nello stesso layer che li genera: la pulizia in un layer successivo non renderebbe riproducibili quelli precedenti.

Il processo gira come `pwuser`. Lo smoke test nel container scrive nelle directory operative,
verifica la CLI Lighthouse su API/worker e avvia Chromium reale. I bind mount e i volumi nominati esistenti devono
essere scrivibili dall'UID numerico dell'utente: verificarlo con
`docker run --rm --entrypoint id IMAGE` e adeguare solo le directory degli artefatti interessate.
I nuovi volumi nominati ereditano i permessi dell'immagine. Il collaudo completo con autenticazione
resta un'attività distinta, descritta nella [guida ai test](./test-lab).

## Candidati, scansioni e pubblicazione

Le PR che modificano packaging o input applicativi e le esecuzioni manuali costruiscono candidati,
senza permesso di scrittura sul registry. Il push di `vX.Y.Z`, anche prerelease SemVer valida,
abilita la pubblicazione soltanto quando:

- Il tag coincide con la versione di `package.json` e `package-lock.json`. `package.json` è l'unica
  fonte di verità; `appVersion` di `Chart.yaml` Helm (tag immagine predefinito) e `AGENT_VERSION` in
  `scripts/wfm-agent.ts` sono copie, aggiornate con `node scripts/release/sync-version.mjs` e
  verificate dagli input di rilascio e da un test in CI.
- Il commit appartiene a `origin/main`.
- Gli ultimi controlli GitHub Actions `static-checks`, `server-tests`, `client-tests`, `collaudo`,
  `build`, `network-on-guarded-installation`, `ui-on-real-installation` e `rls-on-real-postgres`
  sono riusciti sullo stesso commit.
- Le scansioni delle tre immagini non contengono HIGH o CRITICAL, compresi quelli senza fix.
  I rilievi dei lockfile devono essere risolti o soddisfare l’esatta eccezione sorgenti approvata sotto.
  Rapporti mancanti/malformati, copertura sorgenti incompleta o errori scanner bloccano il rilascio.
- Smoke test e due build indipendenti riescono per ogni ruolo.

Trivy produce una SBOM CycloneDX JSON e un rapporto JSON completo per ogni immagine. Sono
conservati anche versione dello scanner e metadati del database utilizzato. I rapporti mantengono
i rilievi di gravità inferiore per la valutazione. Non si usano ignore generici o flag
`ignore-unfixed`, e non è accettata alcuna eccezione: quella temporanea per i sorgenti su
braces è stata chiusa a ottobre 2026 (vedi sotto). I rilievi bloccanti richiedono aggiornamento
compatibile fissato, revisione e nuove scansioni.
Errori dello scanner o nel download del database fermano la pubblicazione. Nuovi advisory possono
cambiare l'idoneità di un'immagine anche quando il suo contenuto non cambia.

Il workflow promuove **l'archivio scansionato**, verifica SHA-256 e configurazione caricata, e
pubblica `ghcr.io/OWNER/REPOSITORY-api`, `-worker`, `-agent` con tag versione e commit completo.
Rifiuta di sovrascrivere un tag con contenuto diverso e controlla che entrambi i tag abbiano lo
stesso digest. Non scrive `latest`. La promozione dei tre ruoli non è una transazione: un errore
può lasciare solo alcune immagini verificate. Ripetere sullo stesso tag per riutilizzare il contenuto
coincidente; installare soltanto quando esiste il manifest completo.

Ogni digest pubblicato viene poi firmato e attestato come descritto in
[Verifica di una release](#verifica-di-una-release); il job di promozione verifica la propria firma e
le attestazioni prima di consegnare i riferimenti al manifest, che senza di esse fallisce.

Una **release GitHub draft** raccoglie `release-manifest.json`, `release.env`, rapporti sorgente e
SBOM/rapporto/metadati scanner e predicato di provenienza di ogni immagine. Revisionarla prima di
pubblicarla. Le riesecuzioni
non modificano release GitHub già pubblicate. Le evidenze dei candidati durano 30 giorni; gli
archivi immagine 7 giorni. Scaricarli prima della scadenza. Gli allegati della release pubblicata
sono il registro duraturo della distribuzione: archiviarli con l'inventario dell'installazione.

## Verifica di una release

Ogni immagine pubblicata dal job di promozione è firmata per digest con [Sigstore cosign](https://docs.sigstore.dev/cosign/signing/overview/)
in modalità keyless: Fulcio rilascia un certificato di breve durata all'identità OIDC GitHub
dell'esecuzione del workflow e la firma è registrata nel log di trasparenza pubblico Rekor. Non
esiste alcuna chiave di firma da proteggere o ruotare e `id-token: write` è concesso soltanto al
job di promozione. La stessa identità attesta la SBOM CycloneDX di Trivy con
`cosign attest --type cyclonedx`: la SBOM diventa una dichiarazione in-toto firmata, mentre
`cosign attach sbom` caricherebbe un blob non firmato che cosign ha deprecato. Attesta inoltre un
predicato di provenienza SLSA v1 costruito dagli input verificati dal workflow: workflow e tag,
commit sorgente, Dockerfile, piattaforma, argomenti di build, digest fissati di BuildKit/Trivy,
impronte degli input, journal delle migrazioni e checksum di archivio/SBOM/rapporti.
`release-manifest.json` registra in `images.<ruolo>.signing` identità e issuer del certificato,
l'indice Rekor della firma e di ciascuna attestazione e i comandi esatti di verifica. Le opzioni di
build BuildKit `provenance` e `sbom` restano disattivate: l'esportatore in archivio docker usato per
il confronto dei digest non trasporta attestazioni, e i loro timestamp differirebbero tra le due
build pulite.

Installare cosign 2.6 o successivo, sostituire il tag e prendere ogni riferimento con digest da
`release.env`:

```sh
IDENTITY="https://github.com/Markg981/WebFlowMaster/.github/workflows/release.yml@refs/tags/v1.2.3"
ISSUER="https://token.actions.githubusercontent.com"
# Ripetere con WFM_WORKER_IMAGE e WFM_AGENT_IMAGE.
IMAGE="$(grep '^WFM_API_IMAGE=' release.env | cut -d= -f2-)"

cosign verify --certificate-identity "$IDENTITY" --certificate-oidc-issuer "$ISSUER" "$IMAGE"
cosign verify-attestation --type cyclonedx --certificate-identity "$IDENTITY" \
  --certificate-oidc-issuer "$ISSUER" "$IMAGE" > api.cyclonedx.dsse.json
cosign verify-attestation --type slsaprovenance1 --certificate-identity "$IDENTITY" \
  --certificate-oidc-issuer "$ISSUER" "$IMAGE" > api.provenance.dsse.json
```

Ogni comando fallisce se per quel digest esatto non esiste firma o attestazione, se il certificato
non nomina questo workflow a quel tag con GitHub Actions come issuer o se la voce Rekor non si
verifica. Il JSON stampato da `cosign verify` contiene il bundle Rekor
(`optional.Bundle.Payload.logIndex`): confrontarlo con
`images.<ruolo>.signing.signature.rekorLogIndex` nel manifest.

Controllo della SBOM: il payload dell'attestazione è una dichiarazione in-toto in base64 il cui
`predicate` è la SBOM. Normalizzarla insieme all'allegato `<ruolo>-sbom.cdx.json` della release con
`jq -S -c` prima di calcolare l'hash, perché cosign riserializza il predicato:

```sh
jq -r '.payload' api.cyclonedx.dsse.json | base64 -d | jq -S -c '.predicate' | sha256sum
jq -S -c . api-sbom.cdx.json | sha256sum
```

I due hash devono coincidere e `sha256sum api-sbom.cdx.json` deve essere uguale a
`images.api.sbomSha256` nel manifest. Decodificando allo stesso modo `api.provenance.dsse.json` si
ottiene il predicato di provenienza: `buildDefinition.resolvedDependencies[0].digest.gitCommit` deve
essere il `commit` del manifest e `runDetails.metadata.invocationId` punta all'esecuzione del workflow.

Limiti: la provenienza è generata e firmata dal workflow di rilascio stesso, con la stessa identità
della firma. È un registro firmato degli input verificati, non un'attestazione di una piattaforma di
build SLSA isolata: considerarla prova di chi ha costruito cosa da quale commit, non una dichiarazione
SLSA Build L3. Rekor è pubblico: espone nome del repository e digest delle immagini di ogni release,
anche per un repository privato. Rieseguire un tag aggiunge una nuova firma e nuove attestazioni; la
verifica accetta qualunque voce valida. Verificare le firme dimostra la pubblicazione da parte di
questo workflow, non ciò che un'installazione esegue: riconciliare i digest installati come descritto
in [Aggiornamento, rollback ed evidenze](#aggiornamento-rollback-ed-evidenze).

## Procedura per l'operatore

1. Configurare i permessi Actions per creare pacchetti GHCR. Limitare tag `v*` e modifiche di main
   ai manutentori autorizzati e mantenere i controlli CI obbligatori. Scegliere esplicitamente la
   visibilità dei pacchetti; quelli privati richiedono credenziali di sola lettura sugli host.
2. Aggiornare insieme versione del pacchetto e lockfile in una PR revisionata, con le note di
   rilascio: `npm run changelog:draft` porta in `[Unreleased]` di `CHANGELOG.md` le PR unite dopo
   l'ultimo tag `v*` con titolo `feat`, `fix`, `perf` o `security`; riscrivere le voci per chi
   aggiorna, poi `npm run changelog:release -- VERSIONE`. Un tag senza una sezione di
   `CHANGELOG.md` per la sua versione fallisce in `validate`, e quella sezione è il testo della
   release su GitHub, seguita dalla nota sulle evidenze. Per Playwright,
   aggiornare tutte le basi al tag ufficiale coerente e **verificarne il digest nel registry**.
   Aggiornare toolchain e lock Lighthouse con modifiche revisionate, evitando override mobili in CI.
3. Fare merge e attendere i controlli obbligatori sul commit risultante in main (`static-checks`,
   `server-tests`, `client-tests`, `rls-on-real-postgres`, `ui-on-real-installation`), poi creare e
   fare push del suo tag `vVERSION`. Se i controlli sono pendenti o falliti, il rilascio attende; rieseguire dopo
   il loro completamento.
4. Esaminare draft, rapporti, evidenze di ricostruzione e manifest. Controllare commit e journal
   delle migrazioni ed eseguire i comandi di verifica registrati in `images.<ruolo>.signing` prima
   della pubblicazione; conservare il manifest della versione precedente. Dopo la pubblicazione,
   rigenerare i materiali per i clienti sullo stack di collaudo: `npm run marketing:refresh` filma
   di nuovo il prodotto e produce video promozionale e brochure (`marketing/promo-video/README.md`).
   Quello che i materiali dicono del prodotto è elencato in `marketing/claims.json`: una release che
   toglie o aggiunge una funzione aggiorna insieme quel file e i materiali, altrimenti i test falliscono.
5. Scaricare `release.env` dalla release verificata. Fornire segreti e connessioni in un file protetto
   `installation.env`, mai nel repository. `MIGRATION_DATABASE_URL` usa il proprietario delle
   migrazioni; `DATABASE_URL` usa il ruolo applicativo non-superuser per preservare RLS.

```sh
docker compose --env-file installation.env --env-file release.env \
  -f deployment/releases/compose.yml config --quiet
docker compose --env-file installation.env --env-file release.env \
  -f deployment/releases/compose.yml pull
# Dopo backup verificato di database/artefatti e finestra di manutenzione approvata:
docker compose --env-file installation.env --env-file release.env \
  -f deployment/releases/compose.yml up -d
```

Questo Compose contiene solo l'applicazione: PostgreSQL e Redis/Valkey esterni, artefatti condivisi,
migrator dalla stessa immagine API e API esposta soltanto su loopback. Configurare reverse proxy
HTTPS e opzioni necessarie seguendo [installazione](./installation) e [configurazione](./configuration).
TLS, database, backup e immagini infrastrutturali sono gestiti dall'operatore e non fanno parte
degli artefatti applicativi certificati. Bloccare anche le loro versioni/digest nell'inventario.
Non sovrapporre questo file al Compose di sviluppo, che ricompila sorgenti e usa credenziali demo.

Avviare l'agente nella rete del cliente con `WFM_AGENT_IMAGE` da `release.env`, `WFM_URL` e il suo
`WFM_AGENT_TOKEN`; vedere [agenti](../internals/agents). L'immagine di supporto BDD in `deployment/bdd-agent`
è un esempio operatore separato, non un quarto artefatto certificato. Se usata, adattarne la base
al digest dell'agente verificato, bloccare il profilo e conservarne le evidenze separate.

## Aggiornamento, rollback ed evidenze

Provare prima in staging. Eseguire e verificare backup di PostgreSQL e artefatti, annotare i digest
attuali, applicare le migrazioni e avviare API/worker nuovi. Verificare disponibilità, login, esecuzione
in coda e lettura degli artefatti; confrontare i digest installati con il manifest e registrare ciclo
di collaudo e commit. Una build candidata non equivale a una release installata.

Una release che cambia worker, esecutore, code o tabelle delle esecuzioni ripete
`npm run benchmark -- --profile baseline` sull'installazione di staging e allega il report al ciclo di
collaudo: una soglia superata la blocca come un test fallito, e il confronto con la baseline
precedente mostra le regressioni per asse. Vedi [crescita a dieci volte](./load-testing#benchmark).

Ripristinare i riferimenti delle immagini **non** annulla le migrazioni. Usare le immagini precedenti
solo se compatibili con lo schema nuovo; altrimenti ripristinare database e artefatti dal backup
verificato durante un'interruzione controllata. Seguire [operatività](./operations) e il runbook backup.
Non sono garantiti downgrade automatico o migrazioni senza interruzione.

**Formati dei dati e R1.** R1 è il rilascio più vecchio che legge ogni formato di esecuzione scritto
oggi, oppure lo rifiuta esplicitamente; dopo la prima scrittura di un formato più recente non si
torna sotto R1. I formati sono elencati in `SUPPORTED_EXECUTION_PROTOCOLS`
(`shared/execution-provenance.ts`). Un server più vecchio non ripiega mai sul piano corrente né su
gruppi di step, elementi o azioni personalizzate correnti:

- una versione pubblicata di un test UI con le dipendenze registrate in un formato che il server non
  conosce viene rifiutata alla richiesta del run (HTTP 409, `unsupported_definition`, con il nome del
  test), quindi nessun run viene accodato;
- una versione con le dipendenze registrate corrotte fa fallire quel test con un messaggio esplicito,
  e il resto del piano viene eseguito;
- un run già accodato con uno snapshot o un formato delle definizioni sconosciuto termina in `error`
  (`unsupported_snapshot`, `unusable_snapshot`) senza eseguire nulla.

`deployment/releases/data-compatibility.json` dichiara questi formati e `minimumRollbackRelease`, il
rilascio più vecchio a cui un'installazione può tornare dopo aver eseguito questo. Il workflow di
rilascio lo verifica con `node scripts/release/compatibility.mjs check [versione]` prima di installare
qualsiasi cosa:

- a ogni build, i formati dichiarati devono coincidere con `SUPPORTED_EXECUTION_PROTOCOLS`, quindi un
  cambio di formato non può uscire senza essere dichiarato;
- su un tag, `minimumRollbackRelease` deve essere valorizzato e non più recente del tag. Se i formati
  differiscono da quelli del tag `v*` precedente, o non esiste un tag precedente, deve essere il
  rilascio stesso; altrimenti mantiene il valore precedente.

La dichiarazione viene allegata ai metadati del rilascio. Il primo rilascio con tag è R1: impostare
`minimumRollbackRelease` alla sua versione nello stesso commit che prepara la sua sezione del CHANGELOG.

`npm run test:release` verifica packaging e guardie senza database. Da checkout pulito e committato,
`GITHUB_REPOSITORY=owner/repository node scripts/release/prepare.mjs` prepara metadati candidati.
Il workflow esegue ricostruzioni e scansioni complete. Prima di un workflow riuscito sul tag,
i test locali non dimostrano pubblicazione sul registry, firma o certificazione della release.

Il contratto sui timestamp segue la [guida Docker](https://docs.docker.com/build/ci/github-actions/reproducible-builds/)
e le [opzioni dell'esportatore](https://docs.docker.com/build/exporters/image-registry/).
Per le gravità vedere [Trivy](https://trivy.dev/docs/latest/configuration/filtering/).

## Baseline del 6 ottobre 2026

La scansione diagnostica dei lockfile ha rilevato 36 occorrenze HIGH/CRITICAL: 10 nel lock principale, 3 in Lighthouse, 22 nel lock client separato e 1 negli strumenti video. La baseline in `deployment/releases/baseline-2026-10-06.json` conserva ID, versioni, impronte degli input e metadati scanner. Il lock client separato non governa `npm ci` della workspace, ma è incluso nell’inventario dei lockfile presenti. La scansione include anche sviluppo e strumenti: il candidato resta bloccato finché tutti i rilievi nel perimetro sono risolti o una policy diversa viene revisionata esplicitamente. Alla baseline non erano presenti eccezioni; quella sorgenti approvata successivamente e descritta sotto è condizionata. Questo rapporto non certifica le immagini né sostituisce nuove scansioni sul tag.

### Capacità del runner

Ogni ruolo usa un job separato. Il controllo iniziale richiede almeno 20 GiB liberi per build doppie, immagine caricata, archivi e database Trivy. Nella prova locale gli archivi Docker sono circa 1,2 GB per API/worker e 952 MB per agente; la cache Trivy occupa 2,8 GB. Le dimensioni cambiano con le dipendenze. Se il controllo fallisce, aumentare lo spazio del runner; non ridurre scansioni o confronti per far entrare il job. La capacità effettiva del runner GitHub va confermata dal primo workflow.

Il modello delle variabili necessarie è `deployment/releases/installation.env.example`. Gli ulteriori parametri applicativi vanno dichiarati nella sezione `environment` di un override Compose: `--env-file` fornisce valori per le sostituzioni del template e non inserisce automaticamente tutte le variabili nei container.

## Correzioni delle dipendenze del 6 ottobre 2026

Il candidato successivo usa Playwright 1.63.0 su Ubuntu 26.04 (Resolute), con digest fissato,
Nodemailer 10.0.15 con i tipi inclusi nel pacchetto e Lighthouse 13.5.0. Sono
aggiornati anche proxy-addr, source-map-js, undici e Vite. Il lock client separato,
che descriveva un manifest precedente, è rigenerato dal manifest attuale; il lock
degli strumenti video usa source-map-js corretto. La baseline iniziale resta
conservata per il confronto, non rappresenta lo stato di questo candidato.

L'installazione di produzione usa `npm ci --omit=dev --workspaces=false`: il client
viene già compilato durante la build e i suoi strumenti non servono al runtime.
Le immagini finali rimuovono npm globale; l'avvio API, worker, agente e child BDD
usa direttamente Node. Installare le dipendenze di progetti BDD esterni nella
relativa immagine di supporto, secondo la procedura BDD, prima dell'esecuzione.
Il lock workspace può conservare dipendenze transitive orfane anche escludendo le
workspace. `scripts/release/runtime-tools.mjs` rimuove soltanto fast-glob,
micromatch e braces dopo aver verificato che nessuno sia raggiungibile dalle
dipendenze di produzione, inclusi peer e optional installati. Dipendenze richieste
mancanti, symlink o percorsi esterni interrompono la build. Lo smoke delle immagini
verifica Chromium, Firefox e WebKit: non rimuoviamo librerie multimediali necessarie
a WebKit per nascondere i rilievi del sistema operativo.

La scansione dei cinque lockfile dopo gli aggiornamenti conteneva due occorrenze
HIGH di **CVE-2026-93687**, entrambe per braces 3.0.3 (lock principale e client), senza una
versione correttiva upstream ([segnalazione upstream](https://github.com/micromatch/braces/issues/73)).
Una patch in postinstall limitava la profondità del parser, con un'eccezione limitata ai
sorgenti approvata fino al 6 novembre 2026.

### Chiusura dell'eccezione braces (ottobre 2026)

braces non è più installato. Arrivava solo da strumenti di build e lint: Tailwind 3 (chokidar
e micromatch), `@typescript-eslint` 7 (globby e fast-glob) e `@types/jest`, inutilizzato.
Tailwind 4, `@typescript-eslint` 8 e la rimozione di `@types/jest` e di `eslint-plugin-vitest`,
anch'esso inutilizzato, non ne lasciano copie in nessuno dei due lock. Con braces sono stati
rimossi la patch in postinstall, `deployment/releases/source-exceptions.json` e il suo
valutatore: **non esiste alcuna eccezione sui sorgenti**, e ogni rilievo HIGH o CRITICAL nei
lockfile blocca il gate dei sorgenti come qualunque altro. `server/tests/dependency-locks.test.ts`
fallisce se braces o micromatch tornano in un lock.

Nella stessa modifica sono stati chiusi gli altri avvisi di produzione: `moment` 2.31.0 e
`tedious` 20.3.6 (fissato in `overrides`; non dipende più da `sprintf-js`).
`npm audit --omit=dev` non riportava vulnerabilità. Da ottobre 2026 riporta due rilievi bassi
nel pacchetto dompurify 3.4.15 dichiarato da Monaco 0.57.0. La build non lo distribuisce:
`client/monaco-dompurify.ts` sostituisce la copia interna di Monaco con il dompurify corretto del
client, e il job CI `build` fallisce se il bundle contiene una versione vulnerabile
(`scripts/security/client-bundle-dompurify.mjs`). Dettagli in `docs/SECURITY-AUDIT.md`. I rilievi
bassi non bloccano il gate dei sorgenti.

Tailwind 4 compila tramite lightningcss, il cui binario è un pacchetto opzionale per piattaforma.
npm 11 lo elimina dal lock del workspace quando lo riscrive, e la build Linux fallisce con
`Cannot find module ../lightningcss.linux-x64-gnu.node`. Per questo `client/package.json` li
elenca in `optionalDependencies` alla versione di lightningcss bloccata; lo stesso test verifica
che coincidano a ogni aggiornamento di Tailwind.

Anche il `client/package-lock.json` separato è stato rimosso. Serviva alla release per installare il
client da solo e verificare lì le copie di braces corrette; il client è un workspace, quindi il lock
principale contiene già ogni pacchetto che usa, ed è il lock che leggono Docker, la CI e la scansione
dei sorgenti. Un secondo lock che Dependabot non aggiorna faceva fallire `npm ci` in ogni PR di
dipendenze.

### Correzioni della base ed evidenze delle immagini

Ogni stage di build/runtime applica `deployment/releases/harden-base.sh`. Installa
le versioni Ubuntu esatte `3.5.5-1ubuntu3.8` di libssl3t64, openssl e
openssl-provider-legacy, e `8.18.0-1ubuntu2.9` di curl, libcurl4t64 e
libcurl3t64-gnutls (CVE-2026-92392), e `1.2.0-3ubuntu0.1` di libbrotli1
(CVE-2026-111497), e `3.2.1ubuntu0.1` di apt e libapt-pkg7.0
(CVE-2026-109518), e `2.43-2ubuntu2.8` di libc6, libc-bin e
libc-gconv-modules-extra (CVE-2026-136270), e `1.16.2-2ubuntu4.1` di dbus,
dbus-bin, dbus-daemon, dbus-user-session, dbus-session-bus-common,
dbus-system-bus-common e libdbus-1-3 (CVE-2026-143951), e `1:4.17.4-2ubuntu3.2` di passwd e
login.defs (CVE-2026-150246), elimina `/usr/bin/pebble`, gestore di servizi inutilizzato,
e mantiene UID/GID 1000 di `pwuser` per i volumi esistenti. npm globale è eliminato
soltanto dagli stage finali. Indici, cache e log variabili APT sono rimossi prima
dell'esportazione dei layer. Se una versione fissata scompare dai repository
Ubuntu firmati, la build fallisce: valutare una versione corretta successiva,
aggiornare il pin e ripetere scansioni, prove browser e doppie build. Non
installare automaticamente la versione latest.

Le scansioni locali di API, worker e agent riportano ciascuna **zero HIGH/CRITICAL**,
contro 31, 31 e 28 della baseline. Le due build senza cache di ogni ruolo producono
configurazioni e ID dei layer decompressi identici; i tre browser funzionano con
UID/GID 1000. API supera anche scritture su volumi anonimi temporanei e un audit
HTTP reale di Lighthouse 13.5.0 con rapporti JSON e HTML. Il fixture AGT-05 con
mismatch intenzionale continua a compilare con Playwright 1.60.0 ed è escluso
dalle immagini di release.

`deployment/releases/remediation-2026-10-06.json` registra hash, versione scanner
e database, ID delle configurazioni, numero di componenti SBOM e limiti delle
prove. I rapporti locali completi sono in
`outputs/security-remediation-2026-10-06/`, esclusa da Git. Le prove usano uno
snapshot congelato del candidato, epoch 1700000000 e Buildx locale 0.37.1,
mentre CI usa 0.37.2. Non certificano il tag finale né il workflow ospitato. I due rilievi
sorgenti residui richiedono l’eccezione separata approvata e le relative prove di validazione;
le sole scansioni immagini pulite non soddisfano queste condizioni.
