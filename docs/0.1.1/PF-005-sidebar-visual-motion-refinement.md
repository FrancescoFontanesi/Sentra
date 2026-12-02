# PF-005 — Sidebar Visual & Motion Refinement

- **Versione target:** `0.1.1` (revisione post-rilascio)
- **Stato:** `Closed`
- **Fase corrente:** `Closed` (`Proposal → Implementation → Review, Validation & Closure`)
- **Baseline:** commit `4762b1e` (tag `v0.1.1`)
- **Indice:** [`docs/0.1.1/README.md`](README.md)

## Obiettivo

Migliorare la qualità estetica, la gerarchia visiva, il layout adattivo e il motion design della Sidebar di Sentra (`SidebarView`, `RecentContextChart`, `NihilTickMeterWidget`, `media/hud.css`, `src/webview/motion.ts`), preservando integralmente il design **Cyber Nihilism** (ground `#000000`, zero bordi arrotondati, zero card-itis, palette a 1-bit + rosso `--critical`/`--attention` solo per over-limit e Critical) e la correttezza semantica della telemetria, senza modificare acquisizione, riconciliazione, metriche, regole preventive o selezione delle sessioni (`PF-001`–`PF-004` invariati).

---

## 1. Finding confermati dalla review (`better-ui`, `better-layout`, `better-motion`)

| Area | File / Riferimento | Finding confermato |
|---|---|---|
| **WS1 — Grafico** | `src/webview/charts.ts:133-134` | `padL = 36` e `padR = 4` spostano il grafico fuori asse rispetto al bordo sinistro condiviso da header, `.sb-ident` e barra `PERSONAL LIMIT`, sottraendo `40px` (`~12%`) di larghezza utile su sidebar `320–360px`. |
| **WS1 — Scala Y** | `src/webview/charts.ts:7-13, 132` | `niceMax()` usa step `[1.2, 2, 5, 10] × 10^n`: con capacità manuale `256K`/`300K` salta a `500K` lasciando metà grafico vuoto; con capacità molto superiori all'uso (es. `1M` vs `120K`) schiaccia la curva sul fondo. |
| **WS2 — Fit & Spacing** | `media/hud.css:241-248, 470-537`; `src/webview/sidebar.ts:296-314` | Discontinuità brusca `fit=0 → fit=1` (per `1px` di overflow scattano insieme `gap 8→4px`, `.sb-div min-height 21→5px`, KPI `40→32px` e `32→24px`, `margin-bottom 4→0`). Su schermi alti i 4 `.sb-div` (`flex: 1`, `max-height: 85px`) creano fino a `340px` di bande vuote; su pannelli medi `fit=1..4` riducono KPI e dati prima di comprimere il grafico. |
| **WS2 — Overscroll** | `media/hud.css:128-140` | `.shell--sidebar[data-fit='overflow']` usa `overflow-y: auto` senza `overscroll-behavior: contain` e `height: 100vh` invece di `100%`. |
| **WS2 — Gerarchia** | `media/hud.css:145-212, 316-324, 351-360`; `src/webview/sidebar.ts:631, 655-661` | (a) `.sb-ident` è a `8px` da `SCROLL TO SWITCH` senza separazione dal selettore provider; (b) la nota sotto `PERSONAL LIMIT` usa Rajdhani `16px` (`sb-text`), sproporzionata rispetto alla label `11px` e ai dati `13px`; (c) `[ 160K ]` ha scarsa affordance interattiva e rientro ottico sul margine destro; (d) la quota Antigravity ripete il prefisso `ANTIGRAVITY ·` troncando l'orario di reset; (e) in `04 / ATTENTION REQUIRED`, con `0` alert e `lacking > 0` l'aside stampa `None` in contraddizione con `N check(s) have insufficient data`, mentre con `0` alert e `0` `not_evaluable` il footer scompare lasciando la sezione tronca. |
| **WS3 — Motion** | `media/tokens.css:92`; `media/hud.css:361-387, 970, 1002-1081`; `src/webview/motion.ts:130-162`; `src/webview/components.ts:310`; `src/webview/sidebar.ts:357-391` | (a) Conflitto tra `--ease-step: steps(4, end)` (bottoni) e `cubic-bezier(0.2, 0.8, 0.2, 1)` (resto sidebar); (b) `animateCounter()` interpola tra provider/sessioni differenti al cambio tab invece di scattare istantaneamente; (c) `NihilTickMeterWidget` anima `height` (layout reflow) con stagger fisso `i * 10ms` (`370ms` totali, strascico in discesa); (d) barra `PERSONAL LIMIT` priva di transizione su `stepLimit`; (e) `.sb-ident` esclusa da `intro()` e `sb-trace` può riavviarsi se `ResizeObserver`/`fit()` ridisegna l'SVG durante l'intro; (f) `:hover` non racchiuso in `@media (hover: hover)`. |

---

## 2. Soluzioni proposte per workstream

### WS1 — Context Chart (`src/webview/charts.ts`, `media/hud.css`)

1. **Plot full-width e tick interni:**
   - Impostare `padL = 0`, `padR = 0` in `RecentContextChart` per allineare esattamente il grafico al bordo sinistro/destro della colonna di contenuto (barra `PERSONAL LIMIT`, header `RECENT CONTEXT`).
   - Posizionare le etichette di scala **all'interno del grafico, sopra le linee di griglia** (`x = 2`, `text-anchor="start"`, `y = lineY - 3`, `font-size: 10px`, `--ink-muted` / `--ink-disabled`), evitando sovrapposizioni con `WINDOW <cap>` sul bordo destro (`x = W - 2`, `text-anchor="end"`).
   - Con `H < 72`, disegnare solo 2 riferimenti (`0` e top) invece di 3.
2. **Scala verticale adattiva con Context Capacity manuale (PF-004) e zero clipping:**
   - Affinare `niceMax()` con gradini più fitti (`[1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10] × 10^n`) così i valori reali non saltano del `+150%` (`256K → 500K`).
   - Definire `dataMax = Math.max(maxObs, limit ?? 0)` (garantisce **zero clipping** anche quando `maxObs` o `limit` eccedono `validWindow`).
   - Tre casi espliciti per `yMax`:
     - **Capacità non configurata (`validWindow === null`):** `yMax = niceMax(dataMax)` (nessuna linea `WINDOW`).
     - **Capacità configurata e vicina ai dati (`validWindow <= dataMax * 1.6` oppure `dataMax === 0`):** `yMax = validWindow >= dataMax ? validWindow : niceMax(dataMax)`. La linea tratteggiata `WINDOW <cap>` è in scala reale `1:1`; quando `validWindow === yMax`, `padT = 14` evita qualsiasi collisione tra etichetta e curva.
     - **Capacità configurata molto superiore ai dati (`validWindow > dataMax * 1.6` e `dataMax > 0`, es. cap `1M` con uso `120K`):** normalizzare `yMax = niceMax(dataMax * 1.15)` per mantenere la curva leggibile sull'intera altezza, e mostrare il riferimento fuori-scala ancorato al bordo superiore come `↑ WINDOW <cap>` (`--line-strong` tratteggiata al top del plot) finché i dati non rientrano nella fascia `≥ 62.5%` del cap, momento in cui la linea passa automaticamente in scala reale `1:1`.

### WS2 — Layout & Visual Hierarchy (`media/hud.css`, `src/webview/sidebar.ts`)

1. **Revisione `.sb-div` e progressione graduale di `fit()`:**
   - Limitare la crescita dei divisori `.sb-div` (`flex: 0 1 auto`, altezza controllata es. `min-height: 13px`, `max-height: 24px` a `fit=0`, mai `85px` e mai `5px` appiccicato al testo) così lo spazio verticale extra su schermi alti favorisce il grafico (fino al suo `max-height`) e il respiro naturale in fondo senza "scollare" la colonna.
   - Separare l'attuale scalino `fit=0 → 1` in due passi morbidi:
     - `fit=1`: riduce solo spacing (`gap`, margini intestazioni, respiro divisori `24px → 13px`), **mantenendo intatti i font-size KPI**.
     - `fit=2`: riduce i KPI (`40→32px`, `32→24px`) e sposta i dettagli alert in tooltip.
     - Livelli successivi (`3..6` + `overflow`): conservano la degradazione progressiva esistente senza mai perdere numeri, limiti o titoli alert.
2. **Overscroll e container sizing:**
   - Aggiungere `overscroll-behavior: contain` su `.shell--sidebar[data-fit='overflow']` e usare `height: 100%` (con `html, body { height: 100% }` già presente) per evitare scrollbar spurie.
3. **Ancoraggio visivo di `.sb-ident`:**
   - Separare visivamente lo Swiss Index (controllo di navigazione) da `.sb-ident` (identità sessione) mediante un hairline sottile `border-top: var(--stroke-hairline) solid var(--line)` e `padding-top: var(--space-2)` su `.sb-ident` (collassabile a `var(--space-1)` a `fit >= 1`), preservando lo stile piatto senza box.
4. **Nota sotto `PERSONAL LIMIT`:**
   - Cambiare la classe/stile di `limitNoteEl` da `sb-text` (Rajdhani `16px`) a un registro secondario compatto (`12px` / `13px` coerente con `sb-split`, mantenendo `crit-ink` quando over-limit) così la gerarchia `KPI 40px → barra 8px → nota 12-13px` risulta proporzionata.
5. **Affordance del controllo `[ 160K ]`:**
   - Stilizzare `.sb-limitbox .cn-btn--bare` con cornice hairline `1px solid var(--line)` (e bordo `--ink` su `@media (hover: hover)` / `:focus-visible`), padding compatto `1px 6px`, eliminando il rientro negativo asimmetrico e rendendo immediatamente percepibile l'interattività (click / rotella / frecce) senza appesantire il design.
6. **Quota senza prefisso provider ridondante:**
   - In `SidebarView.updateQuota()`, rimuovere l'eventuale prefisso ridondante che coincide con il provider selezionato (es. `ANTIGRAVITY · GEMINI 3 PRO` → `GEMINI 3 PRO`), liberando spazio orizzontale per visualizzare per intero `· RESETS HH:MM` senza troncamento.
   - L'intervento resta locale a `sidebar.ts`, lasciando invariati `viewmodel.ts` e Dashboard.
7. **Chiusura semantica di `04 / ATTENTION REQUIRED`:**
   - **Caso A (`items.length === 0 && lacking === 0`):** aside `ALL CLEAR` + riga compatta `■ All checks nominal` (in `--ink-muted`) e footer `Inspect session ↗` allineato a destra.
   - **Caso B (`items.length === 0 && lacking > 0`):** aside `${lacking} NOT EVALUABLE` (mai `None`!) + riga compatta `□ ${lacking} check(s) have insufficient data` (in registro secondario `12px`, non `16px` Rajdhani) + footer `Inspect session ↗`.
   - **Caso C (`items.length > 0`):** lista alert ordinati Critical-first + eventuale riga `lacking > 0` + footer `Inspect session ↗` / `+N more ↗`.

### WS3 — Motion Design (`media/hud.css`, `src/webview/motion.ts`, `src/webview/components.ts`, `src/webview/sidebar.ts`)

1. **Unificazione delle curve di easing:**
   - Adottare una curva unica `cubic-bezier(0.2, 0, 0, 1)` (esposta come token `--ease-hud` in `media/tokens.css`, lasciando `--ease-step` solo per i flash 1-bit `alert-pulse` / `crit-pulse` o rimuovendola dai bottoni `.cn-btn` / `.si__next`).
   - Proteggere gli stili `:hover` con `@media (hover: hover)`.
2. **Contatori (`animateCounter`) solo intra-provider / intra-sessione:**
   - Estendere `animateCounter(element, nextValue, format, opts?)` con una chiave di contesto (`key?: string`, es. `${provider}:${sessionId}`) o un flag `animate: boolean`:
     - Quando cambia `provider` o `sessionId`, **annullare** qualsiasi animazione in corso (`prev.stop()`) e scrivere **istantaneamente** il nuovo valore reale senza interpolazione.
     - Quando `provider` e `sessionId` coincidono, mantenere l'animazione fluida ease-out (`200ms`) dal valore precedente a quello nuovo.
3. **`NihilTickMeterWidget` su GPU (`transform: scaleY`):**
   - Sostituire l'animazione di `height` con `height: 11px` fisso + `transform-origin: bottom` + `transform: scaleY(0.27)` (spento) / `scaleY(0.91)` (`on`) / `scaleY(1)` (`crit`) / `scaleY(0.55)` (`stale`), evitando reflow di layout.
   - Ridurre la durata da `180ms` a `150ms` con `--ease-hud`.
   - Applicare un micro-stagger (`4ms` per tacca, max `76ms`) **solo** quando il numero di tacche accese aumenta nello stesso provider; rimuovere lo stagger (`0ms`) in discesa e su cambio provider/sessione per una risposta immediata.
4. **Micro-transizioni della barra `PERSONAL LIMIT`:**
   - Aggiungere `transition: width 140ms var(--ease-hud), left 140ms var(--ease-hud)` su `.sb-limit__fill`, `.sb-limit__over`, `.sb-limit__tick`.
   - Aggiungere una classe temporanea (es. `.is-snap`) sul contenitore al cambio provider/sessione per sopprimere la transizione durante lo switch e mantenerla attiva solo su `stepLimit` e aggiornamenti live della stessa sessione.
5. **Fix `SidebarView.intro()` e anti-doppio-redraw SVG:**
   - Includere `this.identEl` nello stagger di `intro()` (subito dopo `this.dial.intro()`, prima di `ctxDiv`).
   - Tracciare in `RecentContextChart` se l'animazione introduttiva della curva (`sb-trace`) è già partita (`introPlayed`), rimuovendo `is-intro` non appena l'SVG viene montato/completato così eventuali resize/fit nei primi `500ms` non riavviano mai la traccia due volte.
6. **Valutazione feedback tattile (`scale(0.96)`):**
   - Applicare `:not(:disabled):active { transform: scale(0.96); }` **selettivamente** solo sui controlli discreti con cornice/hit-area compatta (`.si__next`, `.cn-btn:not(.cn-btn--bare)` e il controllo budget bordato), **non** sui link testuali bare (`DASHBOARD ↗`, `INSPECT SESSION ↗`) né sul nome provider slittante, dove uno scale distorcerebbe l'allineamento tipografico.
7. **Reduced motion & visibilità:**
   - Preservare il guard globale `@media (prefers-reduced-motion: reduce)` in `media/hud.css` (che disabilita `animation` e `transition`) e i check `reducedMotion()` / `document.hidden` / `cancelAllMotion()` in `motion.ts` e `components.ts`.

---

## 3. Raccomandazioni delle skill scartate e motivazioni

| Raccomandazione (Skill) | Decisione | Motivazione |
|---|---|---|
| **Outer radius = inner radius + padding** (`better-ui`) | Scartata | Cyber Nihilism impone `border-radius: 0` globale (`* { border-radius: 0 }`); introdurre raggi violerebbe il design system. |
| **Shadows for elevation / layered `box-shadow`** (`better-ui`) | Scartata | Il linguaggio visivo del progetto è flat 1-bit su ground `#000000` senza elevazione o ombre; i bordi hairline sono intenzionalmente strutturali. |
| **Blur `4px` sugli ingressi/uscite** (`better-motion`) | Scartata | Gli ingressi HUD di Sentra sono nitidi/meccanici (`opacity` + `translateY(6px)` / `scaleX`); il `filter: blur()` contrasta con l'estetica 1-bit ad alto contrasto e aumenta il costo di compositing nel webview. |
| **Libreria Motion / spring fisici JS** (`better-motion`) | Scartata | Vincolo di progetto: zero nuove dipendenze runtime, solo CSS nativo (`cubic-bezier(0.2, 0, 0, 1)`) e Web Animations API / `requestAnimationFrame` già presenti. |
| **Scale `0.96` su tutti i bottoni indistintamente** (`better-motion`) | Applicata selettivamente | Esclusi link testuali bare e aree di scroll/header per evitare jitter ottico sul testo allineato ai margini. |
| **Cross-fade opacity sotto `prefers-reduced-motion`** (`better-motion`) | Scartata | Il reset globale esistente (`animation: none !important; transition: none !important;`) è più prevedibile e coerente con un HUD telemetrico ad aggiornamento frequente. |

---

## 4. File interessati (perimetro Implementation)

- `media/tokens.css` — eventuale token `--ease-hud: cubic-bezier(0.2, 0, 0, 1)`.
- `media/hud.css` — layout `.shell--sidebar`, `.sb-ident`, `.sb-div`, `.sb-limitbox`, `.sb-limit__*`, `.sb-chart__tick`, `.nticks i` (`scaleY`), livelli `data-fit`, `overscroll-behavior: contain`, `@media (hover: hover)`, `:active` selettivo.
- `src/webview/charts.ts` — `RecentContextChart` (`padL = 0`, `padR = 0`, tick interni, `niceMax` affinato, normalizzazione verticale con `validWindow`, stato `introPlayed`).
- `src/webview/sidebar.ts` — livelli `fit()`, `intro()` con `.sb-ident`, reset animazioni su cambio provider/sessione, nota `PERSONAL LIMIT`, rimozione prefisso provider nella quota, chiusura semantica `04 / ATTENTION REQUIRED`.
- `src/webview/components.ts` — `NihilTickMeterWidget` (stagger condizionale + nessuna animazione su cambio provider).
- `src/webview/motion.ts` — `animateCounter` con chiave/flag per skip istantaneo su cambio provider/sessione.
- `test/ui.test.ts` — eventuali test unitari mirati su helper puri (es. normalizzazione scala grafico / sanitizzazione label quota, se estratti o testabili senza DOM).
- `docs/images/01-sidebar-codex.png`, `docs/images/02-sidebar-antigravity.png` — aggiornamento screenshot in fase di chiusura.

*(Nessuna modifica a `src/core/`, `src/providers/`, `src/observatory/`, `src/monitoring/`, `src/auditor/`, `src/extension.ts`, `package.json`.)*

---

## 5. Strategia di validazione

1. **Validazione visuale (Chrome headless sui webview compilati `out/webview/sidebar.js` + `media/hud.css`):**
   - Matrice viewport: larghezze `260px`, `320px`, `360px`, `440px` × altezze `520px`, `700px`, `860px`, `1080px` (verifica tutti i livelli `data-fit=0..6` e `overflow`, assenza di clipping, nessun buco eccessivo nei divisori).
   - Scenari grafico WS1: (a) cap `null` (`not_evaluable`); (b) cap `256K` con uso `161.8K` (scala `1:1` senza vuoto `256K→500K`); (c) cap `200K` con uso `184K` (label `WINDOW 200.0K` non sovrapposta); (d) cap `1M` con uso `120K` (auto-zoom + `↑ WINDOW 1.00M`); (e) uso `240K` > cap `200K` (zero clipping).
   - Scenari `04 / ATTENTION REQUIRED`: (a) 0 alert + 0 `not_evaluable`; (b) 0 alert + 1 `not_evaluable` (default v0.1.1); (c) alert Critical + Warning attivi; (d) Antigravity con `OTHER WS` e quote multi-modello.
   - Verifica `prefers-reduced-motion: reduce` e zoom `150%`/`200%`.
2. **Validazione funzionale e di non-regressione:**
   - `npm run typecheck`, `npm run build`, `npm test` (tutti i 75+ test invariati, zero regressioni su `PF-001`–`PF-004`).
   - Verifica `Extension Development Host` se il mutex InnoSetup di VS Code è libero, altrimenti harness read-only + verifica Chrome headless.
3. **Validazione prestazionale e motion:**
   - Verifica assenza di layout thrashing su `NihilTickMeterWidget` (solo `transform`/`background-color`), assenza di timer/loop permanenti in `motion.ts`, cancellazione immediata di `animateCounter` al cambio provider/sessione e su `document.hidden`, singola esecuzione di `sb-trace` durante resize/fit iniziali.

---

## 6. Decisioni approvate

- **OQ1:** confermata scala ibrida adattiva con soglia `1.6×` e indicazione esplicita `↑ WINDOW <cap>` quando la capacità è fuori scala.
- **OQ2:** `INSPECT SESSION ↗` mantenuto visibile quando esiste una sessione ispezionabile, indipendentemente dagli alert.
- **OQ3:** PF-005 resta nella versione `0.1.1` senza incremento di versione né modifica del tag/release già pubblicati.

---

## 7. Sintesi Implementation & Closure

### Impatto su decisioni precedenti (`ADR-007` e `PF-004`)
- **Aggiornamenti rispetto a [`ADR-007`](../0.1.0/ADR-007-ui-ux-cyber-nihilism-hud.md):** PF-005 aggiorna la realizzazione operativa della Sidebar definita in ADR-007 (mantenendo intatto il documento storico `0.1.0`):
  - **Grafico `RecentContextChart`:** sostituito il redraw completo dell'SVG e il gutter esterno `36px` con un SVG persistente full-width (`padL = 0`), privo di tick numerici sull'asse Y e dotato di auto-zoom adattivo (`1.6×`) e linee tratteggiate disegnate esclusivamente in scala matematica `1:1`.
  - **Controlli e badge Sidebar:** rimosso il bordo `outline` su `HIST` (`muted`), rimosso l'ink-wipe hover sul controllo `[ <limit> ]`, evidenziato in `--critical` il solo valore numerico del budget con animazione `Decode` circoscritta al contenuto delle parentesi quadre.
  - **Spacing, `fit()` e Motion:** limitata la crescita dei divisori `.sb-div` (`13–24px`), separato `fit=1` (spacing) da `fit=2` (KPI), aggiunto `overscroll-behavior: contain`, unificato l'easing su `--ease-hud`, migrato `NihilTickMeterWidget` da `height` a `transform: scaleY` su GPU, eliminata l'interpolazione dei contatori tra provider/sessioni differenti e integrata `.sb-ident` in `intro()`.
- **Aggiornamento rispetto a [`PF-004`](PF-004-manual-context-capacity.md) (OQ1):** su richiesta esplicita in chiusura di PF-005, quando `sentra.contextCapacity.<provider>` è configurata funge da tetto massimo per l'aumento del Context Budget (`stepContextBudget`, `SentraUiCore`, `promptBudget`/`writeBudget`) e da scala `100%` della barra del contesto nella Sidebar (senza sovrascrivere silenziosamente valori preesistenti in `settings.json`).

### Riepilogo interventi finali
- **WS1 (`src/webview/charts.ts`, `media/hud.css`):** `RecentContextChart` con SVG persistente (zero teardown DOM, singolo pass post-`fit()`), plot full-width senza tick numerici sull'asse Y né linea intermedia `gridMid`, scala `1:1` quando `limit`/`window` rientrano entro `1.6×` di `maxObs`, auto-zoom adattivo (`yMin`/`yMax`) con sola indicazione testuale `↑ WINDOW <cap>` quando fuori scala (nessuna linea tratteggiata a coordinate Y fittizie), zero clipping sopra cap.
- **WS2 (`media/hud.css`, `src/webview/sidebar.ts`, `src/ui/{protocol,core,controller}.ts`):** divisori `.sb-div` `13–24px`; `fit=1` separato da `fit=2`; `height: 100%` + `overscroll-behavior: contain`; hairline `--line` sopra `.sb-ident`; nota budget `.sb-limit-note` `12px`; controllo budget borderless con valore numerico in rosso (`crit-ink`) e zero hover wipe; `HIST` borderless (`muted`); barra contesto scalata su `sentra.contextCapacity.<provider>` e cap del budget alla capacità configurata; rimozione prefisso provider ridondante nella quota Sidebar (`stripProviderPrefix`); chiusura semantica di `04 / ATTENTION REQUIRED` con `INSPECT SESSION ↗` sempre visibile su sessioni ispezionabili (revisione del catalogo messaggi demandata a `PF-006`).
- **WS3 (`media/tokens.css`, `media/hud.css`, `src/webview/motion.ts`, `src/webview/components.ts`, `src/webview/sidebar.ts`):** curva condivisa `--ease-hud: cubic-bezier(0.2, 0, 0, 1)`; `animateCounter` con `contextKey` (cancel + snap istantaneo su switch); `decodeElement` con 6 step sul solo valore interno `[ <val> ]` durante lo scroll del budget; `NihilTickMeterWidget` su GPU `transform: scaleY` (`150ms`, stagger `4ms` solo in salita, `.is-snap` su switch); micro-transizione `140ms` sulla barra contesto con `.is-snap` su switch; `.sb-ident` in `intro()` + `playIntroOnce()`; `:active` `scale(0.96)` selettivo sui controlli bordati e `@media (hover: hover)`.

### Verifiche di chiusura
- `npm run typecheck`: **PASS** (`tsconfig.json` + `tsconfig.webview.json`).
- `npm run build` + `npm test`: **75/75 PASS** (inclusi test aggiornati di capping `stepContextBudget` / `setContextBudget` e zero regressioni su `PF-001`–`PF-004`).
- `npm run package`: **PASS** (0 warning, 76 file).
- Verifica visuale e DOM/motion in Chrome headless (`360×860`, `360×1080`, `280×640`, scenari `40K/256K/500K`, `161.8K/160K/256K`, `null`, over-cap, Antigravity `OTHER WS` + multi-quota) superata.
- Versione `0.1.1`, tag `v0.1.1` e release GitHub pubblicata lasciati invariati.
