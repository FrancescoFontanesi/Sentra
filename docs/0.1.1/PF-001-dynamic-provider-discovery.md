# PF-001 — Dynamic Provider Discovery

- **Versione target:** `0.1.1`
- **Stato:** `Closed`
- **Fase corrente:** `Closed` (`Proposal → Implementation → Review, Validation & Closure`)
- **Indice:** [`docs/0.1.1/README.md`](README.md)

## Obiettivo

Eliminare l'esposizione incondizionata dei tre provider supportati (`codex`, `claude`, `antigravity`), mostrando in tutta l'interfaccia e nei sottosistemi di Sentra esclusivamente i provider effettivamente rilevati nell'ambiente locale, mantenendo l'ordine canonico `Codex → Claude Code → Antigravity`, zero nuove dipendenze/timer e nessuna perdita delle configurazioni personali.

---

## 1. Analisi dell'implementazione attuale

L'architettura v0.1.0 assume in modo pervasivo la presenza simultanea di tutti e tre i provider definiti in `ALL_PROVIDERS`:

| Layer | File | Assunzioni hardcoded attuali |
|---|---|---|
| **Observatory** | `src/observatory/observatory.ts`, `src/observatory/metrics.ts` | Inizializza sempre 3 monitor e 3 snapshot. `isProviderAvailable()` usa `fs.existsSync(...)`, collassando assenza (`ENOENT`) ed errori transitori di accesso (`EACCES`, `EBUSY`, `EIO`) nello stesso `false`. Per Antigravity considera anche `~/.gemini/config` (root condivisa Gemini, potenziale falso positivo). `ObservatorySnapshot` non espone un elenco autorevole di provider rilevati. |
| **Monitoring** | `src/monitoring/monitoring.ts` | Itera sempre su `ALL_PROVIDERS` (riga 124), emettendo alert `not_evaluable` anche per provider mai installati. |
| **UI Core & ViewModel** | `src/ui/core.ts`, `src/ui/viewmodel.ts`, `src/ui/protocol.ts` | `SentraUiCore.selectedProvider` parte sempre da `'codex'` (non-null). `PROVIDER_ORDER` e `nextProviderInCycle()` assumono 3 provider fissi. `buildStatusBarState()` aggrega sempre tutti e 3 i provider: un provider non installato compare nel tooltip e contribuisce a `totalNotEval > 0`, causando `SENTRA · □ 0 ACT (PARTIAL)` anche quando l'unico provider presente ha copertura completa. `triggerAudit()` fa fallback a `['codex', 'claude', 'antigravity']`. |
| **Webview Frontend** | `src/webview/components.ts`, `src/webview/sidebar.ts`, `src/webview/dashboard.ts`, `media/hud.css` | `ProviderSelectorWidget` (Swiss Index) usa una lista statica di 3 provider e `.si__bar { width: calc(100% / 3); }` in CSS, mostrando sempre freccia `si__next`, `01 / 03`, `Scroll to switch` e `Next / ...`. `SidebarView` e `DashboardView` assumono sempre un `selectedProvider` valido. `DashboardView.updateAuditor()` renderizza sempre i 4 pulsanti scope `ALL / CODEX / CLAUDE / AGY`. |
| **Harness Auditor** | `src/auditor/report.ts`, `src/extension.ts` | `runHarnessAudit()` fa fallback ad `ALL_PROVIDERS`; il comando `sentra.runHarnessAudit` audita sempre tutti e 3 i provider. *(Nota collaterale: `providerDisplayName()` in `src/auditor/report.ts:141` restituisce `'Claude Code'` anche per `'antigravity'`.)* |

---

## 2. Criteri di rilevamento dei provider

La discovery riutilizza i resolver di percorso già esistenti (`resolveCodexHome`, `resolveClaudePaths`, `resolveAntigravityPaths`), sostituendo il controllo booleano `fs.existsSync()` con una sonda asincrona (`probeProviderPresence`) basata su `fs.promises.stat` (con classificazione del codice `errno`):

- **Codex (`codex`):** esistenza della root `resolveCodexHome()` (`$CODEX_HOME` o `~/.codex`).
- **Claude Code (`claude`):** esistenza di `configDir` (`$CLAUDE_CONFIG_DIR` o `~/.claude`) oppure `claudeJsonPath` (`~/.claude.json`).
- **Antigravity (`antigravity`):** esistenza di almeno una root applicativa in `resolveAntigravityPaths().roots` (`~/.gemini/antigravity` o `~/.gemini/antigravity-cli`), evitando di usare la sola `~/.gemini/config` come segnale autonomo di installazione *(v. §6 Decisioni aperte)*.
- **Override da sessione osservata:** se `monitor.refresh()` seleziona una sessione valida (`res.selection.sessionId !== undefined`, es. in ambienti di test con monitor iniettati), il provider è sempre considerato rilevato.

### Distinzione dei 4 stati operativi

Senza introdurre nuovi stati ridondanti su `ProviderMonitorStatus`, i 4 casi si mappano in modo univoco:

| Caso | Risultato probe / refresh | `identity.status` | Incluso in `detectedProviders` |
|---|---|---|---|
| **1. Provider non rilevato** | Tutte le root restituiscono `ENOENT` / `ENOTDIR` e nessuna sessione attiva (oltre isteresi di rimozione se precedentemente rilevato) | `unavailable` | **No** |
| **2. Provider rilevato senza sessioni** | Almeno una root presente, `selection.sessionId === undefined` | `no_session` | **Sì** |
| **3. Provider rilevato con sessioni** | Root presente (o sessione risolta) con `selection.sessionId !== undefined` | `active` / `runtime_idle` / `recent` / `idle` | **Sì** |
| **4. Provider temporaneamente non accessibile** | Errore I/O o permessi diverso da `ENOENT`/`ENOTDIR` (`EACCES`, `EPERM`, `EBUSY`, `EIO`) oppure eccezione in `monitor.refresh()` | `error` (con `lastError` sanitizzato) | **Sì** (se già rilevato o errore di accesso su path esistente) |

---

## 3. Soluzione proposta e file interessati

### Insieme autorevole condiviso

`ObservatorySnapshot` espone il campo autorevole:

```ts
detectedProviders: readonly ProviderId[]; // sempre ordinato secondo ALL_PROVIDERS: codex → claude → antigravity
```

- Calcolato in modo completamente asincrono nel ciclo di refresh esistente (`refreshAll()` / `refreshProvider()`, timer unico da 3 s). Durante il breve intervallo prima del primo probe, i ViewModel espongono `initializing: true` così che Sidebar, Dashboard e Status Bar mostrino `INIT` senza flash di stato vuoto.
- Un cambio in `detectedProviders` forza la notifica `onDidUpdate` dell'Observatory verso tutti i subscriber.
- Quando un provider non è rilevato (e non è un monitor iniettato), `executeProviderRefresh()` salta `agyQuotaPoller.maybePoll()` e le letture superflue.

### Propagazione per sottosistema

1. **Preventive Monitoring (`src/monitoring/monitoring.ts`)**
   - `evaluateSnapshot()` valuta solo i provider presenti in `obsSnap.detectedProviders`.
   - Per i provider non rilevati, pulisce eventuali alert residui in memoria e mantiene uno snapshot vuoto (`alerts: []`), eliminando alert `not_evaluable` spuri.

2. **UI Core, Protocol & ViewModel (`src/ui/core.ts`, `src/ui/protocol.ts`, `src/ui/viewmodel.ts`)**
   - `SentraUiCore.selectedProvider` diventa `UiProviderId | null`, riconciliato ad ogni aggiornamento backend con `obs.detectedProviders`:
     - Se il provider selezionato è ancora presente, rimane invariato.
     - Altrimenti passa a `detectedProviders[0] ?? null`.
     - Il messaggio `selectProvider` viene accettato solo se `msg.provider` è in `detectedProviders`.
   - `SidebarViewModel` e `DashboardViewModel` aggiungono `detectedProviders: UiProviderId[]`, rendono `selectedProvider: UiProviderId | null` e `otherProviderAlerts: ProviderAlertSummary | null` (presente solo quando `detectedProviders.length >= 2`), e rendono opzionali/null i blocchi telemetrici nello stato `0 provider`.
   - `sidebarViewModelSignature` e `dashboardViewModelSignature` includono `detectedProviders` per evitare deduplicazioni errate.
   - `buildStatusBarState()` aggrega esclusivamente sui provider in `obs.detectedProviders`:
     - Con **0 provider**: `SENTRA · — NO PROVIDERS` e tooltip informativo.
     - Con **1–3 provider**: tooltip e stato (`CRIT`, `WARN`, `ERR`, `NO SESS`, `PARTIAL`, `0 ALERTS`) riflettono solo i provider rilevati.
   - `triggerAudit(providers?)`: se `providers` è omesso usa `[...detectedProviders]`; se specificato lo interseca con `detectedProviders`; se l'insieme risultante è vuoto, non avvia l'audit.
   - **Configurazioni personali preservate:** `sentra.contextBudget.{codex,claude,antigravity}` non viene mai rimosso né modificato alla scomparsa di un provider; al rientro del provider, il budget personale torna attivo invariato.

3. **Selettore Swiss Index (`src/webview/components.ts`, `media/hud.css`)**
   - `ProviderSelectorWidget.update(selected, detectedProviders, otherAlerts)` imposta `--si-count` sul nodo `.si` (in `media/hud.css`: `.si__bar { width: calc(100% / var(--si-count, 3)); }`) e gestisce i 4 scenari:
     - **0 provider:** header `00 / 00`, testo informativo `NO PROVIDERS`, controlli `si__next`, `si__track` e `Scroll to switch` nascosti, `tabIndex = -1`, listener di navigazione inattivi.
     - **1 provider:** header `01 / 01`, nome statico del singolo provider, `si__next`, `si__track` e footer `Scroll to switch` / `Next / ...` nascosti, `tabIndex = -1`, nessuna navigazione ciclica superflua.
     - **2 provider:** `01 / 02` / `02 / 02`, barra a `50%`, navigazione ciclica su 2 posizioni, `Next / <CODICE>` con eventuale contatore alert dell'altro provider.
     - **3 provider:** comportamento attuale invariato (`01 / 03`..`03 / 03`, barra a `33.3%`).

4. **Sidebar, Dashboard & Auditor (`src/webview/sidebar.ts`, `src/webview/dashboard.ts`, `src/extension.ts`)**
   - **Sidebar (0 provider):** mostra il selettore in stato informativo + stato dedicato Cyber Nihilism (`No supported AI providers detected on this machine`, con pulsanti `Retry` / `Settings`), nascondendo le 4 sezioni telemetriche vuote.
   - **Dashboard Observatory (0 provider):** nasconde pill/chart/ledger e mostra uno `state-strip` informativo con `REFRESH` e `SETTINGS`. Con **1 provider** nasconde `provOtherEl`.
   - **Dashboard Auditor:** costruisce i controlli scope dinamicamente da `vm.detectedProviders`:
     - **0 provider:** nessun pulsante scope, `RUN AUDIT` disabilitato, `state-strip` informativo.
     - **1 provider:** nessun toggle `ALL` superfluo; scope fissato al singolo provider rilevato.
     - **2–3 provider:** `ALL` + i soli provider rilevati in ordine `CDX → CLD → AGY`; se `this.auditScope` esce da `detectedProviders`, reset automatico a `'all'`.
   - **Comando `sentra.runHarnessAudit` (`src/extension.ts`, `src/ui/controller.ts`):** audita solo `detectedProviders`; se vuoto mostra un messaggio informativo senza aprire un report vuoto.

### File interessati (stima minimale)

- `src/observatory/metrics.ts` (`ObservatorySnapshot.detectedProviders`)
- `src/observatory/observatory.ts` (`probeProviderPresence`, isteresi anti-flapping, esposizione `detectedProviders`, guard su refresh/quota poller)
- `src/monitoring/monitoring.ts` (valutazione limitata a `obsSnap.detectedProviders` + cleanup su rimozione)
- `src/ui/protocol.ts` (estensione ViewModel: `detectedProviders`, `selectedProvider: UiProviderId | null`, `otherProviderAlerts: ProviderAlertSummary | null`)
- `src/ui/viewmodel.ts` (`nextProviderInCycle` dinamico, `buildSidebarViewModel`, `buildDashboardViewModel`, `buildStatusBarState`, firme IPC)
- `src/ui/core.ts` (riconciliazione `selectedProvider`, scope dinamico `triggerAudit`, validazione `selectProvider`)
- `src/ui/controller.ts` e `src/extension.ts` (gestione 0 provider in `runAuditCommand`)
- `src/webview/components.ts` e `media/hud.css` (Swiss Index 0/1/2/3 + `--si-count`)
- `src/webview/sidebar.ts` e `src/webview/dashboard.ts` (stato 0 provider, scope dinamico Auditor)
- `test/observatory.test.ts`, `test/monitoring.test.ts`, `test/ui.test.ts` (nuovi casi di test)

---

## 4. Gestione dei cambiamenti di disponibilità a runtime

- **Installazione / comparsa di un provider:** rilevata al successivo ciclo di refresh (3 s). Il provider entra immediatamente in `detectedProviders` nella posizione canonica (`Codex → Claude Code → Antigravity`). Se prima c'erano 0 provider, viene selezionato automaticamente; altrimenti la selezione attiva dell'utente non viene alterata.
- **Errore transitorio (lock, permessi, I/O):** il probe distingue `EACCES`/`EPERM`/`EBUSY`/`EIO` da `ENOENT`/`ENOTDIR`. In caso di errore di accesso o eccezione di `monitor.refresh()`, il provider **rimane** in `detectedProviders` con `status: 'error'` e `lastError`, evitando qualsiasi flapping dell'interfaccia.
- **Rimozione / disinstallazione di un provider:** per assorbire riscritture atomiche (es. rename temporaneo di `.claude.json`) o brevi glitch del filesystem, un provider già rilevato esce da `detectedProviders` solo dopo **`N = 3` cicli consecutivi** (~9 s) di `ENOENT`/`ENOTDIR` confermato senza sessione attiva. Alla rimozione confermata:
  - il provider viene tolto da `detectedProviders` e i suoi alert in memoria vengono azzerati;
  - se era `selectedProvider`, `SentraUiCore` seleziona il primo provider rimanente (o `null` se 0);
  - se era selezionato nello scope Auditor, lo scope torna a `'all'` (o al singolo provider rimasto);
  - le configurazioni utente (`sentra.contextBudget.<provider>`) restano salvate e intatte.

---

## 5. Strategia di validazione

1. **Test automatici (`npm test`, zero quota reale, filesystem temporaneo / monitor iniettati):**
   - **Observatory (`test/observatory.test.ts`):**
     - Rilevamento con 0, 1, 2 e 3 provider e verifica dell'ordine canonico `codex → claude → antigravity`.
     - Distinzione dei 4 stati (`unavailable`, `no_session`, sessione osservata, `error` da errore I/O non-`ENOENT`).
     - Installazione live a runtime (comparsa directory → ingresso in `detectedProviders`).
     - Anti-flapping: singolo/doppio `ENOENT` transitorio non rimuove il provider; 3 `ENOENT` consecutivi lo rimuovono; errore di accesso mantiene il provider con `status: 'error'`.
   - **Monitoring (`test/monitoring.test.ts`):**
     - Provider non rilevati non producono alert `not_evaluable`.
     - Rimozione confermata di un provider pulisce i suoi alert.
   - **UI & ViewModel (`test/ui.test.ts`):**
     - `SentraUiCore`: scelta iniziale del primo provider rilevato, `selectedProvider === null` con 0 provider, riallineamento su rimozione, rifiuto di `selectProvider` verso provider assente, preservazione di `contextBudget` al rientro del provider.
     - `buildStatusBarState`: aggregazione corretta su 0, 1, 2, 3 provider (nessun falso `PARTIAL` dovuto a provider non installati).
     - `buildSidebarViewModel` / `buildDashboardViewModel`: proiezione `detectedProviders`, `otherProviderAlerts` (null per 0–1 provider, ciclico su 2–3), stato 0 provider.
     - `triggerAudit`: default su `detectedProviders`, intersezione con scope richiesto, no-op sicuro con 0 provider.
2. **Verifica statica e build:** `npm run typecheck`, `npm run build`, `npm test`.
3. **Verifica manuale in Extension Development Host:** controllo visuale Cyber Nihilism della Sidebar (Swiss Index 0/1/2/3), Dashboard Observatory, Dashboard Auditor e Status Bar.

---

## 6. Decisioni approvate e stato implementazione

1. **OQ1 (approvata):** `~/.gemini/config` esclusa dalla detection Antigravity (usate solo `~/.gemini/antigravity` e `~/.gemini/antigravity-cli`).
2. **OQ2 (approvata):** isteresi di `3` cicli consecutivi di assenza confermata (`ENOENT`/`ENOTDIR`) prima della rimozione di un provider precedentemente rilevato; qualsiasi esito `'present'` o `'error'` azzera il contatore.
3. **OQ3 (approvata):** notifica informativa VS Code (`Sentra: no supported AI providers detected on this machine.`) quando viene richiesto `sentra.runHarnessAudit` con 0 provider rilevati.
4. **OQ4 (approvata):** corretto `providerDisplayName()` in `src/auditor/report.ts` per emettere `'Antigravity'` nel report Markdown.

### Esito verifica (Review, Validation & Closure)

- **Finding risolti in review:**
  1. Reset completo di `ProviderSessionMonitor.reset()` (e `lastIngestedAgyQuotaAtMs`) alla rimozione confermata, eliminando residui di sessione/metriche/quota alla ricomparsa del provider.
  2. `isObservatoryInitializing()` aggiornato da `.every()` a `.some()` per evitare flash di stato `0 provider` durante `refreshAll()` concorrenti all'avvio.
  3. Invalidazione di audit in-flight e completati in `SentraUiCore` se un provider target viene rimosso durante o dopo l'esecuzione.
  4. Deduplicazione Ponytail dell'isteresi a 3 cicli e del publishing `unavailable` in `UsageObservatory` (`confirmAbsence`, `publishUnavailable`).
  5. Rimozione dei nodi `.si__name--out` residui in `ProviderSelectorWidget.update()` nella transizione rapida `1 → 0`.
- **Validazione DOM & visuale (headless Chrome):** verificati rendering e transizioni dinamiche `0 → 1 → 2 → 3 → 1 → 0` dello Swiss Index (indice, barra 50%/33%, `tabIndex`, `aria-label`, tastiera `ArrowRight`) e degli scope dinamici dell'Auditor (`0/1/2/3`).
- `npm run typecheck`: **PASS**.
- `npm run build`: **PASS**.
- `npm test`: **71/71 PASS** (zero quota reale consumata).
- `npm run package` (`vsce package`): **PASS** (`sentra-0.1.0.vsix`, 75 file, 889.98 KB, 0 warning).

