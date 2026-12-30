# SkillPlumb Architecture & Engineering Lessons

SkillPlumb separates agent workflows into **deterministic zero-dependency scripts** and **thin LLM behavioral contracts** (`SKILL.md`), governed by an external zero-invasion router.

---

## 1. Thin Behavioral Contracts (`SKILL.md`)

A `SKILL.md` file is a contract, not a tutorial:
- **Frontmatter (`name`, `x-domain`, `description`)**:
  - `Use when`: positive triggering criteria.
  - `Not for`: explicit negative exclusions separating sibling skills in the same domain.
- **Line & Byte Budgets**: `<= 150` lines, `<= 9,000` bytes, and no inline fenced code blocks `> 35` lines. `doctor` and `gate` also report `chars` and `est_tokens`, and honor optional positive-integer per-skill `max_bytes` / `max_lines` overrides in `router_overrides.json` (with explicit CLI flags taking precedence). Deep guides, schemas, and examples live in `references/*.md` for on-demand loading.
- **Portability**: Contracts reference `<skill_dir>/scripts/probe_*.mjs` rather than developer-specific absolute filesystem paths.

---

## 2. Deterministic 0 / 1 / 2 Probe Contract

Objective checks (environment validation, secret/PII scanning, `.env` drift, link integrity, dependency audits) belong in zero-dependency Node (`>= 20`) scripts under `scripts/probe_*.mjs` or `scripts/audit_*.mjs`.

| Exit Code | Meaning | Required Agent Behavior |
|---:|---|---|
| `0` | Clean / Ready | Proceed using structured JSON output (`--out` or stdout) |
| `1` | CLI error / missing target / symlink escape | Fix inputs and rerun; never guess past errors |
| `2` | Verified findings or incomplete coverage | Report concrete findings or `scopes_skipped` / `skipped` honestly; never treat skipped checks as zero issues |

All probes must enforce:
- `fs.realpathSync` containment checks (`isWithinRoot`) to reject symlink escapes.
- Strict CLI flag validation (`--help`, reject unknown flags with exit `1`).
- Zero plaintext credential echo (only key names, line numbers, and `[REDACTED]` markers).
- Leading top-level JSON keys (`exit_code`, `exit_meaning`, `scan_completed` — including on `exit 1` errors) and UTF-8 `--out <file>` output instead of PowerShell `>` redirection (avoids UTF-16LE BOM and `exit 2 -> 1` shell collapse; large scanners such as `pre-publish-audit` emit compact stdout summaries preserving `lines_truncated` and cumulative `more_lines`).

---

## 3. Black-Box Gating (`skill-plumb gate`)

`skill-plumb gate <skill_dir>` runs 6 automated checks:
1. **Frontmatter Boundary**: valid YAML frontmatter, `name`, `Use when`, and non-empty `Not for`.
2. **Thinness**: line count, byte size, `chars` / `est_tokens` transparency, and max inline code fence length (honoring per-skill `max_bytes` / `max_lines` overrides in `router_overrides.json` unless overridden by explicit CLI flags).
3. **Links & Path Hygiene**: all local Markdown links resolve inside `<skill_dir>` with zero hardcoded user-home paths.
4. **Probes & Regression Suite**: every `scripts/probe_*.mjs`, `scripts/preflight_*.mjs`, `scripts/eval_all.mjs`, `scripts/audit_all.mjs`, or frontmatter `x-probe:` target (with containment checks) exits `0` on `--help` and `1` on unknown flags; `D-Full` skills with `0` checked probes or non-JSON `exit 1` probe errors emit non-blocking `warnings[]` (`no_probe_script_checked`, `probe_error_not_json`), and every `verify_*.mjs` suite passes in an isolated `os.tmpdir()`.
5. **Routing Smoke Check**: verifies the skill matches its own name/trigger when placed in the live catalog.
6. **Optional Mirror Parity**: opt-in via `--check-mirror <dir>` to verify mirror symlink parity against `<skill_dir>`.

---

## 4. Zero-Invasion Two-Stage Routing

1. **Stage 1 — Direct-Action Guard + Domain Shortlist (`O(domains)`)**:
   - Trivial single-file edits, typo fixes, and simple `git status`/`npm test` commands return `predicted: "NONE"` (`direct_no_tool: true`) with zero skill overhead.
   - Otherwise, queries score against ~12 configurable domain clusters (`DEFAULT_DOMAINS` + optional `domains.json` / `.skill-plumb.json`) and scan only the top 1–3 matching domains.
2. **Stage 2 — Positive Match minus `Not-For` Penalty**:
   - Combines `id`, `aka` aliases, and `use_when` overlap, then subtracts `not_for` overlap (while stripping parenthetical sibling references like `(use sibling-skill)` and excluding the skill's own slug tokens to avoid self-penalties).
   - If two top candidates score within 20% and either lacks `not_for`, `inspect` sets `ambiguous: true` and `recommended_action: "llm_disambiguate_top_candidates"`.
3. **Source-Fingerprinted Auto-Sync & Hot/Cold Deferred Tiers**:
   - `brief`, `list`, and `inspect` compute a SHA-256 fingerprint over hot & cold `SKILL.md` files (`tier + mtimeMs + size`), MCP config, `router_overrides.json`, and `domains.json`, automatically refreshing the cache whenever anything changes.
   - Host-neutral cold directories (`<cwd>/.agents/skills-cold`, `~/.agents/skills-cold`, or repeatable `--cold-skills-dir`) keep rarely used skills out of the host's eager `<skills>` system prompt while staying 100% routable (`predicted_tier: "cold"`, `predicted_skill_md`, `load_hint: "cold_skill_read_md"`). Explicit `--skills-dir` runs without `--cold-skills-dir` remain strictly hermetic and never probe host cold directories.
   - `skill-plumb brief --cold-index` (and opt-in `init-plugin --include-cold-index`) emits a compact `<!-- SKILL_PLUMB_COLD_INDEX_START --> ... <!-- SKILL_PLUMB_COLD_INDEX_END -->` domain trigger block using round-robin per-skill triggers so any host agent knows when to call `inspect`. Hot-tier copies take precedence on name collisions and surface non-blocking `duplicate_hot_cold_skill` warnings in `doctor`.

---

## 5. Read-Only Skill, MCP & Cache Telemetry (`skill-plumb stats`) & Audits (`doctor`)

`skill-plumb stats` audits real session telemetry without modifying logs or registries:
- **Pluggable Adapters & Shared Shell Parser (`src/stats/adapters/antigravity.mjs`, `codex.mjs`, `shell_probe.mjs`)**: Scans local session transcripts across `.agents/skills(?:-cold)?`, `.claude/skills(?:-cold)?`, `.codex/skills(?:-cold)?`, and `.gemini/config/skills(?:-cold)?`, plus both lazy (`call_mcp_tool` / `list_resources` / `read_resource`, `mcp__<server>__<tool>`) and direct eager (`mcp_<server>_<tool>`) MCP tool calls, plugin skill reads, and Antigravity MCP schema reads.
- **Distrust-Tax, Wrapper-Aware Shell Parsing & Tri-State MCP Status**: Tracks `script_source_read_sessions` alongside `sessions_read`, `ref_read_sessions`, `probe_runs`, and per-MCP `ok / errors / unknown` + `schema_reads`. `shell_probe.mjs` performs quote-aware splitting, recursively unwraps outer shell wrappers (`bash/sh -c/-lc`, `wsl -- bash -lc`, `pwsh/powershell -Command`), tracks `cd` / `Set-Location` / `Push-Location` / `Pop-Location` transitions (including chained `cd <skill>; cd scripts`), supports extensionless/`.ts` scripts inside `scripts/`, distinguishes source-reading/non-exec commands from interpreter runs, and marks multi-probe chained commands conservatively as `unknown`.
- **Cross-Host Prompt Cache, Host Context Budget & Plugin Observability (`stats --cache` & `doctor`)**: Single-pass opt-in telemetry (preserving 100% backward compatibility when omitted) reconciling Antigravity and Codex prompt caches (`includes_dev_sessions: true`) alongside `src/context_budget.mjs` — a shared read-only auditor that models Turn-1 surfaces in a single host-scoped flat `surfaces[]` table (`antigravity`, `codex`, `claude`, `shared`, `workspace`, never summing mutually exclusive hosts). Resolves deterministic MCP schema cache ownership (`resolveMcpCacheOwnership`, flagging cross-plugin prefixed collisions, disabled-plugin residuals, and orphaned caches without reading schema JSON bodies), enforces `realpath` containment + symlink/junction enumeration + sensitive-file blocking, classifies plugin observability honestly (`observed` / `unobserved` / `no_explicit_tool_usage` / `unobservable` / `disabled`, accumulating plugin reads before legacy `hasActivity` filtering so non-`--cache` counts stay unchanged), and computes signed cold-start reconciliation (`signed_delta_tokens`, flagging `overestimated` when static > observed).
- **Honest Coverage, Per-Source Isolation & Per-Call Windowing**: Associates tool calls with outputs (FIFO per `call_id` on Codex) before filtering by per-call timestamp (`cutoffMs`)—including dev-session signals—recovers JSON `exit_code: 2` despite PowerShell 5.1 exit-code folding, enforces strict per-source fixture isolation via shared `resolveHostBudgetContext` (including `--no-host-budget` and `--no-mcp` symmetry), and exits `2` (`incomplete_coverage`) whenever log `scopes_skipped > 0` or `unparsed_lines > 0`.
- **Read-Only MCP, Plugin & Tier Audits (`doctor`)**: Checks enabled MCP servers for broken absolute `command` / `--executable-path` / entry script paths (`mcp_broken_path`, home-redacted), schema budget bloat (`mcp_schema_bloated`), unreadable cache errors (`mcp_schema_read_error`), same-host cache observation gaps (`mcp_not_observed_in_cache`), and non-blocking `duplicate_hot_cold_skill` / `heavy_enabled_plugin` warnings while preserving hermetic isolation for explicit fixtures.

---

## 6. Production Lessons Preserved (`v0.1.0` – `v0.5.0`)

1. **Windows Node `.cmd`/`.bat` `EINVAL` Trap**: On Windows (especially Node 24+), invoking `.cmd` / `.bat` shims directly via `execFileSync` throws `EINVAL`. Use `execSafe()` (`src/discovery.mjs`) which wraps `.cmd`/`.bat` invocations through `cmd.exe /d /s /c`.
2. **Non-Array `not_for` Trap in `router_overrides.json`**: A single string `"not_for": "..."` previously got silently ignored by `Array.isArray(...)`. `src/overrides.mjs` emits explicit `override_warnings` (surfaced by `doctor` and `sync`) and coerces non-empty strings so rules never vanish silently.
3. **Third-Party Auto-Resurrecting Skills**: Plugin managers overwrite global `SKILL.md` files on upgrade. Never patch third-party `SKILL.md` files directly — keep custom `domain`, `aka`, `not_for`, and per-skill `max_bytes` / `max_lines` guards in `router_overrides.json`.
4. **Bilingual & Sibling Brand-Token Self-Penalty**: Pure English skills can lose to bilingual siblings unless `aka` aliases are added, and citing a sibling skill like `(use codex-collab)` in `not_for` can penalize the skill itself on `codex`. Stage 2 strips `(use ...)` hints and excludes the candidate's own slug tokens from `not_for` scoring.
5. **Large Repo `--api-only` Mode**: In `examples/oss-eval`, huge repositories support `--api-only` / `--no-clone`, returning exit `2` with explicit `scopes_skipped` instead of forcing multi-GB clones.
6. **Windows PowerShell 5.1 Compatibility**: Cross-platform docs and scripts avoid `&&` chaining (unsupported in PS 5.1), avoid bare `curl` (which aliases `Invoke-WebRequest`), use UTF-8 `--out <file>` instead of `>` redirection (avoids UTF-16LE BOM), read JSON top-level `exit_code` (shells may collapse `exit 2` to `1`), and never append `< $null` / `< /dev/null` to synchronous `skill-plumb inspect`.
7. **Zero-Token Publishing & Auto-Release via GitHub Actions OIDC**: `.github/workflows/publish.yml` uses `permissions: id-token: write` + `contents: write`, Node 24, and `npm >= 11.5.1` to run `npm test`, execute `npm publish --provenance --access public` via npm Trusted Publishing without long-lived `NPM_TOKEN` secrets, and idempotently create the matching GitHub Release from `CHANGELOG.md` (with optional `release_only_tag` backfill via `workflow_dispatch`).
8. **Heterogeneous Provider Cache Accounting & Partial Suffix Eviction**: Antigravity records `input_tokens` (uncached) and `cache_read_tokens` (cached) separately, whereas Codex's `input_tokens` already includes `cached_input_tokens` and fresh Codex sessions start with ~15k shared system-prefix cache hits alongside native `session_meta` (`source.subagent`, `forked_from_id`, `history_base`). Separating `partial_suffix_eviction` (`prev_retention >= 0.5 && delta < threshold`) from true large turn payloads (`delta >= threshold`) prevents server-side tail evictions on 300k–475k contexts from being misclassified as tool payload bloat.
9. **Nested Frontmatter YAML ReDoS Trap**: Regexes like `(?:[ \t]+.*\r?\n)*?` backtrack exponentially across deeply indented lines on third-party skills with 20+ nested `metadata:` YAML lines lacking a `domain:` field, freezing all catalog/doctor commands at 100% CPU. `parseFrontmatterDomain` (`src/domains.mjs`) uses a linear `O(N)` indentation-aware line scan verified under a 2s hard-timeout subprocess test.
10. **Host Context Inflation Beyond Personal Skills & Eager MCP Blind Spots**: In real multi-plugin setups, enabled host plugins (plugin skills + always-on `rules/*.md` + eager MCP tools) and built-in skills can outweigh personal skills by 5–7×, and Antigravity invokes eager MCP tools directly as `mcp_<server>_<tool>` rather than through `call_mcp_tool`. Auditing all host surfaces per-host (`src/context_budget.mjs`) and attributing direct `mcp_<server>_<tool>` calls prevents silent blind spots and false "unused plugin" recommendations.
