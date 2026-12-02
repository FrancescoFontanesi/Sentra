# Sentra 0.1.0 — Architecture Decision Records (ADR)

Indice degli Architecture Decision Records della release iniziale `0.1.0`. Torna all'[indice delle versioni](../README.md).

| ID | Titolo | Stato | Riepilogo operativo |
|---|---|---|---|
| [ADR-001](ADR-001-project-bootstrap.md) | Project Bootstrap | Approved | Inizializzazione estensione VS Code TypeScript (`NodeNext`/CJS, `engines.vscode: ^1.101.0`, `node:test`, `vsce`, comando `Sentra: Verify Installation`). |
| [ADR-002](ADR-002-provider-acquisition.md) | Provider Acquisition | Approved | Acquisizione passiva read-only per Codex e Claude Code: lettura JSONL incrementale, Zstandard nativo `node:zlib`, watcher mirato e parser degli eventi nativi. |
| [ADR-003](ADR-003-data-model-persistence.md) | Data Model & Session-Centric State | Approved | Modello dati canonico, normalizzazione token, deduplicazione/riconciliazione idempotente e monitoraggio in memoria circoscritto alla sessione corrente per provider (nessuna persistenza globale). |
| [ADR-004](ADR-004-usage-observatory.md) | Usage Observatory | Approved | Sottosistema Usage Observatory integrato nel lifecycle VS Code (`onStartupFinished`, timer unico 3 s, handle read-only): metriche cumulative/agentic, context evolution, burn rate 5 min e subscription usage separata. |
| [ADR-005](ADR-005-preventive-monitoring.md) | Preventive Monitoring | Approved | Sei indicatori deterministici (`context_pressure`, `context_growth`, `repeated_context_processing`, `agentic_intensity`, `consumption_acceleration`, `quota_pressure`) con isteresi, `PreventiveMonitor` passivo su `onDidUpdate` e snapshot read-only frozen. |
| [ADR-006](ADR-006-harness-auditor.md) | Harness Auditor | Approved | Auditing on demand read-only per Codex e Claude Code (`src/auditor/`, `smol-toml@1.9.1` BSD-3-Clause): inventario 7 categorie, footprint 3 assi, 5 classi di sovrapposizione, correlazione runtime deduplicata, report JSON completo / Markdown compatto e comando `sentra.runHarnessAudit`. |
| [ADR-007](ADR-007-ui-ux.md) | UI/UX | Approved | Interfaccia VS Code Cyber Nihilism (`src/ui/`, `src/webview/`, `media/`): Sidebar operativa a 4 sezioni con selettore Swiss Index e Personal Limit, Dashboard (`01 / CONTEXT ANALYSIS`, `01 / PREVENTIVE RULES LEDGER`, `02 / HARNESS AUDITOR`), Status Bar, font locali WOFF2 e zero nuove dipendenze. |
| [ADR-008](ADR-008-antigravity-provider-adapter.md) | Antigravity Provider Adapter | Approved | Integrazione di Antigravity (`antigravity` / `AGY`) come terzo provider: acquisizione ibrida `transcript.jsonl` + `node:sqlite` condizionale read-only su root unificata e legacy, Subscription Quota via CLI `agy -p "/quota"`, Context Budget dedicato, Harness Auditor 7 categorie e UI a 3 provider. |
| ADR-009 | Validation & Release | Approved | Validazione end-to-end multi-provider, aggiornamento screenshot/README/metadata, packaging VSIX (`sentra-0.1.0.vsix`) e rilascio `v0.1.0`. |
