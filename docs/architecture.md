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
3. **Source-Fingerprinted Auto-Sync**:
   - `brief`, `list`, and `inspect` compute a SHA-256 fingerprint over `SKILL.md` (`mtimeMs + size`), MCP config, `router_overrides.json`, and `domains.json`, automatically refreshing the cache whenever anything changes.

---

## 5. Read-Only Skill & MCP Telemetry (`skill-plumb stats`) & MCP Audits (`doctor`)

`skill-plumb stats` audits real session telemetry without modifying logs or registries:
- **Pluggable Adapters (`src/stats/adapters/antigravity.mjs`, `codex.mjs`)**: Scans local session transcripts across `.agents/skills`, `.claude/skills`, `.codex/skills`, and `.gemini/config/skills`, plus MCP tool calls (`call_mcp_tool` / `list_resources` / `read_resource` and `mcp__<server>__<tool>`) and Antigravity MCP schema reads.
- **Distrust-Tax, Tri-State MCP Status & Command Classification**: Tracks `script_source_read_sessions` alongside `sessions_read`, `ref_read_sessions`, `probe_runs`, and per-MCP `ok / errors / unknown` + `schema_reads`. Distinguishes shell source-reading commands (`cat`, `Get-Content`, `head`, `sed`) and non-executing file ops (`Copy-Item`, `cp`, `git`) from actual interpreter probe runs, and marks multi-probe chained commands conservatively as `unknown`.
- **Honest Coverage & Per-Call Windowing**: Associates tool calls with outputs (FIFO per `call_id` on Codex) before filtering by per-call timestamp (`cutoffMs`)—including dev-session signals—recovers JSON `exit_code: 2` despite PowerShell 5.1 exit-code folding, isolates out-of-window logs, scopes unobserved MCPs strictly to scanned adapters/windows, and exits `2` (`incomplete_coverage`) whenever `scopes_skipped > 0` or `unparsed_lines > 0`.
- **Read-Only MCP Audits (`doctor`)**: Checks enabled MCP servers for broken absolute `command` / `--executable-path` / entry script paths (`mcp_broken_path`, home-redacted), schema budget bloat (`mcp_schema_bloated`), unreadable cache errors (`mcp_schema_read_error`), and same-host cache observation gaps (`mcp_not_observed_in_cache`) while preserving hermetic isolation when explicit `--mcp-cfg` fixtures are supplied.

---

## 6. Production Lessons Preserved (`v0.1.0` – `v0.3.0`)

1. **Windows Node `.cmd`/`.bat` `EINVAL` Trap**: On Windows (especially Node 24+), invoking `.cmd` / `.bat` shims directly via `execFileSync` throws `EINVAL`. Use `execSafe()` (`src/discovery.mjs`) which wraps `.cmd`/`.bat` invocations through `cmd.exe /d /s /c`.
2. **Non-Array `not_for` Trap in `router_overrides.json`**: A single string `"not_for": "..."` previously got silently ignored by `Array.isArray(...)`. `src/overrides.mjs` emits explicit `override_warnings` (surfaced by `doctor` and `sync`) and coerces non-empty strings so rules never vanish silently.
3. **Third-Party Auto-Resurrecting Skills**: Plugin managers overwrite global `SKILL.md` files on upgrade. Never patch third-party `SKILL.md` files directly — keep custom `domain`, `aka`, `not_for`, and per-skill `max_bytes` / `max_lines` guards in `router_overrides.json`.
4. **Bilingual & Sibling Brand-Token Self-Penalty**: Pure English skills can lose to bilingual siblings unless `aka` aliases are added, and citing a sibling skill like `(use codex-collab)` in `not_for` can penalize the skill itself on `codex`. Stage 2 strips `(use ...)` hints and excludes the candidate's own slug tokens from `not_for` scoring.
5. **Large Repo `--api-only` Mode**: In `examples/oss-eval`, huge repositories support `--api-only` / `--no-clone`, returning exit `2` with explicit `scopes_skipped` instead of forcing multi-GB clones.
6. **Windows PowerShell 5.1 Compatibility**: Cross-platform docs and scripts avoid `&&` chaining (unsupported in PS 5.1), avoid bare `curl` (which aliases `Invoke-WebRequest`), use UTF-8 `--out <file>` instead of `>` redirection (avoids UTF-16LE BOM), read JSON top-level `exit_code` (shells may collapse `exit 2` to `1`), and never append `< $null` / `< /dev/null` to synchronous `skill-plumb inspect`.
7. **Zero-Token Publishing & Auto-Release via GitHub Actions OIDC**: `.github/workflows/publish.yml` uses `permissions: id-token: write` + `contents: write`, Node 24, and `npm >= 11.5.1` to run `npm test`, execute `npm publish --provenance --access public` via npm Trusted Publishing without long-lived `NPM_TOKEN` secrets, and idempotently create the matching GitHub Release from `CHANGELOG.md` (with optional `release_only_tag` backfill via `workflow_dispatch`).
