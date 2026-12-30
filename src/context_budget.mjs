/**
 * Read-only Host-Wide First-Turn Context Budget Auditor (`src/context_budget.mjs`).
 *
 * Produces a single host-scoped flat truth table `surfaces[]` (no cross-host always-on mixing),
 * deterministic MCP schema cache ownership, per-plugin footprint + observability classification,
 * and signed reconciliation against observed cold-start prompt tokens.
 *
 * Security & Isolation Invariants:
 * - Never reads credential/auth/secret files (`auth.json`, `remote_auth.json`, `.env`, etc.).
 * - Enforces `realpathNative` containment (`isWithinRoot`) against the authorized root on every
 *   walked directory, manifest, rule, and skill file; supports directory symlinks & Windows junctions.
 * - MCP schema `.json` files are measured via `statSync().size` only (never parses/emits bodies).
 * - Whitelisted output schema only (identifiers, counts, byte sizes, token estimates, status codes).
 * - In isolated mode (explicit fixture dirs passed), NEVER auto-probes host `$HOME` surfaces unless
 *   explicitly authorized per-source — including when `--no-host-budget` is passed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseFrontmatter } from './catalog.mjs';
import { collectTieredSkillEntries, realpathNative } from './discovery.mjs';
import { estimateTextTokens } from './gate.mjs';

const MAX_WALK_DEPTH = 4;
const SKIP_SKILL_SUBDIRS = new Set([
  'node_modules',
  '__pycache__',
  'references',
  'scripts',
  'assets',
  'docs',
  'templates',
  'tests',
  'examples',
]);
const MAX_TEXT_FILE_BYTES = 512 * 1024;
const SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|auth\.json|remote_auth\.json|credentials?\.json|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?)$|\.(?:pem|key|p12|pfx)$/i;
export const DEFAULT_HEAVY_PLUGIN_TOKENS = 2500;

function isWithinRoot(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function normSlash(p) {
  return String(p || '').replace(/\\/g, '/');
}

function redactHome(p) {
  const home = normSlash(os.homedir()).replace(/\/+$/, '');
  const n = normSlash(p);
  if (home && n.toLowerCase().startsWith(home.toLowerCase() + '/')) {
    return '~' + n.slice(home.length);
  }
  return n;
}

function safeReadContainedText(filePath, authorizedRootReal, scope, skipped) {
  let real;
  try {
    real = realpathNative(filePath);
  } catch (err) {
    skipped.push({ scope, target: redactHome(filePath), reason: err.code || 'realpath_failed' });
    return null;
  }
  if (authorizedRootReal && !isWithinRoot(authorizedRootReal, real)) {
    skipped.push({ scope, target: redactHome(filePath), reason: 'symlink_escape' });
    return null;
  }
  if (SENSITIVE_BASENAME_RE.test(path.basename(real))) {
    skipped.push({ scope, target: redactHome(filePath), reason: 'sensitive_file_blocked' });
    return null;
  }
  let st;
  try {
    st = fs.statSync(real);
    if (!st.isFile()) return null;
  } catch (err) {
    skipped.push({ scope, target: redactHome(filePath), reason: err.code || 'stat_failed' });
    return null;
  }
  if (st.size > MAX_TEXT_FILE_BYTES) {
    skipped.push({ scope, target: redactHome(filePath), reason: 'file_too_large' });
    return null;
  }
  try {
    return fs.readFileSync(real, 'utf8');
  } catch (err) {
    skipped.push({ scope, target: redactHome(filePath), reason: err.code || 'read_failed' });
    return null;
  }
}

function safeReadContainedJson(filePath, authorizedRootReal, scope, skipped) {
  const raw = safeReadContainedText(filePath, authorizedRootReal, scope, skipped);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    skipped.push({ scope, target: redactHome(filePath), reason: 'invalid_json' });
    return null;
  }
}

/**
 * Resolves host-budget scan scope with strict per-source hermetic isolation.
 * Shared by both `runDoctor` and `runStats` (`--cache`) so both entrypoints compute
 * identical numbers and enforce identical isolation guarantees.
 */
export function resolveHostBudgetContext(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const home = os.homedir();

  const hasExplicitPluginsDir = typeof opts.pluginsDir === 'string';
  const hasExplicitPluginsConfig = typeof opts.pluginsConfigPath === 'string';
  const hasExplicitBuiltinDir = typeof opts.builtinSkillsDir === 'string';
  const hasExplicitRulesFiles = Array.isArray(opts.rulesFiles);
  const hasExplicitSchemaDir = typeof opts.mcpSchemaDir === 'string';

  if (hasExplicitPluginsConfig && !hasExplicitPluginsDir) {
    return { ok: false, error: '--plugins-config requires --plugins-dir' };
  }

  // Validate explicit paths fail-closed (exit 1) BEFORE checking noHostBudget
  let explicitPluginsDir = null;
  if (hasExplicitPluginsDir) {
    if (!opts.pluginsDir.trim()) return { ok: false, error: '--plugins-dir cannot be empty' };
    const abs = path.resolve(cwd, opts.pluginsDir);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      return { ok: false, error: `Plugins directory not found: ${opts.pluginsDir}` };
    }
    explicitPluginsDir = abs;
  }

  let explicitPluginsConfig = null;
  if (hasExplicitPluginsConfig) {
    if (!opts.pluginsConfigPath.trim()) return { ok: false, error: '--plugins-config cannot be empty' };
    const abs = path.resolve(cwd, opts.pluginsConfigPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return { ok: false, error: `Plugins config file not found: ${opts.pluginsConfigPath}` };
    }
    explicitPluginsConfig = abs;
  }

  let explicitBuiltinDir = null;
  if (hasExplicitBuiltinDir) {
    if (!opts.builtinSkillsDir.trim()) return { ok: false, error: '--builtin-skills-dir cannot be empty' };
    const abs = path.resolve(cwd, opts.builtinSkillsDir);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      return { ok: false, error: `Built-in skills directory not found: ${opts.builtinSkillsDir}` };
    }
    explicitBuiltinDir = abs;
  }

  let explicitSchemaDir = null;
  if (!opts.noMcp && hasExplicitSchemaDir) {
    if (!opts.mcpSchemaDir.trim()) return { ok: false, error: '--mcp-schema-dir cannot be empty' };
    const abs = path.resolve(cwd, opts.mcpSchemaDir);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      return { ok: false, error: `MCP schema directory not found: ${opts.mcpSchemaDir}` };
    }
    explicitSchemaDir = abs;
  }

  const explicitRules = [];
  if (hasExplicitRulesFiles) {
    for (const r of opts.rulesFiles) {
      if (!r) continue;
      const p = typeof r === 'string' ? r : r.path;
      const host = typeof r === 'string' ? 'antigravity' : (r.host || 'antigravity');
      const label = typeof r === 'string' ? path.basename(p) : (r.label || path.basename(p));
      if (!p || !String(p).trim()) return { ok: false, error: 'Explicit rules file path cannot be empty' };
      const abs = path.resolve(cwd, p);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        return { ok: false, error: `Rules file not found: ${p}` };
      }
      explicitRules.push({ host, label, path: abs });
    }
  }

  const hasExplicitHostBudget = Boolean(
    hasExplicitPluginsDir ||
    hasExplicitPluginsConfig ||
    hasExplicitBuiltinDir ||
    hasExplicitRulesFiles ||
    hasExplicitSchemaDir
  );

  // INVARIANT: compute `isIsolated` BEFORE `noHostBudget` early return so disabling host budget never widens scanning to live `$HOME`.
  const isIsolated = Boolean(
    (Array.isArray(opts.skillsDirs) && opts.skillsDirs.length > 0) ||
    opts.skillsDir ||
    (Array.isArray(opts.coldSkillsDirs) && opts.coldSkillsDirs.length > 0) ||
    opts.coldSkillsDir ||
    (Array.isArray(opts.logsDirs) && opts.logsDirs.length > 0) ||
    opts.logsDir ||
    typeof opts.mcpCfgPath === 'string' ||
    hasExplicitHostBudget
  );

  if (opts.noHostBudget) {
    return {
      ok: true,
      enabled: false,
      isolated: isIsolated,
      hasExplicitHostBudget,
      reason: 'disabled_by_flag',
      pluginsDir: null,
      pluginsConfigPath: null,
      builtinSkillsDir: null,
      mcpSchemaDir: opts.noMcp ? null : explicitSchemaDir,
      mcpDisabled: Boolean(opts.noMcp),
      globalRulesFiles: [],
      workspaceRulesFiles: [],
    };
  }

  if (isIsolated) {
    const anyExplicitHostSurface = Boolean(
      explicitPluginsDir ||
      explicitBuiltinDir ||
      explicitRules.length > 0 ||
      opts.includeHostBudget === true
    );
    if (!anyExplicitHostSurface) {
      return {
        ok: true,
        enabled: false,
        isolated: true,
        hasExplicitHostBudget,
        reason: 'isolated_fixture_no_host_surfaces',
        pluginsDir: null,
        pluginsConfigPath: null,
        builtinSkillsDir: null,
        mcpSchemaDir: opts.noMcp ? null : explicitSchemaDir,
        mcpDisabled: Boolean(opts.noMcp),
        globalRulesFiles: [],
        workspaceRulesFiles: [],
      };
    }
    return {
      ok: true,
      enabled: true,
      isolated: true,
      hasExplicitHostBudget,
      reason: 'explicit_isolated_surfaces',
      pluginsDir: explicitPluginsDir,
      pluginsConfigPath: explicitPluginsConfig,
      builtinSkillsDir: explicitBuiltinDir,
      mcpSchemaDir: opts.noMcp ? null : explicitSchemaDir,
      mcpDisabled: Boolean(opts.noMcp),
      globalRulesFiles: explicitRules,
      workspaceRulesFiles: [],
    };
  }

  // Non-isolated default host auto-discovery
  const defaultPluginsDir = path.join(home, '.gemini', 'config', 'plugins');
  const defaultPluginsCfg = path.join(home, '.gemini', 'config', 'config.json');
  const defaultBuiltinDir = path.join(home, '.gemini', 'antigravity', 'builtin', 'skills');
  const defaultSchemaDir = path.join(home, '.gemini', 'antigravity', 'mcp');

  const globalRulesFiles = [];
  const globalRuleSpecs = [
    { host: 'antigravity', label: '~/.gemini/GEMINI.md', file: path.join(home, '.gemini', 'GEMINI.md') },
    { host: 'claude', label: '~/.claude/CLAUDE.md', file: path.join(home, '.claude', 'CLAUDE.md') },
    { host: 'codex', label: '~/.codex/AGENTS.md', file: path.join(home, '.codex', 'AGENTS.md') },
  ];
  for (const spec of globalRuleSpecs) {
    try {
      if (fs.existsSync(spec.file) && fs.statSync(spec.file).isFile()) {
        globalRulesFiles.push({ host: spec.host, label: spec.label, path: spec.file });
      }
    } catch { /* ignore */ }
  }
  const geminiRulesDir = path.join(home, '.gemini', 'config', 'rules');
  try {
    if (fs.existsSync(geminiRulesDir) && fs.statSync(geminiRulesDir).isDirectory()) {
      const rootReal = realpathNative(geminiRulesDir);
      for (const ent of fs.readdirSync(rootReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!ent.name.endsWith('.md')) continue;
        const full = path.join(rootReal, ent.name);
        try {
          const real = realpathNative(full);
          if (isWithinRoot(rootReal, real) && fs.statSync(real).isFile()) {
            globalRulesFiles.push({ host: 'antigravity', label: `~/.gemini/config/rules/${ent.name}`, path: real });
          }
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }

  const workspaceRulesFiles = [];
  for (const wf of ['AGENTS.md', 'CLAUDE.md']) {
    const full = path.join(cwd, wf);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        workspaceRulesFiles.push({ host: 'workspace', label: `./${wf}`, path: full });
      }
    } catch { /* ignore */ }
  }

  return {
    ok: true,
    enabled: true,
    isolated: false,
    hasExplicitHostBudget: false,
    reason: 'default_host_discovery',
    pluginsDir: fs.existsSync(defaultPluginsDir) && fs.statSync(defaultPluginsDir).isDirectory() ? defaultPluginsDir : null,
    pluginsConfigPath: fs.existsSync(defaultPluginsCfg) && fs.statSync(defaultPluginsCfg).isFile() ? defaultPluginsCfg : null,
    builtinSkillsDir: fs.existsSync(defaultBuiltinDir) && fs.statSync(defaultBuiltinDir).isDirectory() ? defaultBuiltinDir : null,
    mcpSchemaDir: opts.noMcp
      ? null
      : (fs.existsSync(defaultSchemaDir) && fs.statSync(defaultSchemaDir).isDirectory() ? defaultSchemaDir : null),
    mcpDisabled: Boolean(opts.noMcp),
    globalRulesFiles,
    workspaceRulesFiles,
  };
}

/**
 * Maps a skill directory root to its host affinity.
 * Standard cross-host `.agents/skills` maps to `'shared'`.
 */
export function inferSkillRootHost(sourceRoot) {
  const n = normSlash(sourceRoot).toLowerCase().replace(/\/+$/, '');
  if (n.endsWith('/.gemini/config/skills') || n.endsWith('/.gemini/config/skills-cold')) return 'antigravity';
  if (n.endsWith('/.codex/skills') || n.endsWith('/.codex/skills-cold')) return 'codex';
  if (n.endsWith('/.claude/skills') || n.endsWith('/.claude/skills-cold')) return 'claude';
  return 'shared';
}

/**
 * Collects personal hot/cold skill entries grouped independently per host bucket so two distinct
 * hosts installing different same-named skills do not shadow each other's budget.
 */
function collectPerHostPersonalSkillEntries({ hotDirs = [], coldDirs = [] } = {}) {
  const byHostDirs = new Map();
  const ensureBucket = (h) => {
    let b = byHostDirs.get(h);
    if (!b) {
      b = { hot: [], cold: [] };
      byHostDirs.set(h, b);
    }
    return b;
  };
  for (const d of hotDirs) ensureBucket(inferSkillRootHost(d)).hot.push(d);
  for (const d of coldDirs) ensureBucket(inferSkillRootHost(d)).cold.push(d);

  const out = [];
  for (const [host, dirs] of byHostDirs.entries()) {
    const tiered = collectTieredSkillEntries({ hotDirs: dirs.hot, coldDirs: dirs.cold });
    for (const e of tiered.entries) {
      out.push({ ...e, _budgetHost: host });
    }
  }
  return out;
}

function collectSkillsUnderDir(rootDir, scope, skipped, authorizedRootReal = null) {
  const results = [];
  let startReal;
  try {
    startReal = realpathNative(rootDir);
  } catch (err) {
    skipped.push({ scope, target: redactHome(rootDir), reason: err.code || 'realpath_failed' });
    return results;
  }
  const boundaryRoot = authorizedRootReal || startReal;
  if (!isWithinRoot(boundaryRoot, startReal)) {
    skipped.push({ scope, target: redactHome(rootDir), reason: 'symlink_escape' });
    return results;
  }
  try {
    if (!fs.statSync(startReal).isDirectory()) return results;
  } catch (err) {
    skipped.push({ scope, target: redactHome(rootDir), reason: err.code || 'stat_failed' });
    return results;
  }

  const seenReal = new Set();
  function walk(dir, depth) {
    if (depth > MAX_WALK_DEPTH) {
      skipped.push({ scope, target: redactHome(dir), reason: 'max_depth_exceeded' });
      return;
    }
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      skipped.push({ scope, target: redactHome(dir), reason: err.code || 'readdir_failed' });
      return;
    }
    for (const ent of ents) {
      if (ent.name.startsWith('.') || SKIP_SKILL_SUBDIRS.has(ent.name.toLowerCase())) continue;
      const full = path.join(dir, ent.name);
      let real;
      try {
        real = realpathNative(full);
        if (!isWithinRoot(boundaryRoot, real)) {
          skipped.push({ scope, target: redactHome(full), reason: 'symlink_escape' });
          continue;
        }
      } catch (err) {
        skipped.push({ scope, target: redactHome(full), reason: err.code || 'realpath_failed' });
        continue;
      }
      let st;
      try {
        st = fs.statSync(real);
      } catch (err) {
        skipped.push({ scope, target: redactHome(real), reason: err.code || 'stat_failed' });
        continue;
      }
      if (st.isDirectory()) {
        walk(real, depth + 1);
      } else if (st.isFile() && ent.name === 'SKILL.md') {
        if (seenReal.has(real)) continue;
        seenReal.add(real);
        const raw = safeReadContainedText(real, boundaryRoot, scope, skipped);
        if (raw === null) continue;
        const fm = parseFrontmatter(raw);
        const fallbackName = path.basename(path.dirname(real));
        const displayName = fm.name || fallbackName;
        const injectedLine = `- ${displayName} (${real}): ${fm.description || ''}`;
        const est = estimateTextTokens(injectedLine);
        results.push({
          name: displayName,
          chars: est.chars,
          est_tokens: est.estTokens,
        });
      }
    }
  }

  walk(startReal, 0);
  return results;
}

function collectPluginRulesUnderDir(rulesDir, scope, skipped, authorizedRootReal = null) {
  const results = [];
  if (!fs.existsSync(rulesDir)) return results;
  let startReal;
  try {
    startReal = realpathNative(rulesDir);
  } catch (err) {
    skipped.push({ scope, target: redactHome(rulesDir), reason: err.code || 'realpath_failed' });
    return results;
  }
  const boundaryRoot = authorizedRootReal || startReal;
  if (!isWithinRoot(boundaryRoot, startReal)) {
    skipped.push({ scope, target: redactHome(rulesDir), reason: 'symlink_escape' });
    return results;
  }
  try {
    if (!fs.statSync(startReal).isDirectory()) return results;
  } catch (err) {
    skipped.push({ scope, target: redactHome(rulesDir), reason: err.code || 'stat_failed' });
    return results;
  }

  let ents;
  try {
    ents = fs.readdirSync(startReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    skipped.push({ scope, target: redactHome(startReal), reason: err.code || 'readdir_failed' });
    return results;
  }
  for (const ent of ents) {
    if (!ent.name.endsWith('.md')) continue;
    const full = path.join(startReal, ent.name);
    const raw = safeReadContainedText(full, boundaryRoot, scope, skipped);
    if (raw === null) continue;
    const est = estimateTextTokens(raw);
    results.push({
      file: ent.name,
      chars: est.chars,
      est_tokens: est.estTokens,
    });
  }
  return results;
}

function inspectMcpCacheDirSizes(mcpSchemaDir, skipped) {
  const cacheMap = new Map();
  if (!mcpSchemaDir) return cacheMap;
  let rootReal;
  try {
    rootReal = realpathNative(mcpSchemaDir);
  } catch (err) {
    skipped.push({ scope: 'mcp_schema_cache', target: redactHome(mcpSchemaDir), reason: err.code || 'realpath_failed' });
    return cacheMap;
  }

  let entries;
  try {
    entries = fs.readdirSync(rootReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    skipped.push({ scope: 'mcp_schema_cache', target: redactHome(rootReal), reason: err.code || 'readdir_failed' });
    return cacheMap;
  }

  for (const ent of entries) {
    // Allow symlinks and Windows junctions; enforce realpath containment + statSync().isDirectory()
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    const dir = path.join(rootReal, ent.name);
    let dirReal;
    try {
      dirReal = realpathNative(dir);
      if (!isWithinRoot(rootReal, dirReal)) {
        skipped.push({ scope: 'mcp_schema_cache', target: redactHome(dir), reason: 'symlink_escape' });
        continue;
      }
      if (!fs.statSync(dirReal).isDirectory()) continue;
    } catch (err) {
      skipped.push({ scope: 'mcp_schema_cache', target: redactHome(dir), reason: err.code || 'realpath_failed' });
      continue;
    }
    let files;
    try {
      files = fs.readdirSync(dirReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      skipped.push({ scope: `mcp_schema_cache:${ent.name}`, target: redactHome(dirReal), reason: err.code || 'readdir_failed' });
      continue;
    }

    const tools = new Map(); // toolName -> bytes (statSync only, never reads contents)
    let instructionsBytes = 0;
    let totalBytes = 0;
    for (const f of files) {
      if (!f.name.endsWith('.json') && f.name !== 'instructions.md') continue;
      if (!f.isFile() && !f.isSymbolicLink()) continue;
      const full = path.join(dirReal, f.name);
      try {
        const fReal = realpathNative(full);
        if (!isWithinRoot(dirReal, fReal)) {
          skipped.push({ scope: `mcp_schema_cache:${ent.name}`, target: redactHome(full), reason: 'symlink_escape' });
          continue;
        }
        const st = fs.statSync(fReal);
        if (!st.isFile()) continue;
        totalBytes += st.size;
        if (f.name === 'instructions.md') {
          instructionsBytes = st.size;
        } else {
          tools.set(f.name.slice(0, -5), st.size);
        }
      } catch (err) {
        skipped.push({ scope: `mcp_schema_cache:${ent.name}`, target: redactHome(full), reason: err.code || 'stat_failed' });
      }
    }

    cacheMap.set(ent.name, {
      cacheKey: ent.name,
      tools,
      toolsCount: tools.size,
      instructionsBytes,
      totalBytes,
      totalEstTokens: Math.ceil(totalBytes / 4),
    });
  }
  return cacheMap;
}

/**
 * Deterministic unique ownership resolver for MCP schema cache directories.
 * Prevents cross-plugin prefixed key collisions (e.g., `a`+`b_c` vs `a_b`+`c`),
 * bare-name collisions, and disabled-plugin shadowing of live standalones.
 */
export function resolveMcpCacheOwnership({ plugins = [], standaloneMcps = [], cacheMap = new Map() } = {}) {
  const standaloneSet = new Set(standaloneMcps);
  const enabledPrefixedClaimants = new Map(); // `${plugin}_${serverKey}` -> pluginName[]
  const allPrefixedClaimants = new Map();
  const enabledBareClaimants = new Map(); // serverKey -> pluginName[]
  const allBareClaimants = new Map();

  for (const p of plugins) {
    for (const srv of p.mcp_servers || []) {
      const prefixed = `${p.name}_${srv.server_key}`;
      const bare = srv.server_key;

      const ap = allPrefixedClaimants.get(prefixed) || [];
      ap.push(p.name);
      allPrefixedClaimants.set(prefixed, ap);

      const ab = allBareClaimants.get(bare) || [];
      ab.push(p.name);
      allBareClaimants.set(bare, ab);

      if (p.enabled) {
        const ep = enabledPrefixedClaimants.get(prefixed) || [];
        ep.push(p.name);
        enabledPrefixedClaimants.set(prefixed, ep);

        const eb = enabledBareClaimants.get(bare) || [];
        eb.push(p.name);
        enabledBareClaimants.set(bare, eb);
      }
    }
  }

  const conflictKeys = new Set();
  for (const [k, list] of enabledPrefixedClaimants.entries()) {
    if (list.length > 1 || standaloneSet.has(k)) conflictKeys.add(k);
  }
  for (const [k, list] of enabledBareClaimants.entries()) {
    if (list.length > 1 || standaloneSet.has(k)) conflictKeys.add(k);
  }

  const byCacheKey = new Map(); // cacheKey -> { ownerType, owner, serverKey, enabled, status }
  const pluginCacheKeys = new Map(); // pluginName -> [{ serverKey, prefixedKey, cacheKey, status, staticEagerTools }]

  // First pass: register standalone enabled MCP ownership (conflicts win over standalone if colliding with enabled plugin)
  for (const mName of standaloneMcps) {
    if (!cacheMap.has(mName)) continue;
    if (conflictKeys.has(mName)) {
      byCacheKey.set(mName, {
        ownerType: 'conflict',
        owner: null,
        serverKey: mName,
        enabled: false,
        status: 'ambiguous_conflict',
      });
    } else {
      byCacheKey.set(mName, {
        ownerType: 'standalone',
        owner: mName,
        serverKey: mName,
        enabled: true,
        status: 'standalone',
      });
    }
  }

  // Second pass: resolve every plugin server deterministically from global claimant counts
  for (const p of plugins) {
    const claimed = [];
    for (const srv of p.mcp_servers || []) {
      const prefixed = `${p.name}_${srv.server_key}`;
      const bare = srv.server_key;
      let resolvedKey = null;
      let status = 'cache_missing';

      if (p.enabled && conflictKeys.has(prefixed)) {
        status = 'ambiguous_conflict';
        if (cacheMap.has(prefixed)) {
          byCacheKey.set(prefixed, {
            ownerType: 'conflict',
            owner: null,
            serverKey: prefixed,
            enabled: false,
            status: 'ambiguous_conflict',
          });
        }
      } else if (cacheMap.has(prefixed)) {
        if (p.enabled) {
          resolvedKey = prefixed;
          status = 'plugin_prefixed';
        } else if (!standaloneSet.has(prefixed) && (enabledPrefixedClaimants.get(prefixed) || []).length === 0) {
          const allPre = allPrefixedClaimants.get(prefixed) || [];
          if (allPre.length === 1) {
            resolvedKey = prefixed;
            status = 'disabled_plugin_residual';
          }
        }
      } else if (cacheMap.has(bare)) {
        if (p.enabled) {
          if (conflictKeys.has(bare)) {
            status = 'ambiguous_conflict';
            byCacheKey.set(bare, {
              ownerType: 'conflict',
              owner: null,
              serverKey: bare,
              enabled: false,
              status: 'ambiguous_conflict',
            });
          } else {
            resolvedKey = bare;
            status = 'plugin_bare_unique';
          }
        } else if (!standaloneSet.has(bare) && (enabledBareClaimants.get(bare) || []).length === 0) {
          const allBare = allBareClaimants.get(bare) || [];
          if (allBare.length === 1) {
            resolvedKey = bare;
            status = 'disabled_plugin_residual';
          }
        }
      }

      if (resolvedKey && !byCacheKey.has(resolvedKey)) {
        byCacheKey.set(resolvedKey, {
          ownerType: 'plugin',
          owner: p.name,
          serverKey: srv.server_key,
          enabled: p.enabled,
          status,
        });
      }
      claimed.push({
        serverKey: srv.server_key,
        prefixedKey: prefixed,
        cacheKey: resolvedKey,
        status,
        staticEagerTools: srv.static_eager_tools || [],
      });
    }
    pluginCacheKeys.set(p.name, claimed);
  }

  for (const cacheKey of cacheMap.keys()) {
    if (!byCacheKey.has(cacheKey)) {
      byCacheKey.set(cacheKey, {
        ownerType: 'orphan',
        owner: null,
        serverKey: cacheKey,
        enabled: false,
        status: 'orphaned_cache',
      });
    }
  }

  return { byCacheKey, pluginCacheKeys, conflictKeys };
}

function measureCacheServerBudget(cacheRec, staticEagerTools = []) {
  const eagerSet = new Set(staticEagerTools);
  let staticEagerCount = 0;
  let staticEagerBytes = 0;
  let lazyToolCount = 0;
  let lazyIndexChars = 0;
  let lazyIndexEstTokens = 0;
  let lazyCeilingBytes = cacheRec.instructionsBytes || 0;

  for (const [toolName, bytes] of cacheRec.tools.entries()) {
    if (eagerSet.has(toolName)) {
      staticEagerCount++;
      staticEagerBytes += bytes;
    } else {
      lazyToolCount++;
      const idxLine = `- ${toolName}\n`;
      const est = estimateTextTokens(idxLine);
      lazyIndexChars += est.chars;
      lazyIndexEstTokens += est.estTokens;
      lazyCeilingBytes += bytes;
    }
  }

  return {
    tools_count: cacheRec.toolsCount,
    static_eager_matched: staticEagerCount,
    static_eager_bytes: staticEagerBytes,
    static_eager_est_tokens: Math.ceil(staticEagerBytes / 4),
    lazy_or_runtime_tools: lazyToolCount,
    lazy_index_chars: lazyIndexChars,
    lazy_index_est_tokens: lazyIndexEstTokens,
    lazy_ceiling_bytes: lazyCeilingBytes,
    lazy_ceiling_est_tokens: Math.ceil(lazyCeilingBytes / 4),
    cached_total_bytes: cacheRec.totalBytes,
    cached_total_est_tokens: cacheRec.totalEstTokens,
  };
}

function createHostSummary() {
  return {
    always_on_est_tokens: 0,
    host_specific_always_on_tokens: 0,
    shared_skills_always_on_tokens: 0,
    lazy_index_est_tokens: 0,
    estimated_turn1_known_tokens: 0,
    lazy_ceiling_est_tokens: 0,
    saved_est_tokens: 0,
    breakdown: {},
  };
}

function addSurfaceToHostSummary(summary, surface, isShared) {
  const tok = Number(surface.est_tokens) || 0;
  const k = surface.kind;
  if (surface.load_mode === 'always') {
    summary.breakdown[k] = (summary.breakdown[k] || 0) + tok;
    summary.always_on_est_tokens += tok;
    if (isShared) summary.shared_skills_always_on_tokens += tok;
    else summary.host_specific_always_on_tokens += tok;
  } else if (surface.load_mode === 'lazy_index') {
    summary.breakdown[k] = (summary.breakdown[k] || 0) + tok;
    summary.lazy_index_est_tokens += tok;
  } else if (surface.load_mode === 'lazy_ceiling') {
    summary.lazy_ceiling_est_tokens += tok;
  } else if (surface.load_mode === 'saved') {
    summary.saved_est_tokens += tok;
  }
}

/**
 * Runs the unified read-only host context budget audit.
 *
 * @param {object} params
 * @param {object} params.budgetCtx - Output of `resolveHostBudgetContext(opts)`
 * @param {string[]} [params.hotSkillDirs] - Hot skill dirs (preferred; preserves per-host entries without cross-host name dedup)
 * @param {string[]} [params.coldSkillDirs] - Cold skill dirs (preferred alongside hotSkillDirs)
 * @param {Array}  [params.skillEntries] - Fallback pre-collected skill entries when hotSkillDirs not provided
 * @param {string[]} [params.standaloneMcps] - Enabled standalone MCP server names
 * @param {string[]} [params.expectedHosts] - Host names to emit in `by_host` when `shared` surfaces exist
 * @param {number} [params.heavyPluginTokens] - Threshold for non-blocking heavy-plugin warning
 */
export function auditHostContextBudget({
  budgetCtx,
  hotSkillDirs = null,
  coldSkillDirs = null,
  skillEntries = [],
  standaloneMcps = [],
  expectedHosts = [],
  heavyPluginTokens = DEFAULT_HEAVY_PLUGIN_TOKENS,
} = {}) {
  if (!budgetCtx || !budgetCtx.enabled) return null;

  const skipped = [];
  const surfaces = [];

  // 1. Personal Hot & Cold Skills (grouped per-host before deduplication so distinct hosts never shadow each other)
  const effectiveSkillEntries = Array.isArray(hotSkillDirs) || Array.isArray(coldSkillDirs)
    ? collectPerHostPersonalSkillEntries({ hotDirs: hotSkillDirs || [], coldDirs: coldSkillDirs || [] })
    : skillEntries;

  const personalHotByHost = new Map();
  const personalColdByHost = new Map();
  for (const entry of effectiveSkillEntries) {
    const raw = safeReadContainedText(entry.mdPath, null, 'personal_skill', skipped);
    if (raw === null) continue;
    const fm = parseFrontmatter(raw);
    const displayName = fm.name || entry.name;
    const injectedLine = `- ${displayName} (${entry.mdPath}): ${fm.description || ''}`;
    const est = estimateTextTokens(injectedLine);
    const host = entry._budgetHost || inferSkillRootHost(entry.sourceRoot);
    const bucketMap = entry.tier === 'cold' ? personalColdByHost : personalHotByHost;
    const acc = bucketMap.get(host) || { count: 0, chars: 0, est_tokens: 0 };
    acc.count++;
    acc.chars += est.chars;
    acc.est_tokens += est.estTokens;
    bucketMap.set(host, acc);
  }
  for (const [host, acc] of personalHotByHost.entries()) {
    surfaces.push({
      host,
      kind: 'hot_skills',
      owner: `personal:${host}`,
      items_count: acc.count,
      chars: acc.chars,
      est_tokens: acc.est_tokens,
      load_mode: 'always',
      status: 'measured',
    });
  }
  for (const [host, acc] of personalColdByHost.entries()) {
    surfaces.push({
      host,
      kind: 'cold_skills_saved',
      owner: `personal:${host}`,
      items_count: acc.count,
      chars: acc.chars,
      est_tokens: acc.est_tokens,
      load_mode: 'saved',
      status: 'measured',
    });
  }

  // 2. Host Built-in Skills (Antigravity)
  if (budgetCtx.builtinSkillsDir) {
    const builtIns = collectSkillsUnderDir(budgetCtx.builtinSkillsDir, 'builtin_skills', skipped);
    const chars = builtIns.reduce((s, x) => s + x.chars, 0);
    const estTokens = builtIns.reduce((s, x) => s + x.est_tokens, 0);
    surfaces.push({
      host: 'antigravity',
      kind: 'builtin_skills',
      owner: 'host:antigravity',
      items_count: builtIns.length,
      chars,
      est_tokens: estTokens,
      load_mode: 'always',
      status: 'measured',
    });
  }

  // 3. Global Host Rules & Workspace Rules
  for (const rf of budgetCtx.globalRulesFiles || []) {
    const raw = safeReadContainedText(rf.path, null, 'global_rules', skipped);
    if (raw === null) continue;
    const est = estimateTextTokens(raw);
    surfaces.push({
      host: rf.host,
      kind: 'user_rules',
      owner: rf.label,
      items_count: 1,
      chars: est.chars,
      est_tokens: est.estTokens,
      load_mode: 'always',
      status: 'measured',
    });
  }
  for (const wf of budgetCtx.workspaceRulesFiles || []) {
    const raw = safeReadContainedText(wf.path, null, 'workspace_rules', skipped);
    if (raw === null) continue;
    const est = estimateTextTokens(raw);
    surfaces.push({
      host: 'workspace',
      kind: 'workspace_rules',
      owner: wf.label,
      items_count: 1,
      chars: est.chars,
      est_tokens: est.estTokens,
      load_mode: 'always',
      status: 'measured',
    });
  }

  // 4. Installed Host Plugins (enabled/disabled via config.json when available)
  let pluginsConfigMap = {};
  if (budgetCtx.pluginsConfigPath) {
    const cfg = safeReadContainedJson(budgetCtx.pluginsConfigPath, null, 'plugins_config', skipped);
    if (cfg && cfg.plugins && typeof cfg.plugins === 'object') {
      pluginsConfigMap = cfg.plugins;
    }
  }

  const rawPlugins = [];
  if (budgetCtx.pluginsDir) {
    let pRootReal = null;
    try {
      pRootReal = realpathNative(budgetCtx.pluginsDir);
    } catch (err) {
      skipped.push({ scope: 'plugins_dir', target: redactHome(budgetCtx.pluginsDir), reason: err.code || 'realpath_failed' });
    }
    if (pRootReal) {
      let ents = [];
      try {
        ents = fs.readdirSync(pRootReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch (err) {
        skipped.push({ scope: 'plugins_dir', target: redactHome(pRootReal), reason: err.code || 'readdir_failed' });
      }
      for (const ent of ents) {
        // Support directory symlinks & Windows junctions while enforcing containment within pRootReal
        if ((!ent.isDirectory() && !ent.isSymbolicLink()) || ent.name.startsWith('.')) continue;
        const pDir = path.join(pRootReal, ent.name);
        let pReal;
        try {
          pReal = realpathNative(pDir);
          if (!isWithinRoot(pRootReal, pReal)) {
            skipped.push({ scope: 'plugins_dir', target: redactHome(pDir), reason: 'symlink_escape' });
            continue;
          }
          if (!fs.statSync(pReal).isDirectory()) continue;
        } catch (err) {
          skipped.push({ scope: 'plugins_dir', target: redactHome(pDir), reason: err.code || 'realpath_failed' });
          continue;
        }

        const cfgEntry = pluginsConfigMap[ent.name];
        const enabled = cfgEntry?.enabled !== false;

        let displayName = ent.name;
        const pjPath = path.join(pReal, 'plugin.json');
        if (fs.existsSync(pjPath)) {
          const pj = safeReadContainedJson(pjPath, pReal, `plugin:${ent.name}:manifest`, skipped);
          if (pj && typeof pj.displayName === 'string' && pj.displayName.trim()) {
            displayName = pj.displayName.trim();
          }
        }

        const skillsDir = path.join(pReal, 'skills');
        const skills = fs.existsSync(skillsDir)
          ? collectSkillsUnderDir(skillsDir, `plugin:${ent.name}:skills`, skipped, pReal)
          : [];
        const rulesDir = path.join(pReal, 'rules');
        const rules = collectPluginRulesUnderDir(rulesDir, `plugin:${ent.name}:rules`, skipped, pReal);
        let hasHooks = false;
        const hooksPath = path.join(pReal, 'hooks.json');
        if (fs.existsSync(hooksPath)) {
          try {
            const hReal = realpathNative(hooksPath);
            hasHooks = isWithinRoot(pReal, hReal) && fs.statSync(hReal).isFile();
          } catch { /* ignore */ }
        }

        // Always read plugin's contained mcp_config.json server declarations (never probes external schema cache when mcpDisabled)
        const mcpServers = [];
        const mcpCfgFile = path.join(pReal, 'mcp_config.json');
        if (fs.existsSync(mcpCfgFile)) {
          const mCfg = safeReadContainedJson(mcpCfgFile, pReal, `plugin:${ent.name}:mcp_config`, skipped);
          const srvObj = mCfg && mCfg.mcpServers && typeof mCfg.mcpServers === 'object' ? mCfg.mcpServers : {};
          for (const sKey of Object.keys(srvObj).sort()) {
            const sDef = srvObj[sKey] || {};
            if (sDef.disabled === true || sDef.enabled === false) continue;
            const staticEagerTools = [];
            if (sDef.tools && typeof sDef.tools === 'object') {
              for (const [tName, tDef] of Object.entries(sDef.tools)) {
                if (tDef && tDef.eager === true) staticEagerTools.push(tName);
              }
            }
            mcpServers.push({
              server_key: sKey,
              static_eager_tools: staticEagerTools.sort(),
            });
          }
        }

        rawPlugins.push({
          name: ent.name,
          display_name: displayName,
          host: 'antigravity',
          enabled,
          has_hooks: hasHooks,
          skills_count: skills.length,
          skills_chars: skills.reduce((s, x) => s + x.chars, 0),
          skills_est_tokens: skills.reduce((s, x) => s + x.est_tokens, 0),
          rules_count: rules.length,
          rules_chars: rules.reduce((s, x) => s + x.chars, 0),
          rules_est_tokens: rules.reduce((s, x) => s + x.est_tokens, 0),
          mcp_servers: mcpServers,
        });
      }
    }
  }

  // 5. MCP Schema Cache Ownership & Eager/Lazy Accounting
  const schemaAvailable = !budgetCtx.mcpDisabled && Boolean(budgetCtx.mcpSchemaDir);
  const cacheMap = schemaAvailable ? inspectMcpCacheDirSizes(budgetCtx.mcpSchemaDir, skipped) : new Map();
  const ownership = resolveMcpCacheOwnership({
    plugins: rawPlugins,
    standaloneMcps: budgetCtx.mcpDisabled ? [] : standaloneMcps,
    cacheMap,
  });

  const pluginsOut = [];
  const heavyPluginWarnings = [];
  const allKnownMcpCacheKeys = new Set();

  for (const p of rawPlugins) {
    const claimedList = ownership.pluginCacheKeys.get(p.name) || [];
    let staticEagerDeclared = 0;
    let staticEagerMatched = 0;
    let staticEagerTokens = 0;
    let lazyIndexTokens = 0;
    let lazyIndexChars = 0;
    let lazyCeilingTokens = 0;
    let cachedMcpTools = 0;
    let cachedMcpTotalTokens = 0;
    let hasConflict = false;
    let hasMissingCache = false;
    const mcpCacheKeys = [];
    const nonConflictingPrefixedKeys = [];

    for (const c of claimedList) {
      staticEagerDeclared += c.staticEagerTools.length;
      if (!ownership.conflictKeys.has(c.prefixedKey)) {
        nonConflictingPrefixedKeys.push(c.prefixedKey);
      }
      if (c.status === 'ambiguous_conflict') {
        hasConflict = true;
        continue;
      }
      if (!c.cacheKey) {
        hasMissingCache = true;
        continue;
      }
      mcpCacheKeys.push(c.cacheKey);
      allKnownMcpCacheKeys.add(c.cacheKey);
      const cacheRec = cacheMap.get(c.cacheKey);
      if (!cacheRec) {
        hasMissingCache = true;
        continue;
      }
      const m = measureCacheServerBudget(cacheRec, c.staticEagerTools);
      cachedMcpTools += m.tools_count;
      staticEagerMatched += m.static_eager_matched;
      staticEagerTokens += m.static_eager_est_tokens;
      lazyIndexChars += m.lazy_index_chars;
      lazyIndexTokens += m.lazy_index_est_tokens;
      lazyCeilingTokens += m.lazy_ceiling_est_tokens;
      cachedMcpTotalTokens += m.cached_total_est_tokens;
    }

    const mcpStatus = p.mcp_servers.length === 0
      ? 'none'
      : (budgetCtx.mcpDisabled
        ? 'mcp_disabled'
        : (hasConflict
          ? 'ambiguous_conflict'
          : (!schemaAvailable
            ? 'schema_unavailable'
            : (hasMissingCache ? 'cache_partial_or_missing' : 'measured'))));

    const mcpMeasured = mcpStatus === 'measured' || mcpStatus === 'cache_partial_or_missing';
    const potentialAlwaysOn = p.skills_est_tokens + p.rules_est_tokens + (mcpMeasured ? staticEagerTokens : 0);
    const potentialTurn1Known = potentialAlwaysOn + (mcpMeasured ? lazyIndexTokens : 0);
    const alwaysOnTokens = p.enabled ? potentialAlwaysOn : 0;
    const turn1KnownTokens = p.enabled ? potentialTurn1Known : 0;
    const savedTokens = p.enabled ? 0 : (p.skills_est_tokens + p.rules_est_tokens);

    if (p.enabled) {
      if (p.skills_count > 0) {
        surfaces.push({
          host: p.host,
          kind: 'plugin_skills',
          owner: `plugin:${p.name}`,
          items_count: p.skills_count,
          chars: p.skills_chars,
          est_tokens: p.skills_est_tokens,
          load_mode: 'always',
          status: 'measured',
        });
      }
      if (p.rules_count > 0) {
        surfaces.push({
          host: p.host,
          kind: 'plugin_rules',
          owner: `plugin:${p.name}`,
          items_count: p.rules_count,
          chars: p.rules_chars,
          est_tokens: p.rules_est_tokens,
          load_mode: 'always',
          status: 'measured',
        });
      }
      if (mcpMeasured && staticEagerTokens > 0) {
        surfaces.push({
          host: p.host,
          kind: 'plugin_mcp_static_eager',
          owner: `plugin:${p.name}`,
          items_count: staticEagerMatched,
          chars: staticEagerTokens * 4,
          est_tokens: staticEagerTokens,
          load_mode: 'always',
          status: mcpStatus,
        });
      }
      if (mcpMeasured && lazyIndexTokens > 0) {
        surfaces.push({
          host: p.host,
          kind: 'plugin_mcp_lazy_index',
          owner: `plugin:${p.name}`,
          items_count: cachedMcpTools - staticEagerMatched,
          chars: lazyIndexChars,
          est_tokens: lazyIndexTokens,
          load_mode: 'lazy_index',
          status: mcpStatus,
        });
      }
      if (mcpMeasured && lazyCeilingTokens > 0) {
        surfaces.push({
          host: p.host,
          kind: 'plugin_mcp_lazy_ceiling',
          owner: `plugin:${p.name}`,
          items_count: cachedMcpTools - staticEagerMatched,
          chars: lazyCeilingTokens * 4,
          est_tokens: lazyCeilingTokens,
          load_mode: 'lazy_ceiling',
          status: mcpStatus,
        });
      }
      if (turn1KnownTokens >= heavyPluginTokens) {
        heavyPluginWarnings.push({
          kind: 'heavy_enabled_plugin',
          severity: 'warning',
          skill: `plugin:${p.name}`,
          plugin: p.name,
          est_tokens: turn1KnownTokens,
          threshold_tokens: heavyPluginTokens,
          detail: `Enabled plugin "${p.name}" injects ~${turn1KnownTokens} est Turn-1 tokens (skills: ~${p.skills_est_tokens}, rules: ~${p.rules_est_tokens}${mcpMeasured ? `, static eager/index MCP: ~${staticEagerTokens + lazyIndexTokens}` : ''}; threshold: ${heavyPluginTokens})`,
        });
      }
    } else if (savedTokens > 0) {
      surfaces.push({
        host: p.host,
        kind: 'disabled_plugin_saved',
        owner: `plugin:${p.name}`,
        items_count: p.skills_count + p.rules_count,
        chars: p.skills_chars + p.rules_chars,
        est_tokens: savedTokens,
        load_mode: 'saved',
        status: 'measured',
      });
    }

    pluginsOut.push({
      plugin: p.name,
      display_name: p.display_name,
      host: p.host,
      enabled: p.enabled,
      has_hooks: p.has_hooks,
      skills_count: p.skills_count,
      skills_est_tokens: p.skills_est_tokens,
      rules_count: p.rules_count,
      rules_est_tokens: p.rules_est_tokens,
      mcp_servers: p.mcp_servers.map((s) => s.server_key),
      mcp_cache_keys: mcpCacheKeys,
      mcp_prefixed_keys: nonConflictingPrefixedKeys,
      mcp_status: mcpStatus,
      static_eager_tools_declared: staticEagerDeclared,
      static_eager_est_tokens: mcpMeasured ? staticEagerTokens : (p.mcp_servers.length === 0 ? 0 : null),
      lazy_index_est_tokens: mcpMeasured ? lazyIndexTokens : (p.mcp_servers.length === 0 ? 0 : null),
      cached_mcp_tools: mcpMeasured ? cachedMcpTools : (p.mcp_servers.length === 0 ? 0 : null),
      cached_mcp_total_est_tokens: mcpMeasured ? cachedMcpTotalTokens : (p.mcp_servers.length === 0 ? 0 : null),
      always_on_est_tokens: alwaysOnTokens,
      turn1_known_est_tokens: turn1KnownTokens,
      saved_est_tokens: savedTokens,
    });
  }

  // Standalone & inventory-only MCP schema cache entries (zero double-counting with plugins)
  const mcpInventory = [];
  for (const [cacheKey, own] of ownership.byCacheKey.entries()) {
    allKnownMcpCacheKeys.add(cacheKey);
    const cacheRec = cacheMap.get(cacheKey);
    if (!cacheRec) continue;
    mcpInventory.push({
      cache_key: cacheKey,
      owner_type: own.ownerType,
      owner: own.owner,
      status: own.status,
      tools_count: cacheRec.toolsCount,
      cached_total_est_tokens: cacheRec.totalEstTokens,
    });
    if (own.ownerType === 'standalone' && own.enabled) {
      const m = measureCacheServerBudget(cacheRec, []);
      if (m.lazy_index_est_tokens > 0) {
        surfaces.push({
          host: 'antigravity',
          kind: 'standalone_mcp_lazy_index',
          owner: `mcp:${cacheKey}`,
          items_count: m.lazy_or_runtime_tools,
          chars: m.lazy_index_chars,
          est_tokens: m.lazy_index_est_tokens,
          load_mode: 'lazy_index',
          status: 'measured',
        });
      }
      if (m.lazy_ceiling_est_tokens > 0) {
        surfaces.push({
          host: 'antigravity',
          kind: 'standalone_mcp_lazy_ceiling',
          owner: `mcp:${cacheKey}`,
          items_count: m.lazy_or_runtime_tools,
          chars: m.lazy_ceiling_bytes,
          est_tokens: m.lazy_ceiling_est_tokens,
          load_mode: 'lazy_ceiling',
          status: 'measured',
        });
      }
    }
  }

  pluginsOut.sort(
    (a, b) =>
      Number(b.enabled) - Number(a.enabled) ||
      b.turn1_known_est_tokens - a.turn1_known_est_tokens ||
      (b.cached_mcp_total_est_tokens || 0) - (a.cached_mcp_total_est_tokens || 0) ||
      a.plugin.localeCompare(b.plugin)
  );

  // 6. Aggregate strictly per host from flat `surfaces[]` (no mutually exclusive host mixing!)
  const hostsPresent = new Set();
  for (const s of surfaces) {
    if (s.host !== 'shared' && s.host !== 'workspace') hostsPresent.add(s.host);
  }
  const hasSharedSurfaces = surfaces.some((s) => s.host === 'shared');
  if (hasSharedSurfaces) {
    for (const eh of expectedHosts || []) {
      if (eh && eh !== 'shared' && eh !== 'workspace') hostsPresent.add(eh);
    }
    if (hostsPresent.size === 0) hostsPresent.add('antigravity');
  }

  const byHost = {};
  for (const host of [...hostsPresent].sort()) {
    const hs = createHostSummary();
    for (const s of surfaces) {
      if (s.host === host) {
        addSurfaceToHostSummary(hs, s, false);
      } else if (s.host === 'shared') {
        addSurfaceToHostSummary(hs, s, true);
      }
    }
    hs.estimated_turn1_known_tokens = hs.always_on_est_tokens + hs.lazy_index_est_tokens;
    byHost[host] = hs;
  }

  const workspaceSummary = createHostSummary();
  for (const s of surfaces) {
    if (s.host === 'workspace') addSurfaceToHostSummary(workspaceSummary, s, false);
  }
  workspaceSummary.estimated_turn1_known_tokens = workspaceSummary.always_on_est_tokens;

  const status = skipped.length > 0 ? 'incomplete' : 'complete';

  return {
    status,
    isolated: budgetCtx.isolated,
    schema_cache_status: budgetCtx.mcpDisabled
      ? 'mcp_disabled'
      : (schemaAvailable ? 'available' : 'schema_unavailable'),
    heavy_plugin_threshold_tokens: heavyPluginTokens,
    surfaces,
    by_host: byHost,
    workspace: workspaceSummary.always_on_est_tokens > 0 ? workspaceSummary : null,
    plugins: pluginsOut,
    mcp_cache_inventory: mcpInventory.sort((a, b) => b.cached_total_est_tokens - a.cached_total_est_tokens || a.cache_key.localeCompare(b.cache_key)),
    conflict_mcp_keys: [...ownership.conflictKeys].sort(),
    warnings: heavyPluginWarnings,
    scopes_skipped: skipped,
    known_mcp_cache_keys: [...allKnownMcpCacheKeys].sort(),
    caveat:
      'Static Turn-1 estimates exclude host core system prompt scaffolding, workspace files, and runtime-declared eager MCP tools not listed in mcp_config.json.',
  };
}

/**
 * Renders the Host Context Budget Markdown tables for `doctor` and `stats --cache`.
 */
export function formatHostContextBudgetSection(budget, { includeObservability = false } = {}) {
  if (!budget) return [];
  const lines = [];
  lines.push('');
  lines.push(`Host Context Budget (Read-Only, status=${budget.status}, schema=${budget.schema_cache_status}):`);

  const hostEntries = Object.entries(budget.by_host || {});
  if (hostEntries.length > 0) {
    lines.push('| Host | Always-On Est Tok | (Host / Shared Skills) | Lazy MCP Index | Known Turn-1 Est | Lazy MCP Ceiling | Saved (Cold/Disabled) |');
    lines.push('|---|---:|---|---:|---:|---:|---:|');
    for (const [host, h] of hostEntries) {
      lines.push(
        `| ${host} | ~${h.always_on_est_tokens.toLocaleString('en-US')} | ~${h.host_specific_always_on_tokens.toLocaleString('en-US')} / ~${h.shared_skills_always_on_tokens.toLocaleString('en-US')} | ~${h.lazy_index_est_tokens.toLocaleString('en-US')} | ~${h.estimated_turn1_known_tokens.toLocaleString('en-US')} | ~${h.lazy_ceiling_est_tokens.toLocaleString('en-US')} | ~${h.saved_est_tokens.toLocaleString('en-US')} |`
      );
    }
    for (const [host, h] of hostEntries) {
      const parts = Object.entries(h.breakdown || {})
        .filter(([, v]) => v > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k}:~${v.toLocaleString('en-US')}`);
      if (parts.length > 0) {
        lines.push(`  ${host} breakdown: ${parts.join(', ')}`);
      }
    }
  }

  if (budget.workspace && budget.workspace.always_on_est_tokens > 0) {
    lines.push(`Workspace rules (cwd, excluded from per-host totals): ~${budget.workspace.always_on_est_tokens.toLocaleString('en-US')} est tokens`);
  }

  if (Array.isArray(budget.plugins) && budget.plugins.length > 0) {
    lines.push('');
    if (includeObservability) {
      lines.push('Installed Plugins Footprint & Observability:');
      lines.push('| Plugin | Enabled | Skills (tok) | Rules (tok) | MCP Eager/Idx (tok) | Cached MCP Ceil | Turn-1 Known | Usage State | Observed (sk/mcp) |');
      lines.push('|---|---|---:|---:|---:|---:|---:|---|---|');
      for (const p of budget.plugins) {
        const mcpEagerIdx = p.static_eager_est_tokens === null
          ? p.mcp_status
          : `~${(p.static_eager_est_tokens + (p.lazy_index_est_tokens || 0)).toLocaleString('en-US')}`;
        const mcpCeil = p.cached_mcp_total_est_tokens === null
          ? p.mcp_status
          : `~${p.cached_mcp_total_est_tokens.toLocaleString('en-US')}`;
        const obsStr = p.usage_state
          ? `${p.observed_skill_sessions ?? 0}s / ${p.observed_mcp_calls ?? 0}c`
          : '-';
        const turn1Str = p.enabled
          ? `~${p.turn1_known_est_tokens.toLocaleString('en-US')}`
          : `0 (saved ~${(p.saved_est_tokens || 0).toLocaleString('en-US')})`;
        lines.push(
          `| ${p.plugin} | ${p.enabled ? 'yes' : 'no'} | ${p.skills_count} (~${p.skills_est_tokens}) | ${p.rules_count} (~${p.rules_est_tokens}) | ${mcpEagerIdx} | ${mcpCeil} | ${turn1Str} | ${p.usage_state || '-'} | ${obsStr} |`
        );
      }
    } else {
      lines.push('Installed Plugins Footprint:');
      lines.push('| Plugin | Enabled | Skills (tok) | Rules (tok) | MCP Static Eager/Idx | Cached MCP Ceiling | Turn-1 Known Est |');
      lines.push('|---|---|---:|---:|---:|---:|---:|');
      for (const p of budget.plugins) {
        const mcpEagerIdx = p.static_eager_est_tokens === null
          ? p.mcp_status
          : `~${(p.static_eager_est_tokens + (p.lazy_index_est_tokens || 0)).toLocaleString('en-US')}`;
        const mcpCeil = p.cached_mcp_total_est_tokens === null
          ? p.mcp_status
          : `~${p.cached_mcp_total_est_tokens.toLocaleString('en-US')}`;
        const turn1Str = p.enabled
          ? `~${p.turn1_known_est_tokens.toLocaleString('en-US')}`
          : `0 (saved ~${(p.saved_est_tokens || 0).toLocaleString('en-US')})`;
        lines.push(
          `| ${p.plugin} | ${p.enabled ? 'yes' : 'no'} | ${p.skills_count} (~${p.skills_est_tokens}) | ${p.rules_count} (~${p.rules_est_tokens}) | ${mcpEagerIdx} | ${mcpCeil} | ${turn1Str} |`
        );
      }
    }
  }

  if (includeObservability && Array.isArray(budget.unobserved_plugins) && budget.unobserved_plugins.length > 0) {
    lines.push(
      `Unobserved enabled plugins (0 skill reads & 0 MCP calls, no passive rules/hooks): ${budget.unobserved_plugins.map((p) => `${p.plugin}(~${p.turn1_known_est_tokens})`).join(', ')}`
    );
  }
  if (includeObservability && Array.isArray(budget.no_explicit_tool_usage_plugins) && budget.no_explicit_tool_usage_plugins.length > 0) {
    lines.push(
      `No explicit tool/skill usage (also injects passive rules/*.md): ${budget.no_explicit_tool_usage_plugins.map((p) => `${p.plugin}(~${p.turn1_known_est_tokens})`).join(', ')}`
    );
  }

  if (includeObservability && budget.reconciliation_by_adapter) {
    const recEntries = Object.entries(budget.reconciliation_by_adapter);
    if (recEntries.length > 0) {
      lines.push('');
      lines.push('Cold-Start Reconciliation (Observed Window Avg vs Current Host Static Snapshot):');
      lines.push('| Adapter | Observed Cold 1st Avg | Host Static Known | Signed Delta | Status |');
      lines.push('|---|---:|---:|---:|---|');
      for (const [ad, r] of recEntries) {
        const obs = r.observed_avg_cold_first_turn_main === null ? '-' : r.observed_avg_cold_first_turn_main.toLocaleString('en-US');
        const st = r.host_static_known_est_tokens === null ? '-' : `~${r.host_static_known_est_tokens.toLocaleString('en-US')}`;
        const delta = r.signed_delta_tokens === null ? '-' : `${r.signed_delta_tokens >= 0 ? '+' : ''}${r.signed_delta_tokens.toLocaleString('en-US')}`;
        lines.push(`| ${ad} | ${obs} | ${st} | ${delta} | ${r.status} |`);
      }
    }
  }

  if (budget.caveat) {
    lines.push(`Note: ${budget.caveat}`);
  }
  return lines;
}
