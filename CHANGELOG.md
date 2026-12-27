# Changelog

All notable changes to **Sentra** are documented in this file.

## [0.1.1] - 2026-12-03 (updated 2026-12-27)

### Harness Auditor panel (`ADR-007`, added 2026-12-27)
- **Initial context per provider:** the Auditor panel and its reports now show the harness context loaded before the first prompt, without sending a prompt to any model. Sources: the native zero-turn `/context` report for Claude Code, `codex debug prompt-input` for Codex, and the Antigravity CLI catalogs plus the per-category breakdown recorded in its latest conversation. Figures are partial estimates, not a measurement of a real first request.
- **Same categories for every provider:** system prompt, system tools, MCP/app tools, agents, skills, instructions and other harness text, with `N/A` where a figure is unavailable.
- **CLI selection:** the binaries bundled with the IDE extensions are preferred over the ones on `PATH`, which can report a different context. The report states version and path.
- **Compact Markdown report:** one table per component with estimated tokens, recent use and origin; MCP usage grouped by server. IDs, byte footprints and parser notes remain in the JSON export.
- **Recent utilization:** bounded scan of the latest 50 local sessions per provider.
- **Behaviour change:** the audit now runs the provider CLIs. Sentra changes no configuration, but those CLIs may refresh their own logs, caches and bundled skills.

### Added
- **Agentic Activity & Contextual Alerting (`PF-006`):** Replaced `04 / ATTENTION REQUIRED` in the Sidebar with `04 / AGENTIC ACTIVITY` (2-column KPI grid for `INFERENCES / TURN` and `CACHE READ / 5M`, borderless linear `CACHE READ SHARE` indicator, inline contextual alerts, and an explicit reload notice if host/webview payloads skew after an in-place same-version `.vsix` update), while distributing `context_pressure` and `quota_pressure` directly onto their source sections (`01 / CONTEXT` and `03 / SUBSCRIPTION QUOTA`). Dashboard Preventive Rules Ledger remains intact.

### Removed
- **Status Bar (`PF-006` post-release correction):** Removed the VS Code Status Bar item (`SENTRA · ...`) and its tooltip completely; preventive alerts are surfaced contextually in the Sidebar (including the cross-provider indicator in the Swiss Index) and in full in the Dashboard Preventive Rules Ledger.
- **Manual Context Capacity (`PF-004`):** Added per-provider settings `sentra.contextCapacity.codex`, `sentra.contextCapacity.claude`, and `sentra.contextCapacity.antigravity` (`integer | null`, range `1000`–`10000000`, default `null`) with live in-memory updates.
- **Tracked Session Identity in Sidebar (`PF-002`):** Restored a compact two-row session identity block in the Sidebar HUD displaying workspace/project, session status, current model, short session ID, and `OTHER WS` / `HIST` indicators.

### Changed
- **Sidebar Visual, Chart & Motion Refinement (`PF-005`):** Rebuilt `RecentContextChart` as a persistent SVG with honest `1:1` scaling, scaled the Sidebar context bar and capped upward `sentra.contextBudget.*` edits against manual `sentra.contextCapacity.*`, refined borderless budget controls with `Decode` value animation, migrated quota tick meters to GPU `scaleY`, and eliminated cross-session counter/meter interpolation.
- **Dynamic Provider Discovery (`PF-001`):** Sentra now detects locally installed providers dynamically (with absence hysteresis) instead of assuming all three providers are always present, adapting the Sidebar Swiss Index, Status Bar, Monitoring, and Harness Auditor scope accordingly.
- **Manual Context Capacity Semantics (`PF-004`, `PF-005`):** Removed automatic context window detection; when `sentra.contextCapacity.*` is unconfigured (`null`), `context_pressure` reports `not_evaluable` with no assumed fallback while actual token counters remain unaffected.

### Fixed
- **Claude Code Session Selection Stability (`PF-003`):** Eliminated intermittent session flickering via disjoint progressive tail reading (`32 KB` / `128 KB` / `512 KB`) with UTF-8 boundary handling, monotonic cache preservation with head-hash invalidation, `currentSessionId` candidate retention with exact-tie stickiness, and removal of noisy `progress` events from activity recency.

## [0.1.0] - 2026-11-30

### Added
- Initial public release of Sentra: local, passive Usage Observatory, Preventive Monitoring (6 deterministic rules with hysteresis), Context Budget, Subscription Quota tracking, read-only Harness Auditor, and Cyber Nihilism HUD for Codex, Claude Code, and Antigravity (`ADR-001` through `ADR-009`).
