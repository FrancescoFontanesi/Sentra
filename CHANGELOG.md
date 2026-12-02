# Changelog

All notable changes to **Sentra** are documented in this file.

## [0.1.1] - 2026-12-02

### Added
- **Manual Context Capacity (`PF-004`):** Added per-provider settings `sentra.contextCapacity.codex`, `sentra.contextCapacity.claude`, and `sentra.contextCapacity.antigravity` (`integer | null`, range `1000`–`10000000`, default `null`) with live in-memory updates.
- **Tracked Session Identity in Sidebar (`PF-002`):** Restored a compact two-row session identity block in the Sidebar HUD displaying workspace/project, session status, current model, short session ID, and `OTHER WS` / `HIST` indicators.

### Changed
- **Dynamic Provider Discovery (`PF-001`):** Sentra now detects locally installed providers dynamically (with absence hysteresis) instead of assuming all three providers are always present, adapting the Sidebar Swiss Index, Status Bar, Monitoring, and Harness Auditor scope accordingly.
- **Independent Context Budget & Capacity (`PF-004`):** Removed automatic context window detection and decoupled `sentra.contextBudget.*` from `sentra.contextCapacity.*`. When capacity is unconfigured (`null`), `context_pressure` reports `not_evaluable` with no assumed fallback while actual token counters remain unaffected.

### Fixed
- **Claude Code Session Selection Stability (`PF-003`):** Eliminated intermittent session flickering via disjoint progressive tail reading (`32 KB` / `128 KB` / `512 KB`) with UTF-8 boundary handling, monotonic cache preservation with head-hash invalidation, `currentSessionId` candidate retention with exact-tie stickiness, and removal of noisy `progress` events from activity recency.

## [0.1.0] - 2026-11-30

### Added
- Initial public release of Sentra: local, passive Usage Observatory, Preventive Monitoring (6 deterministic rules with hysteresis), Context Budget, Subscription Quota tracking, read-only Harness Auditor, and Cyber Nihilism HUD for Codex, Claude Code, and Antigravity (`ADR-001` through `ADR-009`).
