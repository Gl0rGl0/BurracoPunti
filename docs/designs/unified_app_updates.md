# Aggiornamento Unificato PWA (iPad) e Desktop (PyWebView)

*   **Author:** BurracoPunti Team
*   **Status:** Approved
*   **Date:** 2026-11-28

--------------------------------------------------------------------------------

## Overview

Questo documento definisce il meccanismo unico di rilevamento e applicazione degli aggiornamenti web per **BurracoPunti** su entrambe le piattaforme distribuite: **iPad / Browser (PWA)** e **Windows Desktop (`pywebview`)**. Quando una nuova versione viene scaricata in background ed è pronta in locale, l'interfaccia mostra un pulsante esplicito **Aggiorna** nella barra superiore, evitando agli utenti di dover chiudere e riaprire manualmente l'applicazione. L'aggiornamento automatico avviene solo all'avvio a torneo vuoto (zero coppie valide, nessuna modale aperta e nessuna interazione utente), mentre in presenza di almeno una coppia inserita il ricaricamento è esclusivamente manuale e preceduto dal salvataggio completo dello stato.

## The Problem

Oggi il processo di aggiornamento crea confusione negli utenti del circolo (arbitri e giocatori senior) su entrambe le piattaforme:

1. **iPad / Browser (PWA)**: `src/sw.js` esegue `self.skipWaiting()` subito durante l'evento `install`, `fetch` sovrascrive silenziosamente in background i file nella cache attiva quando è online, e `src/index.html` registra `updatefound` solo con un `console.log`. Il risultato è che il codice JavaScript e CSS già caricato in memoria resta sulla vecchia versione mentre la cache sottostante cambia, e gli utenti in modalità standalone PWA su iPad non sanno di dover chiudere forzatamente l'app dallo switcher e riaprirla.
2. **Desktop Windows (`main.py`)**: `check_for_background_updates` scarica i file da Cloudflare in `staging_web` e li copia in `live_web` (cartella locale in AppData usata al posto del bundle PyInstaller `_MEIPASS/src/index.html` quando aggiornata), poi mostra `#desktop-update-banner`. Tuttavia, il pulsante **Ricarica Ora** in `src/app.js` chiama `window.location.reload()`, che se l'app è partita da `_MEIPASS` ricarica la vecchia versione interna ignorando `live_web/index.html`. Inoltre, la copia file-per-file da `staging_web` a `live_web` controlla solo che `index.html` superi 500 byte, rischiando di lasciare una cache parziale non funzionante offline se un file JS/CSS fallisce durante il download.
3. **Mancanza di un comportamento coerente e sicuro**: gli utenti non si accorgono degli aggiornamenti prima dell'inizio del torneo (a torneo vuoto), mentre un ricaricamento automatico durante una serata già avviata (anche con una sola coppia inserita) interromperebbe il torneo.

## Goals

*   Mostrare un unico pulsante **Aggiorna** nella barra superiore (`.header-actions`) sia su PWA/iPad sia su Desktop Windows, visibile solo quando la nuova versione è già scaricata e verificata in locale.
*   Eseguire un ricaricamento interno della vista senza richiedere chiusura e riapertura manuale dell'app (`SKIP_WAITING` + `location.reload()` su PWA; API Python dedicata `load_url` su `live_web/index.html` su Desktop).
*   Eseguire l'auto-reload all'avvio **solo** quando: lo stato iniziale è già stato caricato (`initialStateReady`), nessuna modale è aperta, ci sono `0` coppie valide, le iscrizioni non sono confermate, non ci sono punteggi né interazioni utente in corso.
*   Disabilitare il ricaricamento automatico quando è presente `>= 1` coppia valida inserita; al clic manuale su **Aggiorna**, eseguire il commit dell'input attivo tramite `.blur()` e attendere il salvataggio completo su `localStorage` e `statistiche_tornei.json` prima di ricaricare, preservando scheda e turno correnti.
*   Garantire la promozione atomica della cache offline su Desktop (`staging_web` -> `live_web` solo a download completo di tutti gli asset) e il precache integrale su PWA prima dell'ingresso in `waiting`.

## Non-Goals

*   Aggiornamento automatico del binario `BurracoPunti.exe`, di `main.py` o di `pywebview` (resta fuori scope: si aggiornano solo gli asset web in `src/`).
*   Controllo sincrono o bloccante della rete all'avvio: l'app deve avviarsi subito anche offline.
*   Ricaricamento automatico forzato quando è presente almeno una coppia inserita.
*   Modifiche allo schema di persistenza di `statistiche_tornei.json`.

## Critical User Journeys (CUJs)

### CUJ 1: Apertura a torneo vuoto (Auto-reload sicuro)

*   **Given**: L'utente apre l'app (iPad PWA o Desktop `.exe`), la serata corrente ha `0` coppie valide, nessuna modale di configurazione è aperta e la rete è disponibile.
*   **When**: Il Service Worker (PWA) o `check_for_background_updates` (`main.py`) completa il download integrale della nuova versione prima che l'utente inizi a interagire.
*   **Then**: L'app attende il completamento del caricamento stato iniziale (`initialStateReady`), verifica che non vi siano coppie, modali aperte né interazioni utente, attiva la nuova versione e ricarica internamente la vista senza richiedere azioni manuali.

### CUJ 2: Aggiornamento disponibile con serata già avviata (`>= 1` coppia)

*   **Given**: L'utente ha già inserito almeno una coppia valida (o ha iniziato a interagire con la pagina) e una nuova versione diventa disponibile in locale.
*   **When**: Il rilevamento segnala la nuova versione pronta.
*   **Then**: L'app non esegue alcun reload automatico. Nella barra superiore compare il pulsante **Aggiorna**. Quando l'utente clicca **Aggiorna**, l'app esegue il commit dell'input attivo tramite `.blur()`, attende il salvataggio completo su `localStorage` e `statistiche_tornei.json`, quindi ricarica la vista sulla nuova versione ripristinando scheda (`currentTab`) e turno (`activeRoundIndex`) correnti.

### CUJ 3: Rete assente o instabile durante il download

*   **Given**: L'app avvia il controllo in background con connessione instabile o assente.
*   **When**: Uno o più file di `ASSETS_TO_DOWNLOAD` (Desktop) o `ASSETS_TO_CACHE` (PWA) falliscono o restituiscono risposta non valida.
*   **Then**: Su Desktop `main.py` scarta `staging_web` senza toccare `live_web`; su PWA l'evento `install` fallisce mantenendo intatto il worker attivo. In entrambi i casi non viene notificato alcun aggiornamento e l'app continua a funzionare offline con l'ultima versione completa presente in locale.

## Technical Plan (Architecture)

L'architettura separa il **rilevamento dell'aggiornamento** (specifico per ciascuna piattaforma) dalla **gestione UI e applicazione** (centralizzata in `BurracoApp`).

```mermaid
flowchart TD
    A["Rilevamento Update"] --> B{"Piattaforma"}
    B -->|"PWA / iPad"| C["sw.js install -> waiting\n(precache integrale, no skipWaiting)"]
    B -->|"Desktop Windows"| D["main.py download atomico\ne swap staging_web -> live_web"]
    C --> E["BurracoApp rileva reg.waiting\n/ updatefound -> handleUpdateAvailable('pwa')"]
    D --> F["main.py chiama\nwindow.onAppUpdateAvailable(version)"]
    F --> G["BurracoApp.handleUpdateAvailable('desktop', version)"]
    E --> H{"initialStateReady &&\ncanAutoReloadAtStartup()?"}
    G --> H
    H -->|"Sì (0 coppie, nessuna modale/interazione)"| I["applyPendingUpdate()"]
    H -->|"No (>= 1 coppia, modale o utente attivo)"| J["Mostra #btn-app-update in .header-actions"]
    J -->|"Click utente"| I
    I --> K["Commit input (.blur()) + await BurracoStorage.flushState(state)"]
    K --> L{"_pendingUpdate.source"}
    L -->|"pwa"| M["reg.waiting.postMessage(SKIP_WAITING)\n-> controllerchange -> location.reload()"]
    L -->|"desktop"| N["pywebview.api.apply_live_update()\n-> webview.windows[0].load_url(live_web)"]
```

### 1. Rilevamento e Attivazione su PWA / iPad (`src/sw.js` + `src/app.js`)

*   **Precache integrale e rimozione `self.skipWaiting()` in `install`**: in `src/sw.js`, rimuovere il `try/catch` che silenzia gli errori sui singoli asset in `ASSETS_TO_CACHE` e verificare `res && (res.ok || res.type === 'opaque')` (lanciando errore in caso contrario). Rimuovere `self.skipWaiting()` da `install` in modo che il worker completo entri in stato `waiting` senza sostituire il worker attivo mentre la pagina è in esecuzione.
*   **Messaggio esplicito `SKIP_WAITING`**: `src/sw.js` aggiunge un listener `message` che chiama `self.skipWaiting()` solo quando riceve `{ type: 'SKIP_WAITING' }`. L'evento `activate` continua a ripulire le cache precedenti e chiamare `self.clients.claim()`.
*   **Rimozione aggiornamento silenzioso in `fetch`**: rimuovere da `src/sw.js` l'aggiornamento in background dentro la cache attiva (`if (navigator.onLine) fetch(...)`) per gli asset statici già in cache, così la vecchia cache non viene contaminata da file di una nuova versione prima del reload.
*   **Rilevamento diretto in `BurracoApp`**: registrare e monitorare il Service Worker direttamente in `BurracoApp` (tramite `navigator.serviceWorker.getRegistration()` / `.ready`), controllando `reg.waiting` all'avvio e ascoltando `updatefound` (`newWorker.state === 'installed'` con `navigator.serviceWorker.controller` presente). Non serve alcun ponte globale `window.notifyAppUpdateAvailable` in `src/index.html`.
*   **Guardia anti-loop su `controllerchange`**: registrare un listener unico su `navigator.serviceWorker` `controllerchange` che esegue `window.location.reload()` **solo** quando `this._awaitingSwReload === true` (impostato subito prima di inviare `SKIP_WAITING`) e `this._swReloading === false`.

### 2. Download Atomico, Swap Directory e Ricaricamento su Desktop (`main.py`)

*   **Confronto versioni e cache-busting Cloudflare**: `get_active_html_path()` legge `active_version` da `live_web/js/config.js` (o dal bundle `_MEIPASS`), mentre `check_for_background_updates` scarica `manifest.json` dall'URL configurato (`remoteUrl`) con header `Cache-Control: no-cache` e query string `?t=<timestamp>` per evitare risposte CDN stantie. Se `remote_version` è maggiore di `active_version`, procede al download degli asset con la stessa policy anti-cache.
*   **Disabilitazione in modalità `--remote`**: quando `main.py` viene avviato con `--remote`, non avviare `check_for_background_updates`, lasciando la gestione aggiornamenti al browser/Service Worker sull'origine remota.
*   **Swap atomico `staging_web` -> `live_web`**: `check_for_background_updates` verifica che **tutti** gli asset in `ASSETS_TO_DOWNLOAD` restituiscano HTTP 200 e dimensione > 0 (e `staging_web/index.html` > 500 byte). Se un solo file fallisce, elimina `staging_web` e termina senza notificare la UI. A download completo, esegue uno swap di directory (`live_web` -> `live_web_bak`, `staging_web` -> `live_web`, poi rimozione di `live_web_bak`, con rollback da `live_web_bak` in caso di errore).
*   **Scrittura atomica su `statistiche_tornei.json`**: proteggere `BurracoApi.save_tournament_data` con un `threading.Lock` e scrittura via file temporaneo + `os.replace` per impedire corruzioni in caso di chiamate ravvicinate prima del reload.
*   **Metodo `BurracoApi.apply_live_update()`**: usa `win = webview.windows[0] if webview.windows else None` (pattern già usato in `main.py`), verifica l'esistenza di `live_web/index.html`, richiama `win.load_url(file_uri)` e restituisce `{"success": True}` oppure `{"success": False, "error": "..."}` in caso di errore o file mancante.

### 3. Gestione Stato, Guardie Auto-Reload, Flush e Ripristino Vista (`src/app.js` + `src/js/storage.js` + `src/index.html` + `src/css/base.css`)

*   **UI in Top Bar**: sostituire `#desktop-update-banner` con `#btn-app-update` (etichetta `"Aggiorna"`, nessun tooltip versione opzionale) dentro `.header-actions` in `src/index.html` (`style="display: none;"`), verificando che non causi overflow orizzontale su viewport iPad portrait (768px).
*   **Idratazione stato iniziale e ripristino scheda/turno su Desktop**:
    *   `this._initialStateReady` parte a `false` in `BurracoApp`. Su `isDesktopEnvironment`, diventa `true` solo alla risoluzione/fallimento effettivo di `window.pywebview.api.load_tournament_data()` (il fallback `500ms` non deve sbloccare l'auto-reload se `window.pywebview.api` non è ancora disponibile). Su browser/PWA standard diventa `true` al termine del bootstrap iniziale sincrono.
    *   In `loadFromPython()`, dopo `BurracoStorage.parseLoadedData(diskData)`, preservare `currentTab`, `activeRoundIndex` e `unlockedRounds` letti da `localStorage` se la `currentGiornataKey` coincide con quella caricata da disco (o se presente un flag di reload aggiornamento), in modo da ripristinare esattamente scheda e turno dopo `apply_live_update()`.
*   **Tracciamento interazione utente**: registrare un listener unico in fase `capture` su `document` (`pointerdown`, `keydown`, `input`) per impostare `this._userHasInteracted = true` al primo gesto dell'utente (ignorando eventuali click su `#btn-app-update`).
*   **Condizione `canAutoReloadAtStartup()`**: restituisce `true` **solo** se:
    1. `this._initialStateReady === true`
    2. `!this._userHasInteracted`
    3. `!document.querySelector('.modal-backdrop.active')` (protegge modali automatiche all'avvio come `modalCustomConfig`)
    4. `(this.state.pairs || []).filter(p => p && p.name && p.name.trim() !== '').length === 0`
    5. `!this.state.registrationConfirmed && !this.hasAnyScores()`
*   **Coda interna in `BurracoApp`**: definire `window.onAppUpdateAvailable = (v) => this.handleUpdateAvailable('desktop', v)` in `BurracoApp`; se `_initialStateReady` è ancora `false`, salvare in `this._pendingUpdate` e rivalutare appena `_initialStateReady` diventa `true`.
*   **Flush singolo e applicazione aggiornamento (`applyPendingUpdate`)**:
    1. Se `document.activeElement` è un `<input>` o `<textarea>`, chiamare `.blur()` per eseguire il commit del valore digitato.
    2. Chiamare `await BurracoStorage.flushState(this.state)`: `src/js/storage.js` estrae la costruzione di `prettyJson` + salvataggio su `localStorage` in un helper interno condiviso con `saveState(state)`, evitando la doppia scrittura parallela su `save_tournament_data`. `flushState` effettua una sola chiamata `await window.pywebview.api.save_tournament_data(...)` (se presente).
    3. Applicare l'aggiornamento in base a `this._pendingUpdate.source`:
       * `'pwa'`: recuperare `reg = await navigator.serviceWorker.getRegistration()`; se `reg?.waiting` esiste, impostare `this._awaitingSwReload = true` e inviare `reg.waiting.postMessage({ type: 'SKIP_WAITING' })`; altrimenti eseguire `window.location.reload()`.
       * `'desktop'`: chiamare `const res = await window.pywebview.api.apply_live_update()`; se `res && !res.success`, mostrare feedback errore tramite `showFeedbackModal` senza chiudere l'app.

## Alternatives Considered

### Alternative A: `self.skipWaiting()` automatico + reload forzato in ogni momento

*   **Pros**: Nessuna UI aggiuntiva (niente pulsante in top bar); ogni dispositivo passerebbe subito all'ultima versione appena completato il download.
*   **Cons**: Ricaricare la pagina mentre una serata è avviata toglie il focus dalla tastiera, chiude eventuali modali aperte (Impostazioni, Sorteggio, Immagine WhatsApp) e confonde arbitri e giocatori senior al tavolo. Inoltre, su PWA iOS, attivare `skipWaiting()` senza ricaricare la pagina crea disallineamento tra JS vecchio in memoria e nuovi file in cache.
*   **Reason for Rejection**: Viola il vincolo rigido di non interrompere una serata già avviata (anche con una sola coppia inserita) e introduce rischi di stato incoerente in memoria.

### Alternative B: Solo controllo aggiornamenti sincrono/bloccante all'avvio

*   **Pros**: Garantirebbe di scaricare l'eventuale nuova versione prima ancora che l'utente veda la UI, eliminando la necessità di ricaricare la vista dopo il caricamento iniziale.
*   **Cons**: All'apertura del circolo, quando il Wi-Fi o l'hotspot sono lenti o assenti, l'app resterebbe bloccata in attesa del timeout HTTP su Cloudflare prima di mostrarsi.
*   **Reason for Rejection**: Compromette l'avvio istantaneo offline e degrada l'affidabilità operativa quando la connessione in sala è instabile.

### Alternative C: Mantenere solo il banner Desktop (`#desktop-update-banner`) e chiedere chiusura manuale su iPad

*   **Pros**: Minime modifiche al codice esistente.
*   **Cons**: Gli utenti iPad in modalità standalone non sanno chiudere forzatamente la PWA dallo switcher; su Desktop `window.location.reload()` continuerebbe a ricaricare il vecchio bundle `_MEIPASS` ignorando `live_web`; inoltre la promozione non atomica in `main.py` resterebbe esposta a cache parziali corrotte.
*   **Reason for Rejection**: Non risolve il problema reale segnalato dagli utenti né i bug presenti su Desktop e PWA.

### Alternative D: Modale di conferma obbligatoria anche al clic su "Aggiorna"

*   **Pros**: Riduce il rischio di clic accidentali sul pulsante **Aggiorna**.
*   **Cons**: Aggiunge un passaggio extra a utenti senior che hanno già cliccato intenzionalmente **Aggiorna** in alto, quando un flush automatico su `localStorage` e `statistiche_tornei.json` prima del reload mantiene comunque tutti i dati intatti.
*   **Reason for Rejection**: Frizione superflua dato che lo stato (inclusi tab attivo e turno corrente) viene salvato e ripristinato automaticamente al ricaricamento.

## Non-Functional Requirements

*   **Affidabilità Offline**: `staging_web` su Desktop non deve mai sovrascrivere `live_web` se anche un solo asset di `ASSETS_TO_DOWNLOAD` fallisce; su PWA tutti gli asset in `ASSETS_TO_CACHE` devono essere pre-caricati nel nuovo `CACHE_NAME` prima che il worker entri in `waiting`.
*   **Coerenza Versioni**: ad ogni rilascio, `src/js/config.js` (`version`), `src/manifest.json` (`version`) e `src/sw.js` (`CACHE_NAME`) devono essere aggiornati insieme per evitare mancati rilevamenti PWA o loop di notifica su Desktop (`#app-version-text` viene aggiornato dinamicamente da `config.js`).

## Detailed Implementation Plan

Tutte le modifiche sono raccolte in un unico elenco ordinato per file; non vengono introdotti nuovi file di configurazione o persistenza.

### Target Files to Modify

1. **`src/sw.js`** (Modify)
   * **Rationale**: Garantire cache offline integrale prima dell'ingresso in `waiting`, evitare contaminazione della cache attiva e attivare il nuovo worker solo su comando esplicito.
   * **Changes**:
     * In `install`: rimuovere il `try/catch` sui singoli fetch, verificare `res && (res.ok || res.type === 'opaque')` (lanciando errore in caso contrario) e rimuovere `self.skipWaiting()`.
     * Aggiungere un listener `message` che invoca `self.skipWaiting()` solo quando `event.data && event.data.type === 'SKIP_WAITING'`.
     * In `fetch`: rimuovere il blocco di aggiornamento silenzioso in background dentro `CACHE_NAME` quando `navigator.onLine` è `true`.

2. **`src/index.html`** (Modify)
   * **Rationale**: Sostituire il banner a tutta larghezza solo Desktop con il pulsante nella barra superiore e mantenere pulita la registrazione del Service Worker.
   * **Changes**:
     * Rimuovere il blocco `#desktop-update-banner` (righe 85–113).
     * Aggiungere dentro `.header-actions` il pulsante `#btn-app-update` (`style="display: none;"`, testo `"Aggiorna"`).
     * Semplificare lo script di registrazione Service Worker a fondo pagina rimuovendo il vecchio `console.log` passivo su `updatefound` (la gestione di `reg.waiting` e `updatefound` passa a `BurracoApp`).

3. **`src/css/base.css`** (Modify)
   * **Rationale**: Rimuovere gli stili obsoleti del banner e stilizzare `#btn-app-update` dentro `.header-actions` senza overflow su viewport iPad portrait (768px).
   * **Changes**:
     * Rimuovere `.desktop-update-banner`, `.update-banner-content`, `.update-banner-icon`, `.btn-close-banner` e `.btn-close-banner:hover` (righe 1–33).
     * Aggiungere gli stili per `#btn-app-update` rispettando il contrasto dei bottoni primari dell'header e il wrapping su schermi stretti.

4. **`src/js/storage.js`** (Modify)
   * **Rationale**: Permettere l'attesa della scrittura su `statistiche_tornei.json` prima del reload Desktop senza duplicare la chiamata a `save_tournament_data`.
   * **Changes**:
     * Estrarre un helper interno `_persistLocalAndSerialize(state)` usato da `saveState(state)` e da `async flushState(state)`.
     * `saveState(state)` mantiene il comportamento sincrono esistente invocando `save_tournament_data` in background; `async flushState(state)` esegue `_persistLocalAndSerialize(state)` e attende una sola volta `await window.pywebview.api.save_tournament_data(prettyJson)` (se disponibile), restituendo `{ success: true/false }`.

5. **`src/app.js`** (Modify)
   * **Rationale**: Centralizzare rilevamento PWA/Desktop, guardie auto-reload, flush pre-reload e ripristino di `currentTab`/`activeRoundIndex` su Desktop.
   * **Changes**:
     * Rimuovere da `bindEvents()` il vecchio blocco `window.onAppUpdateAvailable`, `#btn-reload-updated-app` e `#btn-dismiss-update-banner` (righe 871–885).
     * Nel costruttore: impostare `_initialStateReady = false`, `_userHasInteracted = false`, `_pendingUpdate = null`, `_awaitingSwReload = false`, `_swReloading = false`; registrare `window.onAppUpdateAvailable = (v) => this.handleUpdateAvailable('desktop', v)`.
     * Su `loadFromPython()` (Desktop): impostare `_initialStateReady = true` solo al termine effettivo di `load_tournament_data()` (non nel fallback `500ms` se `pywebview.api` manca ancora); preservare `currentTab`, `activeRoundIndex` e `unlockedRounds` da `localStorage` quando `currentGiornataKey` coincide con quella su disco. Su browser/PWA impostare `_initialStateReady = true` a fine bootstrap iniziale. In entrambi i casi, processare eventuale `_pendingUpdate`.
     * Registrare monitoraggio Service Worker (`getRegistration()` -> `reg.waiting` + `updatefound`) e listener `controllerchange` protetto da `_awaitingSwReload && !_swReloading`.
     * Registrare listener unico `capture` su `document` (`pointerdown`, `keydown`, `input`) per `_userHasInteracted = true` (escludendo click su `#btn-app-update`).
     * Implementare `canAutoReloadAtStartup()`, `handleUpdateAvailable(source, version)` e `async applyPendingUpdate()` (`.blur()` su input attivo, `await BurracoStorage.flushState(this.state)`, `SKIP_WAITING` o `await window.pywebview.api.apply_live_update()` con gestione errore via `showFeedbackModal`), collegando `#btn-app-update` al clic.

6. **`main.py`** (Modify)
   * **Rationale**: Garantire download e swap atomici su `live_web`, evitare scritture concorrenti su `statistiche_tornei.json`, prevenire risposte CDN stantie e permettere il reload su `live_web/index.html`.
   * **Changes**:
     * In `BurracoApi`: aggiungere un `threading.Lock` e scrittura atomica (`tmp` + `os.replace`) in `save_tournament_data`; aggiungere `apply_live_update()` usando `webview.windows[0]` per caricare `live_web/index.html` e restituire `{"success": True/False, "error": ...}`.
     * In `check_for_background_updates`: disabilitare l'esecuzione se `--remote` è in `sys.argv`; aggiungere `Cache-Control: no-cache` e `?t=<timestamp>` alle richieste `urllib.request`; richiedere HTTP 200 e contenuto non vuoto per tutti i file di `ASSETS_TO_DOWNLOAD`; sostituire la copia file-per-file con swap atomico di directory (`live_web` -> `live_web_bak`, `staging_web` -> `live_web`, rimozione `live_web_bak` con rollback su errore).

7. **`test_engine.js`** (Modify)
   * **Rationale**: Verificare la coerenza strutturale tra PWA e Desktop ed evitare regressioni sui contratti di aggiornamento.
   * **Changes**:
     * Aggiungere controllo di coerenza tra `ASSETS_TO_CACHE` (`src/sw.js`, normalizzando il prefisso `'./'` ed escludendo `'./'`) e `ASSETS_TO_DOWNLOAD` (`main.py`).
     * Verificare l'allineamento di `version` tra `src/js/config.js`, `src/manifest.json` e `CACHE_NAME` in `src/sw.js`.
     * Verificare che il blocco `install` di `src/sw.js` (isolato dal listener `message`) non contenga `self.skipWaiting()`.
