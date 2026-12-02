# PF-003 — Claude Session Selection Stability

- **Versione target:** `0.1.1`
- **Stato:** `Closed`
- **Fase corrente:** `Closed` (`Proposal → Implementation → Review, Validation & Closure`)
- **Baseline:** commit `dd65a5f`
- **Indice:** [`docs/0.1.1/README.md`](README.md)

## Obiettivo

Eliminare le oscillazioni intermittenti (sfarfallio) della sessione Claude Code selezionata dall'Observatory correggendo la causa nel backend di selezione (`src/core/session-monitor.ts`), preservando integralmente la politica `activity_first` (incluso il tracciamento automatico di nuove sessioni e sessioni riprese in qualsiasi workspace) e lasciando invariata la politica `workspace_first` dell'Harness Auditor.

---

## 1. Root cause ed evidenze

### Backend vs Frontend

L'analisi end-to-end del percorso di pubblicazione (`ProviderSessionMonitor.refresh()` → `UsageObservatory.executeProviderRefresh()` → `publishIfChanged()` → `SentraUiCore.onBackendUpdate()` → `SidebarView` / `DashboardView`) **esclude cause nel frontend o negli aggiornamenti asincroni**:

- `UsageObservatory` esegue un singolo timer periodico (`3 s`) con guardia `inFlight[provider]` che serializza/coalesce le esecuzioni per provider: non esistono race out-of-order tra snapshot dello stesso provider.
- `SentraUiCore` legge lo snapshot in modo sincrono, deduplica tramite `sidebarViewModelSignature()` / `dashboardViewModelSignature()` e aggiorna il DOM in-place.
- Ogni oscillazione visibile corrisponde a un effettivo `switched = true` in `ProviderSessionMonitor.refresh()` (`src/core/session-monitor.ts:1304-1316`), che azzera stato e cursori della sessione attiva e costringe a rileggere integralmente il transcript (fino a ~20 MB) a ogni rimbalzo.

### Root cause primaria (verificata empiricamente su sessioni locali reali)

Le oscillazioni intermittenti sono provocate da una catena deterministica a tre anelli in `src/core/session-monitor.ts`:

1. **Finestra fissa di tail-peek da 32 KB (`TAIL_PEEK_BYTES = 32 * 1024`, `peekLastActivityFromTail()`, righe 324–383):**
   - Per file > 32 KB, `peekLastActivityFromTail()` legge solo gli ultimi 32 KB e scarta la prima riga parziale fino al primo `\n`.
   - Su una sessione Claude Code reale attiva ispezionata in sola lettura (`43927c79-8fa2-4044-8c50-c499447e36fa`, 6.489 righe, ~20 MB), il replay progressivo riga per riga dimostra che **549 scritture su 6.489 (8,5% dell'intera sessione)** fanno restituire `lastActivityAtMs: undefined`:
     - **57 righe singole ≥ 32 KB** (inclusi 12 record `user` da 39–46 KB, 10 `assistant` da 33–52 KB, 7 `api-request-shape` ~89 KB, `api-request-blob` 34–44 KB, `attachment` 63–136 KB): la slice da 32 KB cade interamente dentro una singola riga JSONL e non produce alcuna riga completa parsabile — **persino quando l'ultima riga è un evento `user` o `assistant` autentico**.
     - **492 sequenze consecutive di record non-attività ≥ 32 KB** (picco osservato: **333 KB** consecutivi di `attachment`, `api-request-shape`, `api-request-blob`, `api-request`, `atis-latch`, `session-owner`, `ai-title`, `mode`, `last-prompt`, `queue-operation`, `file-history-snapshot`, `file-history-delta`, `data-flow-records`, `tools-used`). Durante l'attesa della risposta API (5–30 s, cioè più cicli di refresh da 3 s), la coda del file resta in questo stato.
   - Lo stesso effetto si verifica in caso di **flush JSONL parziale** (riga incompleta al momento esatto del poll).

2. **Azzeramento della cache su file append-only (`getCachedTailActivity()`, righe 385–404):**
   - A ogni crescita del file (`size` o `mtimeMs` cambiati), `getCachedTailActivity()` sovrascrive incondizionatamente `cached.lastActivityAtMs` (e `cached.cwd`) con `undefined`, perdendo l'ultimo timestamp di attività valido già osservato sullo stesso file (`ino` invariato e `size >= cached.size`).

3. **Degradazione di rango o fallback su subagent obsoleto (`selectClaudeSession()`, righe 846–897):**
   - Quando `tail.lastActivityAtMs` diventa `undefined` sulla sessione attiva **A**:
     - **Senza subagent recenti nei top 12:** `observedEventTs` diventa `undefined`, quindi **A** viene degradata da `recencySource: 'observed_event'` (rango 0) a `'runtime_active'` (rango 1) o `'mtime_fallback'` (rango 2). Poiché `sourceRank` privilegia strettamente qualsiasi `'observed_event'` rispetto a `'runtime_active'`/`'mtime_fallback'`, **qualsiasi sessione storica/idle B** la cui coda di 32 KB contenga ancora una riga `assistant` corta sottrae immediatamente la selezione ad **A**.
     - **Con un subagent precedente nei top 12:** `observedEventTs` ripiega sul vecchio timestamp del subagent (es. ore prima), permettendo a qualunque altra sessione **B** più recente del subagent di sottrarre la selezione ad **A**.
   - Appena **A** scrive la successiva riga `assistant`/`user` corta (< 32 KB), `peekLastActivityFromTail()` torna a restituire il timestamp recente → **A** risale a rango 0 e riprende la selezione → **oscillazione `A → B → A`**.

### Evidenza quantitativa sull'espansione della finestra (replay su `43927c79`)

| Finestra tail | Miss dopo la prima attività (`6.489` righe) |
|---|---:|
| `32 KB` (attuale) | `549` |
| `128 KB` | `197` |
| `256 KB` | `27` |
| `512 KB` | `0` |

---

## 2. Analisi degli eventi e delle condizioni di selezione

| Area investigata | Osservazione nel codice e sulle sessioni locali | Impatto sullo sfarfallio |
|---|---|---|
| **Eventi di recenza (`extractClaudeActivityTs`)** | Accetta `assistant` (escluso `model === '<synthetic>'`), `user` (escluso `isMeta === true`), `progress`, `tool_result`. | `user` e `assistant` sono corretti. `progress` è però in `IGNORED_TYPES` in `src/providers/claude/parser.ts:78` (0 occorrenze su 40 transcript locali, ma su versioni/hook che lo emettono può far competere heartbeat secondari con turni reali → v. OQ1). |
| **Scritture amministrative/post-chiusura** | `cost-state`, `last-prompt`, `ai-title`, `session-owner`, `atis-latch`, `mode`, `attachment`, `api-request-*`, `file-history-*`. Su transcript locali `cost-state` risulta scritto fino a **35.819 s (~10 ore)** dopo l'ultima attività reale. | Già ignorati da `extractClaudeActivityTs()`, ma oggi causano la root cause primaria spingendo l'ultimo evento valido fuori dai 32 KB — e possono anche espellere la sessione corrente dai top 16 ordinati per `mtimeMs`. |
| **Attività tardiva dei subagent** | Top `CLAUDE_SUBAGENT_PEEK_LIMIT = 12` subagent attribuiti al parent (`subActivityByParent`). Su 80 subagent locali, 0 avevano `mtimeMs > parent.mtimeMs + 1s`. | L'attribuzione al parent è un requisito verificato dai test (`test/session-monitor.test.ts:378-393`). Il bug indiretto avviene quando `tail.lastActivityAtMs` del parent diventa `undefined` e `observedEventTs` retrocede al vecchio timestamp di un subagent concluso. |
| **Alternanza `observed_event` / `runtime_active` / `mtime_fallback`** | `sourceRank`: `observed_event (0) < runtime_active (1) < mtime_fallback (2)`. | Corretto per impedire a PID `idle` o `cost-state` di sovrascrivere attività reale, ma catastrofico quando la sessione attiva perde transitoriamente `tail.lastActivityAtMs` (root cause primaria). |
| **Variazione dell'insieme dei candidati (`candidateIds`)** | Include top `16` transcript per `mtimeMs`, parent dei top `12` subagent, e `runtimeBySession`. | Se la sessione attualmente monitorata non ha un PID live e 16 altri transcript ricevono scritture amministrative (`cost-state`), può uscire da `candidateIds` pur avendo `observedEventTs` più recente. |
| **Aggiornamenti asincroni / pubblicazione snapshot** | Single timer 3 s + `inFlight` guard per provider + publish sincrono deduplicato. | Nessuna race o inconsistenza frontend/IPC. |
| **Sessioni realmente attive in parallelo** | `isActivityFirstAmbiguous()` segnala `ambiguous: true` se due sessioni `observed_event` distano ≤ 5 s entro `ACTIVE_WINDOW_MS`. | Comportamento atteso da `activity_first` (testato in `test/session-monitor.test.ts:395-408`); unico margine da rifinire è il pareggio esatto al millisecondo (`a.updatedAtMs === b.updatedAtMs`). |

---

## 3. Soluzione proposta (minimale, guidata dalla root cause)

Tutte le modifiche restano confinate a `src/core/session-monitor.ts`, senza nuovi timer, dipendenze, scansioni globali, debounce grafici, cooldown arbitrari né priorità al workspace:

### 3.1 Espansione progressiva limitata in `peekLastActivityFromTail()`
- Sostituire la singola lettura fissa da `32 KB` con una scala progressiva limitata sullo stesso `FileHandle` già aperto: **`[32 KB, 128 KB, 512 KB]`**.
- **Fast path invariato:** oltre il 91% delle letture termina al primo passo (`32 KB`, I/O identico a oggi).
- Solo se `lastActivityAtMs === undefined` e `start > 0` (esiste contenuto precedente nel file), si espande a `128 KB` e poi a `512 KB` (upper bound $O(1)$, mai scansione dell'intero file).
- Riduce i miss a freddo sulla sessione reale da 20 MB da **549 → 0**, gestendo sia righe singole > 32 KB sia burst non-attività fino a 512 KB.

### 3.2 Preservazione monotonica in `getCachedTailActivity()`
- Quando il file è cresciuto in append-only (`cached && cached.ino === st.ino && st.size >= cached.size`):
  - Non sovrascrivere mai un `cached.lastActivityAtMs` valido con `undefined`: calcolare `lastActivityAtMs = res.lastActivityAtMs !== undefined ? Math.max(res.lastActivityAtMs, cached.lastActivityAtMs ?? -Infinity) : cached.lastActivityAtMs` (e `cwd = res.cwd ?? cached.cwd`).
  - Se il file viene troncato o sostituito (`st.ino !== cached.ino || st.size < cached.size`), azzerare normalmente la cache con il nuovo risultato `res`.
- **Effetto:** anche davanti a un burst o a una singola riga > 512 KB (es. attachment multimediale) o a un flush JSONL parziale a metà scrittura, la sessione attiva **non perde mai** il proprio rango `observed_event` né retrocede al timestamp di un vecchio subagent.

### 3.3 Preserva la sessione corrente nell'insieme dei candidati (`candidateIds`)
- Passare `currentSessionId?: string` (da `ProviderSessionMonitor.currentSelection?.sessionId`) a `selectClaudeSession()`.
- In `activity_first`, aggiungere `currentSessionId` a `candidateIds` se presente in `transcriptById`.
- **Costo:** zero I/O aggiuntivo quando invariato (hit su `tailCache`), 2 righe di codice; impedisce che scritture amministrative (`cost-state`) su altri file espellano la sessione corrente dal pool dei 16 candidati.

### 3.4 Distinzione esplicita dei quattro scenari operativi

| Scenario | Comportamento con la soluzione proposta |
|---|---|
| **Attività autentica di una nuova sessione o sessione ripresa** | La nuova/ripresa sessione scrive `user`/`assistant` con `observedEventTs` più recente (anche se la riga è > 32 KB) → viene selezionata immediatamente al primo tick utile, indipendentemente dal workspace VS Code. |
| **Attività secondaria o tardiva** | Record amministrativi (`cost-state`, `attachment`, `api-request-*`, `ai-title`, `mode`, `file-history-*`, `isMeta`, `<synthetic>`) non aggiornano `lastActivityAtMs` e non possono più far perdere `lastActivityAtMs` alla sessione attiva. L'attività autentica di un subagent continua ad attribuirsi al proprio parent (requisito esistente). |
| **Indisponibilità temporanea delle evidenze** | Flush JSONL incompleto, riga > 32 KB o burst non-attività vengono assorbiti da espansione progressiva (fino a 512 KB) + preservazione monotonica della cache: nessuna degradazione a `runtime_active`/`mtime_fallback` e nessuno switch spurio. |
| **Concorrenza tra sessioni** | Se due sessioni producono realmente eventi `user`/`assistant` in parallelo, `activity_first` continua a seguire l'evento osservato più recente e imposta `ambiguous: true` (entro 5 s). In caso di pareggio esatto (`a.updatedAtMs === b.updatedAtMs`), si preferisce la `currentSessionId` prima di `workspaceMatch` / `localeCompare` *(v. OQ2)*. |

### Invarianti preservati
- Politica `workspace_first` dell'Harness Auditor (`selectClaudeSession` ramo `else`): **invariata**.
- PF-001 (discovery dinamica provider, 0–3 provider, isteresi) e PF-002 (identità Sidebar): **nessuna modifica, nessuna regressione**.

---

## 4. File interessati (stima minimale)

| File | Intervento |
|---|---|
| `src/core/session-monitor.ts` | Espansione progressiva `[32 KB, 128 KB, 512 KB]` in `peekLastActivityFromTail()`; preservazione monotonica in `getCachedTailActivity()`; passaggio `currentSessionId` a `selectClaudeSession()` (candidati + eventuale tie-break esatto); eventuale allineamento di `progress` in `extractClaudeActivityTs()` (v. OQ1). |
| `test/session-monitor.test.ts` | Nuovi test deterministici su fixture controllate: (1) riga `user`/`assistant` > 32 KB; (2) burst non-attività (`attachment`/`api-request-shape`/`cost-state`) > 32 KB e > 512 KB con `tailCache` attivo; (3) flush parziale JSONL troncato; (4) sessione attiva con subagent storico + coda non-attività > 32 KB (nessuna retrocessione al vecchio subagent); (5) 16+ sessioni con `cost-state` più recente che non espellono `currentSessionId`; (6) switch autentico immediato verso nuova sessione/sessione ripresa in altro workspace; (7) invariante `workspace_first` dell'Auditor. |

Nessuna modifica a `src/observatory/`, `src/ui/`, `src/webview/`, `src/auditor/`, `src/monitoring/` o `package.json`.

---

## 5. Strategia di validazione

1. **Test unitari e di regressione (`npm test`):**
   - Copertura di tutti i 7 scenari sopra in `test/session-monitor.test.ts`, verificando anche zero consumo di quota reale e invarianti PF-001/PF-002.
2. **Replay su transcript reale in sola lettura:**
   - Verifica che su tutte le 6.489 posizioni del transcript locale `43927c79` il numero di oscillazioni/degradazioni da `observed_event` scenda da `549` a `0`.
3. **Smoke test in Extension Development Host / runtime locale:**
   - Monitoraggio continuo di una sessione Claude Code attiva (con altre sessioni storiche presenti) verificando stabilità dell'identità in Sidebar (PF-002) e cambio immediato all'avvio o ripresa di una sessione diversa.
4. **Build & Typecheck:** `npm run typecheck`, `npm run build`, `npm test`.

---

## 6. Decisioni approvate e implementazione

- **OQ1 (approvata):** rimosso `progress` da `extractClaudeActivityTs()` in `src/core/session-monitor.ts` (mantenuti `user` non-meta, `assistant` non-`<synthetic>` e `tool_result`).
- **OQ2 (approvata):** a parità di `recencySource` e `updatedAtMs`, `selectClaudeSession()` preferisce `currentSessionId` prima di `workspaceMatch` / `sessionId.localeCompare`.

### Riepilogo implementazione (`Implemented`)

- **`src/core/session-monitor.ts`:**
  - `peekLastActivityFromTail()` legge ora slice **disgiunti** progressivi `[32 KB, 128 KB, 512 KB]` sullo stesso `FileHandle` (tetto massimo fisico `512 KB` per operazione, zero riletture sovrapposte, ricomposizione sicura byte-for-byte su `Buffer` prima della decodifica UTF-8 tramite `carry`) + hash SHA-256 dei primi `256 B` (`TAIL_HEAD_BYTES`) come **controllo euristico** leggero di riscrittura in-place (non dimostra l'immutabilità dell'intero prefisso oltre i 256 B).
  - `getCachedTailActivity()` preserva monotonicamente `lastActivityAtMs` (`Math.max`) e `cwd` su crescita append-only compatibile con il controllo euristico (`ino` invariato, `size >= cached.size` e match dell'hash di testa); invalida la cache su troncamento, sostituzione o riscrittura rilevata in testa; conserva le evidenze precedenti senza sporcare la cache in caso di errori temporanei di `stat` o lettura I/O, mentre i file realmente rimossi vengono eliminati da `livePaths`.
  - `selectClaudeSession()` riceve `currentSessionId` da `ProviderSessionMonitor.refresh()`, lo mantiene in `candidateIds` finché presente in `transcriptById` e lo usa come tie-break solo a parità esatta di `recencySource` e `updatedAtMs`.
- **`test/session-monitor.test.ts`:** aggiunti 2 test di riproduzione e regressione (payload UTF-8 multibyte ~60 KB a cavallo del confine 32 KB, burst non-attività >32 KB e >512 KB con cache, flush parziali, subagent storico, `progress` ignorato, riscrittura in-place con stesso inode, 18 `cost-state` senza espulsione di `currentSessionId`, tie-break esatto OQ2, switch immediato su attività più recente, invariante `workspace_first`).

### Review, Validation & Closure (`Closed`)

- **Revisione diff vs `dd65a5f`:** nessun difetto Critical/High; verificata la gestione dei confini JSONL e UTF-8 multibyte (`0x0a` su `Buffer` grezzo), la limitazione della cache (`livePaths` + `reset()`), l'assenza di regressioni sugli helper condivisi con Codex e Antigravity e l'invarianza di `workspace_first`. Rifiniti i commenti in codice sull'hash di testa come controllo euristico ed esteso il test con payload UTF-8 multibyte a cavallo dei 32 KB.
- **Replay sul transcript reale (`43927c79`, 6.717 righe, 20,8 MB):** `567` miss a 32 KB → **`0` miss fisici** a 512 KB e **`0` perdite effettive** dopo cache (fast path 32 KB nel 91,55% dei casi, media `~51,1 KB` per file modificato, `0 B` a riposo).
- **Smoke test prolungato read-only (10 cicli × 3 s su `~/.claude`, 241 transcript + 80 subagent):** cold start `290,1 ms` (`9` file, `23,5 MB`); steady-state (cicli 2–10): **`0` switch**, **`0` file riletti** (`9/9` skipped, `0 B`), media `92,1 ms`, max `120,9 ms`; selezione stabile su `43927c79-8fa` (`activity_recent`).
- **Build, test e packaging:** `npm run typecheck` PASS, `npm run build` PASS, `npm test` **74/74 PASS** (`1,41 s`), `npm run package` PASS (`sentra-0.1.0.vsix`, 75 file, `892,13 KB`, 0 warning).
- **Limitazioni residue accettate:** (1) tetto fisico di `512 KB` al cold start se la cache è vuota durante un burst non-attività >512 KB in coda; (2) l'hash SHA-256 sui primi `256 B` è un controllo euristico e non rileva modifiche in-place confinate alla parte centrale del file oltre i primi 256 byte (i transcript Claude sono append-only per costruzione).
