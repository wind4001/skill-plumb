# Changelog

All notable changes to `skill-plumb` will be documented in this file.

## [0.3.0] - 2026-12-04

### Added
- **MCP config, binary & schema budget audits in `skill-plumb doctor` (`src/doctor.mjs`, `src/discovery.mjs`)**:
  - `mcp_broken_path` (HIGH): Verifies absolute `command`, `--executable-path` (and binary flags), and entry script args for enabled MCP servers, with user-home path redaction (`~/`).
  - `mcp_schema_bloated` (MEDIUM) & `MCP Schema Footprint` table: Scans host MCP schema caches (`--mcp-schema-dir`, `--max-mcp-tools 15`, `--max-mcp-bytes 12000`; auto-probing is disabled when an isolated `--mcp-cfg` is passed).
  - `mcp_not_observed_in_cache` (LOW) & `mcp_schema_read_error` (MEDIUM): Compares enabled servers against same-host schema caches (including empty/wiped caches) and surfaces unreadable cache directories instead of swallowing errors.
- **MCP usage & schema-read telemetry in `skill-plumb stats` (`src/stats.mjs`, `src/stats/adapters/antigravity.mjs`, `src/stats/adapters/codex.mjs`)**:
  - Tracks `call_mcp_tool` / `list_resources` / `read_resource` (Antigravity) and `mcp__<server>__<tool>` (Codex) with tri-state `ok / errors / unknown` outcomes (missing outputs count as `unknown`, never `ok`).
  - Tracks per-server MCP schema file reads (`schema_reads`, `schema_read_sessions`) and configured MCP servers unobserved within the scanned adapters/window (`unused_mcps`, `mcp_coverage_note`), honoring `--mcp-cfg` and `--no-mcp`.

### Fixed
- **Per-call window filtering & FIFO `call_id` pairing (`antigravity.mjs`, `codex.mjs`)**: Associates tool calls with outputs before applying per-call timestamp window filtering (`cutoffMs`), gates `isDevSession` detection on the same `inWindow` predicate so stale dev turns never exclude recent usage in long-lived sessions, and pairs duplicate `call_id`s FIFO.
- **Conservative chained multi-probe exit-code attribution (`antigravity.mjs`, `codex.mjs`)**: Marks probes inside a single chained command invoking multiple skill scripts as `exitCode: null` (`other/unknown`) instead of misattributing the first JSON `exit_code` to subsequent probes.
- **Per-command flag validation (`bin/skill-plumb.mjs`)**: Rejects `doctor`-only flags (`--mcp-schema-dir`, `--max-mcp-tools`, `--max-mcp-bytes`) with exit `1` when passed to non-`doctor` subcommands.

## [0.2.0] - 2026-12-02

### Added
- **`skill-plumb stats` subcommand (`src/stats.mjs`)**: Read-only usage and distrust-tax (`script_source_read_sessions`) aggregator with pluggable `antigravity` and `codex` session adapters (`--days`, `--adapter`, `--logs-dir`, `--skills-dir`, `--include-dev`, `--json`, `--out`). Covers `.agents/skills`, `.claude/skills`, `.codex/skills`, and `.gemini/config/skills`, distinguishes shell source reads (`cat`/`Get-Content`) from actual probe executions, isolates out-of-window (`< cutoffMs`) logs, recovers JSON `exit_code: 2` despite PowerShell 5.1 shell exit-code folding, excludes dev/refactor sessions by default, and exits `2` (`incomplete_coverage`) whenever `scopes_skipped > 0` or `unparsed_lines > 0`.
- **`x-probe:` frontmatter & Gate 4 `warnings[]` (`src/gate.mjs`)**: Supports explicit `x-probe:` script paths with containment checks and emits non-blocking `warnings[]` (`no_probe_script_checked`, `probe_error_not_json`) for `D-Full` skills.
- **Thinness token visibility & per-skill budget overrides (`src/gate.mjs`, `src/doctor.mjs`, `src/overrides.mjs`)**: Reports `chars` and `est_tokens` metrics on `SKILL.md` and honors positive-integer `max_bytes` / `max_lines` overrides from `router_overrides.json` in both `doctor` and `gate` (invalid values emit `override_schema_warning`).

### Changed
- **`0/1/2` probe contract & `--out` compact summaries**: Standardized `exit_code`, `exit_meaning`, and `scan_completed` as top-level leading keys across `templates/` and `examples/pre-publish-audit` (including `exit 1` errors), reduced `--out` stdout summary size, preserved `lines_truncated` / cumulative `more_lines` in `capGroupedBucket`, and documented `--out` over PowerShell `>` redirection.
- **Chinese literal-edit `detectDirectNoTool` guard (`src/scorer.mjs`)**: Relaxed direct-edit detection for trivial Chinese copy edits while keeping heavy audit intents unblocked; updated `examples/oss-eval/SKILL.md` `Not for` and `templates/plugin/rules/AGENTS.md` (`inspect` requires no stdin redirection).
- **Test isolation**: Passed explicit `domainsPath` fixtures in `tests/test_router.mjs`, `tests/test_doctor.mjs`, and `tests/test_dfactory.mjs` so local `~/.config/skill-plumb/domains.json` never leaks into test assertions.

## [0.1.0] - 2026-11-27

### Added
- **Zero-dependency CLI (`skill-plumb`)** built strictly on Node.js `>= 20` built-in modules (`doctor`, `scaffold`, `gate`, `inspect`, `brief`, `list`, `sync`, `init-plugin`).
- **Two-stage `O(domain)` + `Not for` + direct-action router (`inspect`)** with SHA-256 source-fingerprinted cache auto-refresh (`sync`), `router_overrides.json` zero-invasion boundaries, and custom `domains.json` presets.
- **6-Gate black-box skill validator (`gate`)** enforcing frontmatter `Use when` / `Not for` boundaries, `<= 150`-line / `9 KB` thin-contract budgets, relative link & `references/*.md` user-path hygiene, deterministic `0/1/2` probe CLI behavior, `verify_*.mjs` isolation execution, and live routing smoke checks (plus opt-in `--check-mirror`).
- **Read-only ecosystem health auditor (`doctor`)** auto-discovering Claude Code (`~/.claude/skills`), Codex (`~/.codex/skills`), Antigravity / Gemini (`~/.gemini/config/skills`), `~/.agents/skills`, `./.agents/skills`, and MCP server configs.
- **Scaffolding & templates (`templates/`)** for `D-Full`, `D-Lite`, `Ops-Only`, `probe_*.mjs`, `verify_*.mjs`, and portable host plugins (`init-plugin`).
- **4 verified showcase skills (`examples/`)**: `env-diff-audit`, `oss-eval`, `pre-publish-audit`, and `skill-creator`, plus isolated cross-platform tests in `tests/` (`os.tmpdir()` only).
