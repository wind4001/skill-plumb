/**
 * Read-only skill usage & distrust-tax aggregator (`skill-plumb stats`).
 * Decouples host log parsing behind pluggable adapters in `src/stats/adapters/`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from './catalog.mjs';
import {
  auditHostContextBudget,
  formatHostContextBudgetSection,
  resolveHostBudgetContext,
} from './context_budget.mjs';
import {
  collectTieredSkillEntries,
  discoverColdSkillDirs,
  discoverMcpConfig,
  discoverMcpSchemaDir,
  discoverSkillDirs,
} from './discovery.mjs';
import { estimateTextTokens } from './gate.mjs';
import { antigravityAdapter } from './stats/adapters/antigravity.mjs';
import { codexAdapter } from './stats/adapters/codex.mjs';

const ADAPTERS = {
  antigravity: antigravityAdapter,
  codex: codexAdapter,
};

const IDLE_DECAY_BUCKET_SPECS = [
  { label: '0-3m', minS: 0, maxS: 180 },
  { label: '3-5m', minS: 180, maxS: 300 },
  { label: '5-10m', minS: 300, maxS: 600 },
  { label: '10-20m', minS: 600, maxS: 1200 },
  { label: '20-60m', minS: 1200, maxS: 3600 },
  { label: '>60m', minS: 3600, maxS: Infinity },
];
const IDLE_DECAY_MIN_PREV_TOKENS = 10000;
const RETENTION_HIT_THRESHOLD = 0.5;
const IDLE_TIMEOUT_SECONDS = 300;
const TOP_LARGE_PAYLOADS_LIMIT = 5;
const TOP_HEAVIEST_SKILLS_LIMIT = 10;
const PROMOTE_MIN_SESSIONS_READ = 3;

// INVARIANT: single shared predicate for idle_decay_buckets hit vs heavy-miss / retained-payload classification.
function isCacheRetained(prevRetention) {
  return prevRetention >= RETENTION_HIT_THRESHOLD;
}

function roundRatio(num, den) {
  if (!den || den <= 0) return null;
  return Math.round((num / den) * 10000) / 10000;
}

function round1(val) {
  return Math.round(val * 10) / 10;
}

function shortSessionId(sessionId) {
  const raw = String(sessionId || '');
  const uuidMatch = raw.match(/([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (uuidMatch) return uuidMatch[1];
  return raw.length > 16 ? raw.slice(0, 16) : raw;
}

function createAdapterCacheAcc() {
  return {
    sessions: 0,
    main_sessions: 0,
    subagent_sessions: 0,
    cold_main_sessions: 0,
    resumed_main_sessions: 0,
    turns: 0,
    checkpoint_count: 0,
    total_prompt_tokens: 0,
    cached_tokens: 0,
    uncached_tokens: 0,
    _nonFirstTotal: 0,
    _nonFirstCached: 0,
    _mainFirstSum: 0,
    _mainFirstCount: 0,
    _coldMainFirstSum: 0,
    _coldMainFirstCount: 0,
    _resumedMainFirstSum: 0,
    _resumedMainFirstCount: 0,
    _subagentFirstSum: 0,
    _subagentFirstCount: 0,
  };
}

function fmtPct(ratio) {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '-';
  return `${(ratio * 100).toFixed(1)}%`;
}

function fmtInt(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '-';
  return Math.round(n).toLocaleString('en-US');
}

function ensureSkillStat(map, skill) {
  let row = map.get(skill);
  if (!row) {
    row = {
      skill,
      sessions_read: 0,
      sessions_probe_ran: 0,
      probe_runs: 0,
      probe_exit_0: 0,
      probe_exit_1: 0,
      probe_exit_2: 0,
      probe_exit_other: 0,
      ref_read_sessions: 0,
      script_source_read_sessions: 0,
    };
    map.set(skill, row);
  }
  return row;
}

function ensureMcpStat(map, server) {
  let row = map.get(server);
  if (!row) {
    row = {
      server,
      sessions_called: 0,
      calls: 0,
      ok: 0,
      errors: 0,
      unknown: 0,
      schema_read_sessions: 0,
      schema_reads: 0,
      _tools: new Map(),
    };
    map.set(server, row);
  }
  return row;
}

function loadEnabledMcpNames(mcpCfgPath) {
  if (!mcpCfgPath) return { ok: true, names: [] };
  if (!fs.existsSync(mcpCfgPath) || !fs.statSync(mcpCfgPath).isFile()) {
    return { ok: false, error: `MCP config file not found: ${mcpCfgPath}` };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8'));
    const servers = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {};
    const names = [];
    for (const name of Object.keys(servers).sort()) {
      const def = servers[name] || {};
      if (def.disabled === true || def.enabled === false) continue;
      names.push(name);
    }
    return { ok: true, names };
  } catch (err) {
    return { ok: false, error: `Invalid JSON in MCP config ${mcpCfgPath}: ${err.message}` };
  }
}

export function runStats(opts = {}) {
  const days = opts.days ?? 14;
  if (!Number.isInteger(days) || days <= 0) {
    return { exitCode: 1, error: '--days must be a positive integer' };
  }

  const cacheEnabled = Boolean(opts.cache);
  if (
    !cacheEnabled &&
    (opts.heavyMissTokens !== undefined ||
      opts.topMisses !== undefined ||
      opts.pluginsDir !== undefined ||
      opts.pluginsConfigPath !== undefined ||
      opts.builtinSkillsDir !== undefined ||
      opts.noHostBudget)
  ) {
    return {
      exitCode: 1,
      error: '--heavy-miss-tokens, --top-misses, --plugins-dir, --plugins-config, --builtin-skills-dir, and --no-host-budget require --cache',
    };
  }
  const heavyMissTokens = opts.heavyMissTokens ?? 60000;
  if (!Number.isInteger(heavyMissTokens) || heavyMissTokens <= 0) {
    return { exitCode: 1, error: '--heavy-miss-tokens must be a positive integer' };
  }
  const topMisses = opts.topMisses ?? 10;
  if (!Number.isInteger(topMisses) || topMisses <= 0) {
    return { exitCode: 1, error: '--top-misses must be a positive integer' };
  }

  const adapterOpt = opts.adapter || 'auto';
  if (!['auto', 'antigravity', 'codex'].includes(adapterOpt)) {
    return { exitCode: 1, error: `--adapter must be auto | antigravity | codex (got ${adapterOpt})` };
  }

  const cwd = opts.cwd || process.cwd();
  // Resolve isolation & host-budget context FIRST before probing any host skills, MCP configs, or logs
  const budgetCtx = cacheEnabled ? resolveHostBudgetContext({ ...opts, cwd }) : null;
  if (budgetCtx && !budgetCtx.ok) return { exitCode: 1, error: budgetCtx.error };

  const explicitLogsDirs = (opts.logsDirs || (opts.logsDir ? [opts.logsDir] : [])).map((d) =>
    path.resolve(cwd, d)
  );
  for (const d of explicitLogsDirs) {
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) {
      return { exitCode: 1, error: `Logs directory not found: ${d}` };
    }
  }

  const explicitSkillsDirs = opts.skillsDirs?.length
    ? opts.skillsDirs
    : (opts.skillsDir ? [opts.skillsDir] : null);
  const explicitColdSkillsDirs = opts.coldSkillsDirs?.length
    ? opts.coldSkillsDirs
    : (opts.coldSkillsDir ? [opts.coldSkillsDir] : null);
  const hasExplicitHostBudget = Boolean(budgetCtx?.hasExplicitHostBudget);
  const isIsolated = Boolean(
    explicitLogsDirs.length > 0 ||
    explicitSkillsDirs ||
    explicitColdSkillsDirs ||
    typeof opts.mcpCfgPath === 'string' ||
    hasExplicitHostBudget
  );

  let hotSkillDirs = [];
  if (explicitSkillsDirs) {
    for (const d of explicitSkillsDirs) {
      const abs = path.resolve(cwd, d);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        return { exitCode: 1, error: `Skill directory not found: ${d}` };
      }
      hotSkillDirs.push(abs);
    }
  } else if (!hasExplicitHostBudget) {
    hotSkillDirs = discoverSkillDirs({ cwd });
  }

  if (explicitColdSkillsDirs) {
    for (const d of explicitColdSkillsDirs) {
      const abs = path.resolve(cwd, d);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        return { exitCode: 1, error: `Cold skill directory not found: ${d}` };
      }
    }
  }
  const coldSkillDirs = discoverColdSkillDirs({
    coldSkillsDirs: explicitColdSkillsDirs,
    hasExplicitHot: Boolean(explicitSkillsDirs) || hasExplicitHostBudget,
    cwd,
  });

  // Authoritative effective skill set: hot takes precedence over cold; shadowed cold copies excluded from cold savings/promote.
  const tieredSkills = collectTieredSkillEntries({
    hotDirs: hotSkillDirs,
    coldDirs: coldSkillDirs,
  });
  const skillEntries = tieredSkills.entries;
  const knownSkills = skillEntries.map((e) => e.name);

  let knownMcps = [];
  let mcpCfgPath = null;
  if (!opts.noMcp) {
    if (typeof opts.mcpCfgPath === 'string') {
      if (!opts.mcpCfgPath.trim()) {
        return { exitCode: 1, error: 'MCP config file path cannot be empty' };
      }
      mcpCfgPath = path.resolve(cwd, opts.mcpCfgPath);
      const loaded = loadEnabledMcpNames(mcpCfgPath);
      if (!loaded.ok) return { exitCode: 1, error: loaded.error };
      knownMcps = loaded.names;
    } else if (!isIsolated) {
      // Only auto-probe host MCP config in non-isolated default runs
      mcpCfgPath = discoverMcpConfig({ cwd });
      if (mcpCfgPath) {
        const loaded = loadEnabledMcpNames(mcpCfgPath);
        if (loaded.ok) knownMcps = loaded.names;
      }
    }
  }

  const selectedAdapters = adapterOpt === 'auto'
    ? [ADAPTERS.antigravity, ADAPTERS.codex]
    : [ADAPTERS[adapterOpt]];

  let hostBudget = null;
  if (cacheEnabled && budgetCtx && budgetCtx.enabled) {
    hostBudget = auditHostContextBudget({
      budgetCtx,
      hotSkillDirs,
      coldSkillDirs,
      standaloneMcps: knownMcps,
      expectedHosts: selectedAdapters.map((a) => a.name),
    });
  }

  // Build known MCP server prefixes for accurate eager `mcp_<server>_<tool>` splitting (respecting conflict exclusion)
  const knownMcpServerSet = new Set(knownMcps);
  const mcpServerToPlugin = new Map();
  if (hostBudget) {
    const conflictSet = new Set(hostBudget.conflict_mcp_keys || []);
    for (const k of hostBudget.known_mcp_cache_keys || []) knownMcpServerSet.add(k);
    for (const p of hostBudget.plugins || []) {
      for (const s of p.mcp_servers || []) knownMcpServerSet.add(`${p.plugin}_${s}`);
      if (p.mcp_status !== 'ambiguous_conflict') {
        for (const ck of p.mcp_cache_keys || []) {
          if (!conflictSet.has(ck)) mcpServerToPlugin.set(ck, p.plugin);
        }
        for (const pk of p.mcp_prefixed_keys || []) {
          if (!conflictSet.has(pk) && !mcpServerToPlugin.has(pk)) mcpServerToPlugin.set(pk, p.plugin);
        }
      }
    }
  } else if (!opts.noMcp && !isIsolated) {
    const schemaInfo = discoverMcpSchemaDir({ cwd, mcpCfgPath });
    if (schemaInfo.path && fs.existsSync(schemaInfo.path)) {
      try {
        for (const ent of fs.readdirSync(schemaInfo.path, { withFileTypes: true })) {
          if (ent.isDirectory() || ent.isSymbolicLink()) knownMcpServerSet.add(ent.name);
        }
      } catch { /* ignore */ }
    }
  }
  const parseOpts = {
    knownMcpServers: [...knownMcpServerSet],
    pluginsDir: budgetCtx?.pluginsDir || null,
  };

  const cutoffMs = Date.now() - days * 86400 * 1000;

  const scopesSkipped = [];
  const adaptersUsed = [];
  let filesScanned = 0;
  let totalLines = 0;
  let unparsedLines = 0;
  let sessionsInWindow = 0;
  let devSessionsExcluded = 0;
  let realSessions = 0;
  let totalInspectCalls = 0;
  const bySkill = new Map();
  const byMcp = new Map();

  const cacheByAdapter = new Map();
  const pluginObsByHost = new Map(); // `${host}:${plugin}` -> { skillSessions, mcpSessions, mcpCalls }
  const idleDecayAcc = IDLE_DECAY_BUCKET_SPECS.map((spec) => ({
    bucket: spec.label,
    minS: spec.minS,
    maxS: spec.maxS,
    hits: 0,
    misses: 0,
    _maxHitGapS: null,
  }));
  const heavyMissCandidates = [];
  const largePayloadCandidates = [];
  if (cacheEnabled) {
    for (const adapter of selectedAdapters) {
      cacheByAdapter.set(adapter.name, createAdapterCacheAcc());
    }
  }

  for (const adapter of selectedAdapters) {
    // In isolated fixture mode with no explicit --logs-dir, never auto-probe live host session logs
    const disc = (isIsolated && explicitLogsDirs.length === 0)
      ? { files: [], skipped: [] }
      : adapter.discover({ logsDirs: explicitLogsDirs, cutoffMs });
    if (disc.skipped.length > 0) scopesSkipped.push(...disc.skipped);
    if (disc.files.length > 0 || adapterOpt !== 'auto') {
      adaptersUsed.push(adapter.name);
    }

    for (const file of disc.files) {
      filesScanned++;
      const parsed = adapter.parseFile(file, cutoffMs, parseOpts);
      if (parsed.error) {
        scopesSkipped.push({ scope: `${adapter.name}_parse`, path: file, reason: parsed.error });
        continue;
      }
      if (parsed.outOfWindow) continue;
      totalLines += parsed.totalLines || 0;
      unparsedLines += parsed.unparsedLines || 0;
      const sess = parsed.session;
      if (!sess) continue;

      // INVARIANT: cache telemetry & plugin observability accumulate BEFORE hasActivity / isDevSession filtering (includes_dev_sessions: true).
      if (cacheEnabled) {
        if (hostBudget) {
          const ensurePlugObs = (plugName) => {
            const key = `${adapter.name}:${plugName}`;
            let rec = pluginObsByHost.get(key);
            if (!rec) {
              rec = { skillSessions: 0, mcpSessions: 0, mcpCalls: 0 };
              pluginObsByHost.set(key, rec);
            }
            return rec;
          };
          for (const pName of sess.pluginSkillsRead || []) {
            ensurePlugObs(pName).skillSessions++;
          }
          const mcpPlugsInSess = new Set();
          for (const mc of sess.mcpCalls || []) {
            const ownerPlug = mcpServerToPlugin.get(mc.server);
            if (!ownerPlug) continue;
            ensurePlugObs(ownerPlug).mcpCalls++;
            mcpPlugsInSess.add(ownerPlug);
          }
          for (const ownerPlug of mcpPlugsInSess) {
            ensurePlugObs(ownerPlug).mcpSessions++;
          }
        }
        const acc = cacheByAdapter.get(adapter.name) || createAdapterCacheAcc();
        cacheByAdapter.set(adapter.name, acc);
        acc.checkpoint_count += Number(sess.checkpointCount) || 0;

        const turns = Array.isArray(sess.llmTurns) ? sess.llmTurns : [];
        const hasInWindowTurn = turns.some((t) => t.inWindow);
        if (hasInWindowTurn) {
          acc.sessions++;
          if (sess.isSubagent) acc.subagent_sessions++;
          else acc.main_sessions++;
        }

        for (let idx = 0; idx < turns.length; idx++) {
          const t = turns[idx];
          const prev = idx > 0 ? turns[idx - 1] : null;
          if (!t.inWindow) continue;

          acc.turns++;
          acc.total_prompt_tokens += t.totalPromptTokens;
          acc.cached_tokens += t.cachedTokens;
          acc.uncached_tokens += t.uncachedTokens;

          if (idx === 0) {
            if (sess.isSubagent) {
              acc._subagentFirstSum += t.totalPromptTokens;
              acc._subagentFirstCount++;
            } else {
              acc._mainFirstSum += t.totalPromptTokens;
              acc._mainFirstCount++;
              const isResumedFirst = typeof sess.isResumed === 'boolean'
                ? sess.isResumed
                : (t.cachedTokens > 0);
              if (isResumedFirst) {
                acc.resumed_main_sessions++;
                acc._resumedMainFirstSum += t.totalPromptTokens;
                acc._resumedMainFirstCount++;
              } else {
                acc.cold_main_sessions++;
                acc._coldMainFirstSum += t.totalPromptTokens;
                acc._coldMainFirstCount++;
              }
            }
          } else {
            acc._nonFirstTotal += t.totalPromptTokens;
            acc._nonFirstCached += t.cachedTokens;

            const prevPrompt = prev.totalPromptTokens;
            const deltaPromptTokens = t.totalPromptTokens - prevPrompt;
            const prevRetention = prevPrompt > 0 ? t.cachedTokens / prevPrompt : 0;
            const retained = isCacheRetained(prevRetention);
            const gapS =
              Number.isFinite(t.tsMs) && Number.isFinite(prev.tsMs)
                ? (t.tsMs - prev.tsMs) / 1000
                : null;

            if (
              prev.model === t.model &&
              prevPrompt >= IDLE_DECAY_MIN_PREV_TOKENS &&
              gapS !== null &&
              gapS >= 0
            ) {
              for (const b of idleDecayAcc) {
                if (gapS >= b.minS && gapS < b.maxS) {
                  if (retained) {
                    b.hits++;
                    if (b._maxHitGapS === null || gapS > b._maxHitGapS) {
                      b._maxHitGapS = gapS;
                    }
                  } else {
                    b.misses++;
                  }
                  break;
                }
              }
            }

            if (t.uncachedTokens >= heavyMissTokens) {
              const gapRounded = gapS !== null && gapS >= 0 ? Math.round(gapS) : null;
              const prevRetentionRounded = Math.round(prevRetention * 10000) / 10000;
              if (!retained) {
                let cause;
                if (prev.model !== t.model) {
                  cause = 'model_switch';
                } else if (t.afterCheckpoint) {
                  cause = 'checkpoint_compaction';
                } else if (gapS !== null && gapS >= IDLE_TIMEOUT_SECONDS) {
                  cause = 'idle_timeout';
                } else {
                  cause = 'short_gap_eviction';
                }
                heavyMissCandidates.push({
                  adapter: adapter.name,
                  session_id: shortSessionId(sess.sessionId),
                  ts: t.ts || null,
                  model: t.model || null,
                  prev_model: prev.model || null,
                  gap_s: gapRounded,
                  prev_prompt_tokens: prevPrompt,
                  delta_prompt_tokens: deltaPromptTokens,
                  uncached_tokens: t.uncachedTokens,
                  cached_tokens: t.cachedTokens,
                  total_prompt_tokens: t.totalPromptTokens,
                  prev_retention: prevRetentionRounded,
                  cause,
                });
              } else if (deltaPromptTokens < heavyMissTokens) {
                heavyMissCandidates.push({
                  adapter: adapter.name,
                  session_id: shortSessionId(sess.sessionId),
                  ts: t.ts || null,
                  model: t.model || null,
                  prev_model: prev.model || null,
                  gap_s: gapRounded,
                  prev_prompt_tokens: prevPrompt,
                  delta_prompt_tokens: deltaPromptTokens,
                  uncached_tokens: t.uncachedTokens,
                  cached_tokens: t.cachedTokens,
                  total_prompt_tokens: t.totalPromptTokens,
                  prev_retention: prevRetentionRounded,
                  cause: 'partial_suffix_eviction',
                });
              } else {
                largePayloadCandidates.push({
                  adapter: adapter.name,
                  session_id: shortSessionId(sess.sessionId),
                  ts: t.ts || null,
                  model: t.model || null,
                  gap_s: gapRounded,
                  prev_prompt_tokens: prevPrompt,
                  delta_prompt_tokens: deltaPromptTokens,
                  uncached_tokens: t.uncachedTokens,
                  cached_tokens: t.cachedTokens,
                  total_prompt_tokens: t.totalPromptTokens,
                  prev_retention: prevRetentionRounded,
                });
              }
            }
          }
        }
      }

      const mcpCalls = Array.isArray(sess.mcpCalls) ? sess.mcpCalls : [];
      const mcpSchemaReads = Array.isArray(sess.mcpSchemaReads) ? sess.mcpSchemaReads : [];

      const hasActivity =
        sess.skillsRead.length > 0 ||
        sess.probeCalls.length > 0 ||
        sess.inspectCalls > 0 ||
        mcpCalls.length > 0 ||
        mcpSchemaReads.length > 0;
      if (!hasActivity) continue;

      sessionsInWindow++;
      if (sess.isDevSession && !opts.includeDev) {
        devSessionsExcluded++;
        continue;
      }

      realSessions++;
      totalInspectCalls += sess.inspectCalls || 0;

      const probedInSess = new Set(sess.probeCalls.map((p) => p.skill));
      const allTouched = new Set([...sess.skillsRead, ...probedInSess]);
      const readSet = new Set(sess.skillsRead);
      const refSet = new Set(sess.refReadSkills);
      const srcSet = new Set(sess.scriptSourceReadSkills);

      for (const sk of allTouched) {
        const row = ensureSkillStat(bySkill, sk);
        if (readSet.has(sk)) row.sessions_read++;
        if (probedInSess.has(sk)) row.sessions_probe_ran++;
        if (refSet.has(sk)) row.ref_read_sessions++;
        if (srcSet.has(sk)) row.script_source_read_sessions++;
      }

      for (const p of sess.probeCalls) {
        const row = ensureSkillStat(bySkill, p.skill);
        row.probe_runs++;
        if (p.exitCode === 0) row.probe_exit_0++;
        else if (p.exitCode === 1) row.probe_exit_1++;
        else if (p.exitCode === 2) row.probe_exit_2++;
        else row.probe_exit_other++;
      }

      const mcpCalledInSess = new Set();
      for (const mc of mcpCalls) {
        const srv = mc.server || 'unknown';
        const tool = mc.tool || 'unknown';
        const status = mc.status === 'ok' || mc.status === 'error' ? mc.status : 'unknown';
        mcpCalledInSess.add(srv);
        const row = ensureMcpStat(byMcp, srv);
        row.calls++;
        if (status === 'ok') row.ok++;
        else if (status === 'error') row.errors++;
        else row.unknown++;
        let tr = row._tools.get(tool);
        if (!tr) {
          tr = { tool, calls: 0, ok: 0, errors: 0, unknown: 0 };
          row._tools.set(tool, tr);
        }
        tr.calls++;
        if (status === 'ok') tr.ok++;
        else if (status === 'error') tr.errors++;
        else tr.unknown++;
      }
      for (const srv of mcpCalledInSess) {
        ensureMcpStat(byMcp, srv).sessions_called++;
      }

      const mcpSchemaReadInSess = new Set();
      for (const sr of mcpSchemaReads) {
        const srv = sr.server || 'unknown';
        mcpSchemaReadInSess.add(srv);
        ensureMcpStat(byMcp, srv).schema_reads++;
      }
      for (const srv of mcpSchemaReadInSess) {
        ensureMcpStat(byMcp, srv).schema_read_sessions++;
      }
    }
  }

  const perSkill = [...bySkill.values()].sort(
    (a, b) =>
      b.sessions_read - a.sessions_read ||
      b.probe_runs - a.probe_runs ||
      a.skill.localeCompare(b.skill)
  );
  const usedSet = new Set(perSkill.map((x) => x.skill));
  const unusedSkills = knownSkills.filter((sk) => !usedSet.has(sk)).sort();

  const perMcp = [...byMcp.values()]
    .map((r) => ({
      server: r.server,
      sessions_called: r.sessions_called,
      calls: r.calls,
      ok: r.ok,
      errors: r.errors,
      unknown: r.unknown,
      schema_read_sessions: r.schema_read_sessions,
      schema_reads: r.schema_reads,
      top_tools: [...r._tools.values()]
        .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool))
        .slice(0, 6),
    }))
    .sort((a, b) => b.calls - a.calls || b.schema_reads - a.schema_reads || a.server.localeCompare(b.server));

  const calledMcpSet = new Set(perMcp.filter((m) => m.calls > 0).map((m) => m.server));
  const unusedMcps = knownMcps.filter((m) => !calledMcpSet.has(m)).sort();
  const mcpTotalCalls = perMcp.reduce((acc, m) => acc + m.calls, 0);
  const mcpTotalErrors = perMcp.reduce((acc, m) => acc + m.errors, 0);
  const mcpTotalUnknown = perMcp.reduce((acc, m) => acc + m.unknown, 0);
  const mcpSchemaReadsTotal = perMcp.reduce((acc, m) => acc + m.schema_reads, 0);

  let cacheTelemetry = null;
  if (cacheEnabled) {
    const unusedSet = new Set(unusedSkills);
    const hotFootprints = [];
    const coldFootprints = [];
    for (const entry of skillEntries) {
      let rawMd;
      try {
        rawMd = fs.readFileSync(entry.mdPath, 'utf8');
      } catch (err) {
        scopesSkipped.push({ scope: 'skill_frontmatter', path: entry.mdPath, reason: err.code || err.message });
        continue;
      }
      const fm = parseFrontmatter(rawMd);
      const displayName = fm.name || entry.name;
      const injectedLine = `- ${displayName} (${entry.mdPath}): ${fm.description || ''}`;
      const { chars, estTokens } = estimateTextTokens(injectedLine);
      if (entry.tier === 'cold') {
        coldFootprints.push({
          skill: entry.name,
          chars,
          est_tokens: estTokens,
          sessions_read: bySkill.get(entry.name)?.sessions_read || 0,
        });
      } else {
        hotFootprints.push({
          skill: entry.name,
          chars,
          est_tokens: estTokens,
          unused: unusedSet.has(entry.name),
        });
      }
    }

    hotFootprints.sort(
      (a, b) => b.est_tokens - a.est_tokens || b.chars - a.chars || a.skill.localeCompare(b.skill)
    );
    const totalChars = hotFootprints.reduce((sum, x) => sum + x.chars, 0);
    const totalEstTokens = hotFootprints.reduce((sum, x) => sum + x.est_tokens, 0);
    const demoteCandidates = hotFootprints
      .filter((x) => x.unused)
      .map(({ skill, chars, est_tokens }) => ({ skill, chars, est_tokens }));
    const estimatedSavingsChars = demoteCandidates.reduce((sum, x) => sum + x.chars, 0);
    const estimatedSavingsTokens = demoteCandidates.reduce((sum, x) => sum + x.est_tokens, 0);

    const coldSavedChars = coldFootprints.reduce((sum, x) => sum + x.chars, 0);
    const coldSavedEstTokens = coldFootprints.reduce((sum, x) => sum + x.est_tokens, 0);
    const promoteCandidates = coldFootprints
      .filter((x) => x.sessions_read >= PROMOTE_MIN_SESSIONS_READ)
      .sort(
        (a, b) =>
          b.sessions_read - a.sessions_read ||
          b.est_tokens - a.est_tokens ||
          a.skill.localeCompare(b.skill)
      )
      .map(({ skill, sessions_read, chars, est_tokens }) => ({ skill, sessions_read, chars, est_tokens }));

    const byAdapterOut = {};
    for (const adapter of selectedAdapters) {
      const a = cacheByAdapter.get(adapter.name) || createAdapterCacheAcc();
      byAdapterOut[adapter.name] = {
        sessions: a.sessions,
        main_sessions: a.main_sessions,
        subagent_sessions: a.subagent_sessions,
        cold_main_sessions: a.cold_main_sessions,
        resumed_main_sessions: a.resumed_main_sessions,
        turns: a.turns,
        checkpoint_count: a.checkpoint_count,
        total_prompt_tokens: a.total_prompt_tokens,
        cached_tokens: a.cached_tokens,
        uncached_tokens: a.uncached_tokens,
        overall_hit_rate: roundRatio(a.cached_tokens, a.total_prompt_tokens),
        non_first_hit_rate: roundRatio(a._nonFirstCached, a._nonFirstTotal),
        avg_first_turn_prompt_tokens:
          a._mainFirstCount > 0 ? Math.round(a._mainFirstSum / a._mainFirstCount) : null,
        avg_cold_first_turn_main:
          a._coldMainFirstCount > 0 ? Math.round(a._coldMainFirstSum / a._coldMainFirstCount) : null,
        avg_resumed_first_turn_main:
          a._resumedMainFirstCount > 0 ? Math.round(a._resumedMainFirstSum / a._resumedMainFirstCount) : null,
        subagent_avg_first_turn_prompt_tokens:
          a._subagentFirstCount > 0 ? Math.round(a._subagentFirstSum / a._subagentFirstCount) : null,
      };
    }

    const idleDecayOut = idleDecayAcc.map((b) => ({
      bucket: b.bucket,
      hits: b.hits,
      misses: b.misses,
      hit_rate: roundRatio(b.hits, b.hits + b.misses),
      max_hit_gap_min: b._maxHitGapS !== null ? round1(b._maxHitGapS / 60) : null,
    }));

    const cmpHeavy = (a, b) =>
      b.uncached_tokens - a.uncached_tokens ||
      (b.ts || '').localeCompare(a.ts || '') ||
      a.session_id.localeCompare(b.session_id);
    heavyMissCandidates.sort(cmpHeavy);
    largePayloadCandidates.sort(cmpHeavy);

    const incompleteNow = scopesSkipped.length > 0 || unparsedLines > 0;
    let tierCoverageNote;
    if (incompleteNow) {
      tierCoverageNote =
        'Coverage incomplete (skipped scopes or unparsed lines); demote candidates may include skills whose usage was missed.';
    } else if (adapterOpt !== 'auto') {
      tierCoverageNote = `Scoped to single adapter (${adapterOpt}) only; skills used exclusively on other hosts are not observed here.`;
    } else {
      tierCoverageNote = `Scoped strictly to scanned adapters (${adaptersUsed.join(', ') || 'none'}) over last ${days}d.`;
    }

    if (hostBudget) {
      const unobservedPlugins = [];
      const noExplicitToolUsagePlugins = [];
      for (const p of hostBudget.plugins || []) {
        const obs = pluginObsByHost.get(`${p.host}:${p.plugin}`) || { skillSessions: 0, mcpSessions: 0, mcpCalls: 0 };
        p.observed_skill_sessions = obs.skillSessions;
        p.observed_mcp_sessions = obs.mcpSessions;
        p.observed_mcp_calls = obs.mcpCalls;

        const hostAcc = cacheByAdapter.get(p.host);
        const hostScanned = adaptersUsed.includes(p.host);
        const hostSessions = hostAcc ? hostAcc.sessions : 0;

        if (!p.enabled) {
          p.usage_state = 'disabled';
          p.unobservable_reason = null;
        } else if (obs.skillSessions > 0 || obs.mcpCalls > 0) {
          p.usage_state = 'observed';
          p.unobservable_reason = null;
        } else if (p.mcp_status === 'mcp_disabled') {
          p.usage_state = 'unobservable';
          p.unobservable_reason = 'mcp_disabled';
        } else if (p.skills_count === 0 && p.mcp_servers.length === 0) {
          p.usage_state = 'unobservable';
          p.unobservable_reason = 'rules_or_hooks_only';
        } else if (incompleteNow) {
          p.usage_state = 'unobservable';
          p.unobservable_reason = 'incomplete_scan_coverage';
        } else if (!hostScanned) {
          p.usage_state = 'unobservable';
          p.unobservable_reason = 'host_adapter_not_scanned';
        } else if (hostSessions === 0) {
          p.usage_state = 'unobservable';
          p.unobservable_reason = 'zero_sessions_in_window';
        } else if (p.mcp_status === 'ambiguous_conflict') {
          p.usage_state = 'unobservable';
          p.unobservable_reason = 'mcp_ownership_conflict';
        } else if (p.rules_count > 0 || p.has_hooks) {
          p.usage_state = 'no_explicit_tool_usage';
          p.unobservable_reason = 'also_injects_passive_rules_or_hooks';
          noExplicitToolUsagePlugins.push({
            plugin: p.plugin,
            host: p.host,
            turn1_known_est_tokens: p.turn1_known_est_tokens,
            cached_mcp_total_est_tokens: p.cached_mcp_total_est_tokens,
            rules_est_tokens: p.rules_est_tokens,
          });
        } else {
          p.usage_state = 'unobserved';
          p.unobservable_reason = null;
          unobservedPlugins.push({
            plugin: p.plugin,
            host: p.host,
            turn1_known_est_tokens: p.turn1_known_est_tokens,
            cached_mcp_total_est_tokens: p.cached_mcp_total_est_tokens,
          });
        }
      }

      const reconciliationByAdapter = {};
      for (const adapter of selectedAdapters) {
        const obs = byAdapterOut[adapter.name]?.avg_cold_first_turn_main ?? null;
        const hostRow = hostBudget.by_host?.[adapter.name] || null;
        const statKnown = hostRow ? hostRow.estimated_turn1_known_tokens : null;
        if (obs === null || statKnown === null) {
          reconciliationByAdapter[adapter.name] = {
            observed_avg_cold_first_turn_main: obs,
            host_static_known_est_tokens: statKnown,
            signed_delta_tokens: null,
            status: obs === null ? 'no_cold_main_samples' : 'no_host_surfaces_measured',
          };
        } else {
          const delta = obs - statKnown;
          reconciliationByAdapter[adapter.name] = {
            observed_avg_cold_first_turn_main: obs,
            host_static_known_est_tokens: statKnown,
            signed_delta_tokens: delta,
            status: delta < 0 ? 'overestimated' : 'partial_static_snapshot',
          };
        }
      }

      hostBudget.unobserved_plugins = unobservedPlugins;
      hostBudget.no_explicit_tool_usage_plugins = noExplicitToolUsagePlugins;
      hostBudget.reconciliation_by_adapter = reconciliationByAdapter;
      hostBudget.observability_note =
        `Plugin usage includes dev sessions (matching cache_telemetry) across scanned adapters (${adaptersUsed.join(', ') || 'none'}) over last ${days}d; passive rules/hooks cannot be observed in tool logs.`;
    }

    cacheTelemetry = {
      includes_dev_sessions: true,
      heavy_miss_tokens_threshold: heavyMissTokens,
      top_misses_limit: topMisses,
      by_adapter: byAdapterOut,
      idle_decay_buckets: idleDecayOut,
      heavy_misses_total: heavyMissCandidates.length,
      top_heavy_misses: heavyMissCandidates.slice(0, topMisses),
      large_payloads_total: largePayloadCandidates.length,
      top_large_payloads: largePayloadCandidates.slice(0, TOP_LARGE_PAYLOADS_LIMIT),
      cold_start_skills_footprint: {
        total_skills: hotFootprints.length,
        total_chars: totalChars,
        total_est_tokens: totalEstTokens,
        cold_skills_count: coldFootprints.length,
        cold_saved_chars: coldSavedChars,
        cold_saved_est_tokens: coldSavedEstTokens,
        duplicate_hot_cold_count: tieredSkills.duplicates.length,
        top_heaviest_skills: hotFootprints.slice(0, TOP_HEAVIEST_SKILLS_LIMIT),
        demote_candidates_count: demoteCandidates.length,
        demote_candidates: demoteCandidates,
        estimated_savings_chars: estimatedSavingsChars,
        estimated_savings_tokens: estimatedSavingsTokens,
        promote_min_sessions_read: PROMOTE_MIN_SESSIONS_READ,
        promote_candidates_count: promoteCandidates.length,
        promote_candidates: promoteCandidates,
        tier_coverage_note: tierCoverageNote,
      },
      host_context_budget: hostBudget,
    };
  }

  const incomplete = scopesSkipped.length > 0 || unparsedLines > 0;
  const exitCode = incomplete ? 2 : 0;

  const result = {
    exit_code: exitCode,
    exit_meaning: incomplete ? 'incomplete_coverage' : 'complete_coverage',
    scan_completed: true,
    window_days: days,
    include_dev: Boolean(opts.includeDev),
    adapters_used: adaptersUsed,
    logs_dirs_scanned: explicitLogsDirs.map((d) => d.replace(/\\/g, '/')),
    mcp_config: mcpCfgPath ? mcpCfgPath.replace(/\\/g, '/') : null,
    mcp_coverage_note: incomplete
      ? 'Coverage incomplete (skipped scopes or unparsed lines); unobserved MCPs are unknown rather than proven unused.'
      : `Scoped strictly to scanned adapters (${adaptersUsed.join(', ') || 'none'}) over last ${days}d.`,
    summary: {
      files_scanned: filesScanned,
      sessions_with_skill_activity: sessionsInWindow,
      real_sessions: realSessions,
      dev_sessions_excluded: devSessionsExcluded,
      inspect_calls: totalInspectCalls,
      skills_used_count: perSkill.length,
      known_skills_count: knownSkills.length,
      unused_skills_count: unusedSkills.length,
      mcps_used_count: perMcp.filter((m) => m.calls > 0).length,
      known_mcps_count: knownMcps.length,
      unused_mcps_count: unusedMcps.length,
      mcp_total_calls: mcpTotalCalls,
      mcp_total_errors: mcpTotalErrors,
      mcp_total_unknown: mcpTotalUnknown,
      mcp_schema_reads: mcpSchemaReadsTotal,
      unparsed_lines: unparsedLines,
      scopes_skipped_count: scopesSkipped.length,
    },
    per_skill: perSkill,
    unused_skills: unusedSkills,
    per_mcp: perMcp,
    unused_mcps: unusedMcps,
    scopes_skipped: scopesSkipped,
  };

  if (cacheTelemetry) {
    result.cache_telemetry = cacheTelemetry;
  }

  return {
    exitCode,
    result,
  };
}

export function formatStatsReport(res) {
  const s = res.summary;
  const lines = [];
  lines.push(`SkillPlumb Stats — last ${res.window_days}d (exit ${res.exit_code}: ${res.exit_meaning})`);
  lines.push(
    `Adapters: ${res.adapters_used.join(', ') || '(none)'} | Files: ${s.files_scanned} | Real sessions: ${s.real_sessions} (excluded ${s.dev_sessions_excluded} dev) | inspect calls: ${s.inspect_calls}`
  );
  lines.push('');

  if (res.per_skill.length === 0) {
    lines.push('No skill usage detected in window.');
  } else {
    lines.push('| Skill | Sessions Read | Probe Runs (0/1/2/other) | Refs Read | Script Src Read |');
    lines.push('|---|---:|---|---:|---:|');
    for (const r of res.per_skill) {
      const exits = `${r.probe_runs} (${r.probe_exit_0}/${r.probe_exit_1}/${r.probe_exit_2}/${r.probe_exit_other})`;
      lines.push(`| ${r.skill} | ${r.sessions_read} | ${exits} | ${r.ref_read_sessions} | ${r.script_source_read_sessions} |`);
    }
  }

  if (res.unused_skills.length > 0) {
    lines.push('');
    lines.push(`Unused installed skills (${res.unused_skills.length}): ${res.unused_skills.join(', ')}`);
  }

  const perMcp = Array.isArray(res.per_mcp) ? res.per_mcp : [];
  const unusedMcps = Array.isArray(res.unused_mcps) ? res.unused_mcps : [];
  if (perMcp.length > 0 || unusedMcps.length > 0) {
    lines.push('');
    lines.push('MCP Usage (observed in scanned adapters/window):');
    if (perMcp.length === 0) {
      lines.push('No MCP calls observed in window.');
    } else {
      lines.push('| MCP Server | Sessions | Calls (ok/err/unk) | Schema Reads (sess) | Top Tools |');
      lines.push('|---|---:|---|---:|---|');
      for (const m of perMcp) {
        const callSummary = `${m.calls} (${m.ok}/${m.errors}/${m.unknown})`;
        const topTools = m.top_tools.slice(0, 3).map((t) => `${t.tool}:${t.calls}`).join(', ') || '-';
        lines.push(`| ${m.server} | ${m.sessions_called} | ${callSummary} | ${m.schema_reads} (${m.schema_read_sessions}) | ${topTools} |`);
      }
    }
    if (unusedMcps.length > 0) {
      const label = res.exit_code === 2
        ? 'Configured MCPs unobserved in incomplete scan'
        : 'Configured MCPs unobserved in scanned window';
      lines.push(`${label} (${unusedMcps.length}): ${unusedMcps.join(', ')}`);
    }
  }
  if (res.cache_telemetry) {
    const ct = res.cache_telemetry;
    lines.push('');
    lines.push(`Cache Telemetry (includes_dev_sessions=${ct.includes_dev_sessions}):`);
    lines.push('| Adapter | Sessions (main/sub) | Turns | Checkpoints | Total Prompt | Cached | Overall Hit | Non-1st Hit | Avg Cold 1st Main | Resumed Main | Avg 1st Sub |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const [name, row] of Object.entries(ct.by_adapter || {})) {
      const resumedStr = row.resumed_main_sessions > 0
        ? `${row.resumed_main_sessions} (${fmtInt(row.avg_resumed_first_turn_main)})`
        : '0';
      lines.push(
        `| ${name} | ${row.sessions} (${row.main_sessions}/${row.subagent_sessions}) | ${row.turns} | ${row.checkpoint_count} | ${fmtInt(row.total_prompt_tokens)} | ${fmtInt(row.cached_tokens)} | ${fmtPct(row.overall_hit_rate)} | ${fmtPct(row.non_first_hit_rate)} | ${fmtInt(row.avg_cold_first_turn_main)} | ${resumedStr} | ${fmtInt(row.subagent_avg_first_turn_prompt_tokens)} |`
      );
    }

    lines.push('');
    lines.push('Idle Decay Curve (same-model, prev >= 10,000 tokens, retained >= 50%):');
    lines.push('| Idle Bucket | Hits | Misses | Hit Rate | Max Hit Gap (m) |');
    lines.push('|---|---:|---:|---:|---:|');
    for (const b of ct.idle_decay_buckets || []) {
      const maxGap = b.max_hit_gap_min === null || b.max_hit_gap_min === undefined ? '-' : `${b.max_hit_gap_min.toFixed(1)}m`;
      lines.push(`| ${b.bucket} | ${b.hits} | ${b.misses} | ${fmtPct(b.hit_rate)} | ${maxGap} |`);
    }

    lines.push('');
    const heavyMisses = Array.isArray(ct.top_heavy_misses) ? ct.top_heavy_misses : [];
    lines.push(`Top Heavy Cache Misses (uncached >= ${fmtInt(ct.heavy_miss_tokens_threshold)}, retention < 50% or partial suffix eviction; showing ${heavyMisses.length}/${ct.heavy_misses_total}):`);
    if (heavyMisses.length === 0) {
      lines.push('None detected in window.');
    } else {
      lines.push('| Adapter | Session | Timestamp | Gap (s) | Prev Prompt | Delta | Uncached | Cached | Retention | Cause |');
      lines.push('|---|---|---|---:|---:|---:|---:|---:|---:|---|');
      for (const m of heavyMisses) {
        lines.push(
          `| ${m.adapter} | ${m.session_id} | ${m.ts || '-'} | ${m.gap_s ?? '-'} | ${fmtInt(m.prev_prompt_tokens)} | ${fmtInt(m.delta_prompt_tokens)} | ${fmtInt(m.uncached_tokens)} | ${fmtInt(m.cached_tokens)} | ${fmtPct(m.prev_retention)} | ${m.cause} |`
        );
      }
    }

    const largePayloads = Array.isArray(ct.top_large_payloads) ? ct.top_large_payloads : [];
    if (largePayloads.length > 0) {
      lines.push('');
      lines.push(`Top Large Turn Payloads (cache retained >= 50%, delta >= ${fmtInt(ct.heavy_miss_tokens_threshold)}; showing ${largePayloads.length}/${ct.large_payloads_total}):`);
      lines.push('| Adapter | Session | Timestamp | Gap (s) | Prev Prompt | Delta | Uncached | Cached | Retention |');
      lines.push('|---|---|---|---:|---:|---:|---:|---:|---:|');
      for (const p of largePayloads) {
        lines.push(
          `| ${p.adapter} | ${p.session_id} | ${p.ts || '-'} | ${p.gap_s ?? '-'} | ${fmtInt(p.prev_prompt_tokens)} | ${fmtInt(p.delta_prompt_tokens)} | ${fmtInt(p.uncached_tokens)} | ${fmtInt(p.cached_tokens)} | ${fmtPct(p.prev_retention)} |`
        );
      }
    }

    const fp = ct.cold_start_skills_footprint;
    if (fp) {
      lines.push('');
      lines.push(
        `Cold-Start Skills Footprint (Read-Only): ${fp.total_skills} hot skills, ${fmtInt(fp.total_chars)} chars (~${fmtInt(fp.total_est_tokens)} est tokens)`
      );
      if (fp.cold_skills_count > 0) {
        lines.push(
          `Cold-tier skills (${fp.cold_skills_count}): already saving ${fmtInt(fp.cold_saved_chars)} chars (~${fmtInt(fp.cold_saved_est_tokens)} est tokens) per cold start`
        );
      }
      if (fp.top_heaviest_skills.length > 0) {
        lines.push('| Top Heaviest Hot Skills | Chars | Est Tokens | Unused in Window |');
        lines.push('|---|---:|---:|---|');
        for (const sk of fp.top_heaviest_skills) {
          lines.push(`| ${sk.skill} | ${fmtInt(sk.chars)} | ${fmtInt(sk.est_tokens)} | ${sk.unused ? 'yes' : 'no'} |`);
        }
      }
      lines.push(
        `Demote candidates (${fp.demote_candidates_count}): est first-turn savings ${fmtInt(fp.estimated_savings_chars)} chars (~${fmtInt(fp.estimated_savings_tokens)} est tokens)`
      );
      if (fp.demote_candidates.length > 0) {
        lines.push(`Candidates: ${fp.demote_candidates.map((d) => `${d.skill}(~${d.est_tokens})`).join(', ')}`);
      }
      if (fp.promote_candidates_count > 0) {
        lines.push(
          `Promote candidates (${fp.promote_candidates_count}, sessions_read >= ${fp.promote_min_sessions_read}): ${fp.promote_candidates.map((p) => `${p.skill}(${p.sessions_read} sess, ~${p.est_tokens})`).join(', ')}`
        );
      }
      if (fp.tier_coverage_note) {
        lines.push(`Coverage note: ${fp.tier_coverage_note}`);
      }
    }
    if (ct.host_context_budget) {
      lines.push(...formatHostContextBudgetSection(ct.host_context_budget, { includeObservability: true }));
    }
  }
  if (res.scopes_skipped.length > 0) {
    lines.push('');
    lines.push(`Scopes skipped (${res.scopes_skipped.length}): ${res.scopes_skipped.map((x) => `${x.scope}:${x.reason}`).join('; ')}`);
  }
  if (s.unparsed_lines > 0) {
    lines.push('');
    lines.push(`Unparsed JSONL lines (${s.unparsed_lines}): coverage incomplete`);
  }
  return lines.join('\n') + '\n';
}
