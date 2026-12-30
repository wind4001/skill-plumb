# Changelog

All notable changes to `skill-plumb` will be documented in this file.

## [0.5.0] - 2026-12-30

### Added
- **Host-Wide First-Turn Context Budget Auditor (`src/context_budget.mjs`, `src/doctor.mjs`, `src/stats.mjs`, `bin/skill-plumb.mjs`)**:
  - Introduces a shared, zero-dependency, read-only host context budget engine emitting a single host-scoped flat `surfaces[]` model (`antigravity`, `codex`, `claude`, `shared`, `workspace`) — aggregating Turn-1 always-on budgets strictly per host without mixing mutually exclusive hosts, and preserving per-host personal skill entries before cross-host deduplication.
  - Audits enabled/disabled host plugins (plugin skills, always-on `rules/*.md`, declared `mcp_config.json` static-eager tools, lazy MCP name index vs. cached MCP ceiling, and disabled-plugin savings), host built-in skills, global rules (`~/.gemini/GEMINI.md`, `~/.gemini/config/rules/*.md`, `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`), and workspace rules (tracked separately).
  - Adds deterministic MCP schema cache ownership (`resolveMcpCacheOwnership`) handling prefixed (`<plugin>_<server>`), unique bare, standalone, cross-plugin prefixed collisions (`ambiguous_conflict`, zero double-billing), disabled-plugin residuals (`disabled_plugin_residual`), and orphaned caches (`orphaned_cache`), measuring schema `.json` sizes via `statSync` only without parsing bodies.
  - Enforces strict per-source hermetic isolation via shared `resolveHostBudgetContext` (`--plugins-dir`, `--plugins-config`, `--builtin-skills-dir`, `--no-host-budget`, plus `--no-mcp` symmetry across both `doctor` and `stats --cache`), `realpath` root containment across plugin subdirectories/manifests, directory symlink & Windows junction enumeration, sensitive filename blocking (`auth.json`, `.env`, `*.pem`/`*.key`), and non-blocking `heavy_enabled_plugin` warnings in `doctor`.
  - Extends `stats --cache` with plugin observability (`observed`, `unobserved`, `no_explicit_tool_usage`, `unobservable`, `disabled`) accumulated prior to legacy `hasActivity` / `isDevSession` filtering (zero pollution of legacy `stats` counts) and signed cold-start reconciliation (`reconciliation_by_adapter` with `signed_delta_tokens` and `overestimated` detection).
- **Direct Eager MCP Tool Attribution (`src/stats/adapters/antigravity.mjs`, `src/stats.mjs`)**:
  - Tracks direct eager MCP calls (`mcp_<server>_<tool>`) alongside `call_mcp_tool` / `list_resources` / `read_resource`, resolving multi-underscore server prefixes cleanly from known MCP server/cache names.

### Fixed
- **Catastrophic ReDoS in `parseFrontmatterDomain` (`src/domains.mjs`)**: Replaced exponential backtracking regex on nested multi-line `metadata:` YAML blocks without `domain:` (which previously hung `doctor`, `inspect`, `sync`, `brief`, and `stats --cache` at 100% CPU) with a linear `O(N)` indentation-aware line scanner that also avoids misreading nested sub-object `domain:` keys.
- **Relative Skill Probe Attribution & Shell Wrapper Unwrapping (`src/stats/adapters/shell_probe.mjs`, `antigravity.mjs`, `codex.mjs`)**: Added a shared quote-aware shell parser supporting `cd` / `Set-Location` / `Push-Location` / `Pop-Location` (including chained `cd <skill>; cd scripts`), outer wrapper unwrapping (`bash/sh -c/-lc`, `wsl -- bash -lc`, `pwsh/powershell -Command`) so inner `cat` / `Copy-Item` calls are never miscounted as probe runs, and extensionless/`.ts` `scripts/` attribution.

## [0.4.0] - 2026-12-14

### Added
- **Hot/Cold Two-Tier Deferred Skill Routing (`src/discovery.mjs`, `src/catalog.mjs`, `src/scorer.mjs`, `src/doctor.mjs`, `bin/skill-plumb.mjs`)**:
  - Auto-discovers host-neutral cold skill directories (`<cwd>/.agents/skills-cold` and `~/.agents/skills-cold`) alongside hot directories, plus repeatable `--cold-skills-dir <dir>` across `doctor`, `scaffold`, `gate`, `sync`, `brief`, `list`, `inspect`, `stats`, and `init-plugin`.
  - Preserves strict hermetic isolation: explicit `--skills-dir` without `--cold-skills-dir` never probes host `~/.agents/skills-cold`.
  - Enforces hot-tier precedence on name collisions (deduplicating identical `realpath` symlinks cleanly) and surfaces distinct physical hot/cold duplicates as non-blocking `duplicate_hot_cold_skill` warnings in `doctor` (`warnings[]`, without escalating clean repos to exit `2`).
  - Extends `source_fingerprint` to cover cold directories and tier transitions; emits `tier` (`"hot" | "cold"`) and readable `skill_md` paths in catalog/`list`/`inspect`, `hot_skills` / `cold_skills` counts in `brief`, and `predicted_tier: "cold"`, `predicted_skill_md`, and `load_hint: "cold_skill_read_md"` when `inspect` matches a cold skill.
- **Host-Agnostic Cold Domain Index (`brief --cold-index`, `init-plugin --include-cold-index`, `renderColdIndexMarkdown`)**:
  - Generates a compact `<!-- SKILL_PLUMB_COLD_INDEX_START --> ... <!-- SKILL_PLUMB_COLD_INDEX_END -->` Markdown navigation block using round-robin representative triggers across cold skills per domain (with graceful empty-block output and quoted `--cold-skills-dir` preservation for custom cold directories).
  - Adds explicit opt-in `--include-cold-index` to `init-plugin` while keeping default templates byte-identical.
- **Read-Only Cross-Host Cache & Cold-Start Telemetry (`skill-plumb stats --cache`)**:
  - Adds `--cache`, `--heavy-miss-tokens` (default `60000`), and `--top-misses` (default `10`) with strict subcommand and dependency validation (`--heavy-miss-tokens` / `--top-misses` require `--cache`; default `stats` output remains 100% backward compatible).
  - Reuses existing single-pass Antigravity & Codex adapters with provider-accurate token math (Antigravity `total = input_tokens + cache_read_tokens`; Codex `uncached = input_tokens - cached_input_tokens` with `total_token_usage` + model/compaction-boundary deduplication), `CHECKPOINT` / `compaction` tracking, and Codex native `session_meta` subagent/fork/resumed detection (`source.subagent`, `forked_from_id`, `history_base`).
  - Reports `by_adapter` (splitting cold main vs resumed/forked main vs subagent first-turn prompt tokens), 6-bucket `idle_decay_buckets`, 5-cause `top_heavy_misses` (`model_switch`, `checkpoint_compaction`, `idle_timeout`, `short_gap_eviction`, `partial_suffix_eviction` via `delta_prompt_tokens`), true `top_large_payloads`, and `cold_start_skills_footprint` (hot-only prompt footprint, `cold_saved_chars` / `cold_saved_est_tokens`, `demote_candidates`, `promote_candidates` at `sessions_read >= 3`, and `tier_coverage_note`).

### Changed
- **Colloquial CJK & Meta-Skill Routing Recall (`src/scorer.mjs`, `src/domains.mjs`)**: Removed `'skill'` from `ASCII_STOP` so meta-skill queries (e.g., skill auditing/creation/capture) reliably match `meta_collab`, expanded `CJK_STOP_GRAMS` to filter uninformative Chinese pronouns/demonstratives, and enriched `meta_collab` priors.
- **Cold-Tier Telemetry Regex (`src/stats/adapters/antigravity.mjs`, `src/stats/adapters/codex.mjs`)**: Expanded skill path matching from `skills` to `skills(?:-cold)?` so reads and probe runs inside cold-tier directories are tracked seamlessly.

### Fixed
- **`discoverSkillDirs({ cwd })` Argument Bug (`src/stats.mjs`)**: Fixed `runStats` passing a raw `cwd` string instead of `{ cwd }` to `discoverSkillDirs`, restoring project-local `.agents/skills` discovery when called with a custom `cwd` (covered by an isolated `HOME` regression test).
- **Shared Token Estimator (`src/gate.mjs`)**: Extracted and exported `estimateTextTokens` so `gate`, `doctor`, and `stats --cache` share a single CJK-aware token estimation formula.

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
