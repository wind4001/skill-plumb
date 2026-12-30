/**
 * Read-only ecosystem health scanner (`skill-plumb doctor`).
 * Audits installed SKILL.md files for thinness, crowded missing `Not for`,
 * broken relative links, hardcoded user paths, and malformed overrides.
 *
 * Exit codes:
 *   0 = healthy (zero findings)
 *   1 = CLI or config error
 *   2 = one or more findings detected
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  buildCrowdedMissingNotFor,
  buildLiveCatalog,
  extractRoutingClauses,
  parseDescription,
  resolveCatalogContext,
} from './catalog.mjs';
import {
  auditHostContextBudget,
  formatHostContextBudgetSection,
  resolveHostBudgetContext,
} from './context_budget.mjs';
import { collectTieredSkillEntries, discoverMcpSchemaDir, realpathNative } from './discovery.mjs';
import { findSkillUserPathLeaks, measureSkillMarkdown, stripFencedCodeBlocks } from './gate.mjs';

const MCP_EXEC_FLAGS = new Set([
  '--executable-path',
  '--binary',
  '--bin',
  '--chrome-path',
  '--chromium-path',
]);
const MCP_SCRIPT_EXT_RE = /\.(?:m?js|cjs|py|exe|cmd|bat|sh)$/i;

function looksLikeAbsolutePath(val) {
  if (typeof val !== 'string' || !val.trim()) return false;
  return path.isAbsolute(val) || /^[a-zA-Z]:[\\/]/.test(val);
}

function collectMcpPathChecks(serverDef) {
  const checks = [];
  if (!serverDef || typeof serverDef !== 'object') return checks;
  if (typeof serverDef.command === 'string' && looksLikeAbsolutePath(serverDef.command)) {
    checks.push({ role: 'command', target: serverDef.command });
  }
  const args = Array.isArray(serverDef.args) ? serverDef.args : [];
  let checkedEntryArg = false;
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] ?? '');
    if (a.startsWith('--') && a.includes('=')) {
      const eq = a.indexOf('=');
      const flag = a.slice(0, eq).toLowerCase();
      const val = a.slice(eq + 1);
      if (MCP_EXEC_FLAGS.has(flag) && looksLikeAbsolutePath(val)) {
        checks.push({ role: flag, target: val });
      }
      continue;
    }
    if (MCP_EXEC_FLAGS.has(a.toLowerCase()) && i + 1 < args.length) {
      const val = String(args[++i] ?? '');
      if (looksLikeAbsolutePath(val)) {
        checks.push({ role: a.toLowerCase(), target: val });
      }
      continue;
    }
    if (!checkedEntryArg && !a.startsWith('-') && looksLikeAbsolutePath(a) && MCP_SCRIPT_EXT_RE.test(a)) {
      checkedEntryArg = true;
      checks.push({ role: 'entry_arg', target: a });
    }
  }
  return checks;
}

function scanMcpSchemaCache(schemaDir) {
  const servers = [];
  const errors = [];
  let entries;
  try {
    entries = fs.readdirSync(schemaDir, { withFileTypes: true });
  } catch (err) {
    errors.push({ scope: 'schema_dir', reason: err.code || err.message });
    return { servers, errors };
  }
  for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(schemaDir, ent.name);
    let files;
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      errors.push({ scope: `server:${ent.name}`, reason: err.code || err.message });
      continue;
    }
    let toolsCount = 0;
    let schemaBytes = 0;
    let instructionsBytes = 0;
    for (const f of files) {
      if (!f.isFile()) continue;
      if (!f.name.endsWith('.json') && f.name !== 'instructions.md') continue;
      try {
        const st = fs.statSync(path.join(dir, f.name));
        schemaBytes += st.size;
        if (f.name === 'instructions.md') instructionsBytes = st.size;
        else toolsCount++;
      } catch (err) {
        errors.push({ scope: `file:${ent.name}/${f.name}`, reason: err.code || err.message });
      }
    }
    servers.push({
      server: ent.name,
      tools_count: toolsCount,
      schema_bytes: schemaBytes,
      instructions_bytes: instructionsBytes,
      est_tokens: Math.ceil(schemaBytes / 4),
    });
  }
  return { servers, errors };
}

function isWithinRoot(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function checkRelativeLinks(skillReal, rawMd) {
  const issues = [];
  const stripped = stripFencedCodeBlocks(rawMd);
  for (const m of stripped.matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g)) {
    const target = m[1];
    if (/^(?:https?:|mailto:|customization:)/.test(target)) continue;
    if (/^file:/i.test(target)) {
      issues.push({ type: 'broken_link', target });
      continue;
    }
    const resolved = path.resolve(skillReal, target);
    if (!fs.existsSync(resolved)) {
      issues.push({ type: 'broken_link', target });
    } else {
      const realT = realpathNative(resolved);
      if (!isWithinRoot(skillReal, realT)) {
        issues.push({ type: 'escaping_link', target });
      }
    }
  }
  return issues;
}

export function runDoctor(opts = {}) {
  const maxLines = opts.maxLines ?? 150;
  const maxBytes = opts.maxBytes ?? 9000;
  const maxFenceLines = opts.maxFenceLines ?? 35;
  const maxMcpTools = opts.maxMcpTools ?? 15;
  const maxMcpBytes = opts.maxMcpBytes ?? 12000;

  const cwd = opts.cwd || process.cwd();
  // Resolve host-budget & isolation scope FIRST so isolated fixtures never leak host skills or host mcp_config.json
  const budgetCtx = resolveHostBudgetContext({ ...opts, cwd });
  if (!budgetCtx.ok) {
    return { exitCode: 1, error: budgetCtx.error };
  }

  const hasExplicitSkills = Boolean((opts.skillsDirs && opts.skillsDirs.length > 0) || opts.skillsDir);
  const catalogOpts = {
    ...opts,
    cwd,
    // In isolated fixture mode, never auto-probe live host mcp_config.json or live host skills unless explicitly passed
    noMcp: Boolean(opts.noMcp) || (budgetCtx.isolated && typeof opts.mcpCfgPath !== 'string'),
    disableSkillAutoDiscovery: Boolean(budgetCtx.isolated && !hasExplicitSkills),
  };

  let ctx;
  let catalog;
  try {
    ctx = resolveCatalogContext(catalogOpts);
    catalog = buildLiveCatalog(catalogOpts);
  } catch (err) {
    return { exitCode: 1, error: err.message };
  }

  const schemaInfo = discoverMcpSchemaDir({
    mcpSchemaDir: opts.mcpSchemaDir,
    noMcp: Boolean(opts.noMcp),
    explicitMcpCfg: typeof opts.mcpCfgPath === 'string' || budgetCtx.isolated,
    mcpCfgPath: ctx.mcpCfgPath,
    cwd: ctx.cwd,
  });
  if (!opts.noMcp && schemaInfo.explicit) {
    if (!schemaInfo.path || !fs.existsSync(schemaInfo.path) || !fs.statSync(schemaInfo.path).isDirectory()) {
      return { exitCode: 1, error: `MCP schema directory not found: ${opts.mcpSchemaDir}` };
    }
  }

  const tiered = collectTieredSkillEntries({
    hotDirs: ctx.skillDirs,
    coldDirs: ctx.coldSkillDirs,
  });
  const skillEntries = tiered.entries;
  const entryByName = new Map(skillEntries.map((e) => [e.name, e]));
  const crowdedList = buildCrowdedMissingNotFor(catalog);
  const crowdedByName = new Map(crowdedList.map((c) => [c.name, c]));
  const domainCounts = new Map();
  for (const item of catalog) {
    domainCounts.set(item.domain, (domainCounts.get(item.domain) || 0) + 1);
  }

  const findings = [];
  const warnings = tiered.duplicates.map((dup) => ({
    kind: 'duplicate_hot_cold_skill',
    severity: 'warning',
    skill: dup.name,
    hot_file: dup.hot_md,
    cold_file: dup.cold_md,
    detail: `Skill "${dup.name}" exists in both hot and cold directories (hot wins); remove redundant copy at ${dup.cold_md}`,
  }));
  const bloatedSkills = [];
  const brokenLinkSkills = [];
  const pathLeakSkills = [];
  const missingFrontmatterSkills = [];
  const soloMissingNotFor = [];

  for (const item of catalog) {
    if (item.kind !== 'skill') {
      const crowdedMcp = crowdedByName.get(item.name);
      if (crowdedMcp) {
        findings.push({
          kind: 'crowded_missing_not_for',
          severity: 'high',
          skill: item.name,
          entry_kind: item.kind,
          domain: item.domain,
          domain_count: crowdedMcp.domain_count,
          file: ctx.mcpCfgPath ? ctx.mcpCfgPath.replace(/\\/g, '/') : null,
          detail: `Missing \`Not for\` on ${item.kind} "${item.name}" in crowded domain "${item.domain}" (${crowdedMcp.domain_count} competing entries)`,
          suggested_override: crowdedMcp.suggested_override,
        });
      } else if (!item.not_for || item.not_for.length === 0) {
        soloMissingNotFor.push(item.id);
      }
      continue;
    }
    const disk = entryByName.get(item.name);
    if (!disk) continue;

    const raw = fs.readFileSync(disk.mdPath, 'utf8').replace(/^\uFEFF/, '');
    const { lineCount, bytes, chars, estTokens, maxFence } = measureSkillMarkdown(raw);
    const ov = ctx.overridesRes?.overrides?.[item.name] || null;
    const skillMaxLines = ov?.max_lines ?? maxLines;
    const skillMaxBytes = ov?.max_bytes ?? maxBytes;
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const nameMatch = fm ? fm[1].match(/^name\s*:\s*["']?([^\r\n"']+)/m) : null;
    const desc = parseDescription(raw);
    const clauses = extractRoutingClauses(desc);

    if (!fm || !nameMatch) {
      missingFrontmatterSkills.push(item.name);
      findings.push({
        kind: 'missing_frontmatter',
        severity: 'high',
        skill: item.name,
        domain: item.domain,
        file: disk.mdPath.replace(/\\/g, '/'),
        detail: 'Missing valid YAML frontmatter or `name:` field',
      });
    } else if (!clauses.hasUseWhen) {
      missingFrontmatterSkills.push(item.name);
      findings.push({
        kind: 'missing_use_when',
        severity: 'medium',
        skill: item.name,
        domain: item.domain,
        file: disk.mdPath.replace(/\\/g, '/'),
        detail: 'Description missing explicit `Use when` trigger clause',
      });
    }

    if (lineCount > skillMaxLines || bytes > skillMaxBytes || maxFence > maxFenceLines) {
      bloatedSkills.push({
        name: item.name,
        domain: item.domain,
        lines: lineCount,
        bytes,
        chars,
        est_tokens: estTokens,
        max_lines: skillMaxLines,
        max_bytes: skillMaxBytes,
        max_fence: maxFence,
      });
      findings.push({
        kind: 'bloated_skill_md',
        severity: 'medium',
        skill: item.name,
        domain: item.domain,
        file: disk.mdPath.replace(/\\/g, '/'),
        lines: lineCount,
        bytes,
        chars,
        est_tokens: estTokens,
        max_lines: skillMaxLines,
        max_bytes: skillMaxBytes,
        max_fence: maxFence,
        detail: `Exceeds thin contract budget (lines: ${lineCount}/${skillMaxLines}, bytes: ${bytes}/${skillMaxBytes}, ~${estTokens} tok, max_fence: ${maxFence}/${maxFenceLines})`,
      });
    }

    const linkIssues = checkRelativeLinks(disk.realDir, raw);
    if (linkIssues.length > 0) {
      brokenLinkSkills.push({ name: item.name, issues: linkIssues });
      for (const li of linkIssues) {
        findings.push({
          kind: li.type,
          severity: 'high',
          skill: item.name,
          domain: item.domain,
          file: disk.mdPath.replace(/\\/g, '/'),
          target: li.target,
          detail: `${li.type === 'escaping_link' ? 'Escaping' : 'Broken'} relative link: ${li.target}`,
        });
      }
    }

    const leakReport = findSkillUserPathLeaks(disk.realDir, raw);
    if (leakReport.paths.length > 0) {
      pathLeakSkills.push({ name: item.name, paths: leakReport.paths, files: leakReport.files });
      findings.push({
        kind: 'hardcoded_user_path',
        severity: 'high',
        skill: item.name,
        domain: item.domain,
        file: disk.mdPath.replace(/\\/g, '/'),
        files: leakReport.files,
        paths: leakReport.paths,
        detail: `Hardcoded user-profile path(s) in ${leakReport.files.join(', ')}: ${leakReport.paths.slice(0, 3).join(', ')}`,
      });
    }

    const crowded = crowdedByName.get(item.name);
    if (crowded) {
      findings.push({
        kind: 'crowded_missing_not_for',
        severity: 'high',
        skill: item.name,
        domain: item.domain,
        domain_count: crowded.domain_count,
        file: disk.mdPath.replace(/\\/g, '/'),
        detail: `Missing \`Not for\` in crowded domain "${item.domain}" (${crowded.domain_count} competing entries)`,
        suggested_override: crowded.suggested_override,
      });
    } else if (!item.not_for || item.not_for.length === 0) {
      soloMissingNotFor.push(item.id);
    }
  }

  const overrideWarnings = buildLiveCatalog.lastMeta?.overrideWarnings || ctx.overridesRes.warnings || [];
  for (const w of overrideWarnings) {
    findings.push({
      kind: 'override_schema_warning',
      severity: 'medium',
      skill: w.skill,
      field: w.field,
      file: ctx.overridesPath ? ctx.overridesPath.replace(/\\/g, '/') : null,
      detail: w.message,
    });
  }

  // Read-only MCP binary/path & schema budget audits
  let mcpBrokenPathsCount = 0;
  let mcpSchemaBloatedCount = 0;
  let mcpNotObservedCount = 0;
  let mcpSchemas = [];
  const enabledConfiguredMcps = [];

  if (!opts.noMcp && ctx.mcpCfgPath && fs.existsSync(ctx.mcpCfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(ctx.mcpCfgPath, 'utf8'));
      const homeNorm = (process.env.USERPROFILE || process.env.HOME || '').replace(/\\/g, '/').replace(/\/+$/, '');
      const redactPath = (p) => {
        const norm = String(p).replace(/\\/g, '/');
        if (homeNorm && norm.toLowerCase().startsWith(homeNorm.toLowerCase() + '/')) {
          return '~' + norm.slice(homeNorm.length);
        }
        return norm;
      };
      for (const mName of Object.keys(cfg.mcpServers || {}).sort()) {
        const serverDef = cfg.mcpServers[mName] || {};
        if (serverDef.disabled === true || serverDef.enabled === false) continue;
        enabledConfiguredMcps.push(mName);
        for (const chk of collectMcpPathChecks(serverDef)) {
          if (!fs.existsSync(chk.target)) {
            mcpBrokenPathsCount++;
            findings.push({
              kind: 'mcp_broken_path',
              severity: 'high',
              skill: `mcp:${mName}`,
              entry_kind: 'mcp',
              arg_role: chk.role,
              missing_basename: path.basename(chk.target),
              file: redactPath(ctx.mcpCfgPath),
              detail: `Missing MCP path (${chk.role}): ${redactPath(chk.target)}`,
            });
          }
        }
      }
    } catch { /* config JSON errors already surfaced by buildLiveCatalog */ }
  }

  if (!opts.noMcp && schemaInfo.path) {
    const scanRes = scanMcpSchemaCache(schemaInfo.path);
    mcpSchemas = scanRes.servers;
    for (const se of scanRes.errors) {
      findings.push({
        kind: 'mcp_schema_read_error',
        severity: 'medium',
        skill: 'mcp:cache',
        entry_kind: 'mcp',
        scope: se.scope,
        detail: `Failed to read MCP schema cache (${se.scope}): ${se.reason}`,
      });
    }
    const cachedSet = new Set(mcpSchemas.map((m) => m.server));
    for (const ms of mcpSchemas) {
      if (ms.tools_count > maxMcpTools || ms.schema_bytes > maxMcpBytes) {
        mcpSchemaBloatedCount++;
        findings.push({
          kind: 'mcp_schema_bloated',
          severity: 'medium',
          skill: `mcp:${ms.server}`,
          entry_kind: 'mcp',
          tools_count: ms.tools_count,
          schema_bytes: ms.schema_bytes,
          instructions_bytes: ms.instructions_bytes,
          est_tokens: ms.est_tokens,
          max_mcp_tools: maxMcpTools,
          max_mcp_bytes: maxMcpBytes,
          detail: `MCP schema exceeds budget (tools: ${ms.tools_count}/${maxMcpTools}, bytes: ${ms.schema_bytes}/${maxMcpBytes}, ~${ms.est_tokens} tok)`,
        });
      }
    }
    if (enabledConfiguredMcps.length > 0) {
      for (const mName of enabledConfiguredMcps) {
        if (!cachedSet.has(mName)) {
          mcpNotObservedCount++;
          findings.push({
            kind: 'mcp_not_observed_in_cache',
            severity: 'low',
            skill: `mcp:${mName}`,
            entry_kind: 'mcp',
            cache_host: schemaInfo.host,
            detail: `Configured MCP server "${mName}" not observed in ${schemaInfo.host} schema cache (may be unloaded, failed to start, or disabled at runtime)`,
          });
        }
      }
    }
  }

  const hostContextBudget = budgetCtx.enabled
    ? auditHostContextBudget({
        budgetCtx: {
          ...budgetCtx,
          mcpSchemaDir: budgetCtx.mcpDisabled ? null : (budgetCtx.mcpSchemaDir || schemaInfo.path || null),
        },
        hotSkillDirs: ctx.skillDirs,
        coldSkillDirs: ctx.coldSkillDirs,
        standaloneMcps: enabledConfiguredMcps,
      })
    : null;
  if (hostContextBudget && Array.isArray(hostContextBudget.warnings) && hostContextBudget.warnings.length > 0) {
    warnings.push(...hostContextBudget.warnings);
  }

  const suggestedOverridesObj = {};
  for (const c of crowdedList) {
    suggestedOverridesObj[c.name] = c.suggested_override;
  }

  const exitCode = findings.length > 0 ? 2 : 0;
  return {
    exitCode,
    result: {
      scan_completed: true,
      exit_code: exitCode,
      exit_meaning: exitCode === 0 ? 'healthy' : 'findings_detected',
      skill_dirs_scanned: ctx.skillDirs.map((d) => d.replace(/\\/g, '/')),
      cold_skill_dirs_scanned: ctx.coldSkillDirs.map((d) => d.replace(/\\/g, '/')),
      mcp_config: ctx.mcpCfgPath ? ctx.mcpCfgPath.replace(/\\/g, '/') : null,
      mcp_schema_dir: schemaInfo.path ? schemaInfo.path.replace(/\\/g, '/') : null,
      mcp_schema_host: schemaInfo.host,
      overrides_path: ctx.overridesPath ? ctx.overridesPath.replace(/\\/g, '/') : null,
      domains_config: ctx.domainsRes.configPath ? ctx.domainsRes.configPath.replace(/\\/g, '/') : null,
      summary: {
        total_entries: catalog.length,
        skills_scanned: catalog.filter((x) => x.kind === 'skill').length,
        hot_skills_scanned: tiered.hotEntries.length,
        cold_skills_scanned: tiered.coldEntries.length,
        mcps_scanned: catalog.filter((x) => x.kind === 'mcp').length,
        mcp_schemas_scanned: mcpSchemas.length,
        domains_active: domainCounts.size,
        findings_count: findings.length,
        warnings_count: warnings.length,
        duplicate_hot_cold_count: tiered.duplicates.length,
        missing_frontmatter_or_use_when_count: missingFrontmatterSkills.length,
        bloated_count: bloatedSkills.length,
        crowded_missing_not_for_count: crowdedList.length,
        broken_links_count: brokenLinkSkills.reduce((acc, s) => acc + s.issues.length, 0),
        hardcoded_path_count: pathLeakSkills.length,
        override_warnings_count: overrideWarnings.length,
        mcp_broken_paths_count: mcpBrokenPathsCount,
        mcp_schema_bloated_count: mcpSchemaBloatedCount,
        mcp_not_observed_in_cache_count: mcpNotObservedCount,
        solo_missing_not_for_count: soloMissingNotFor.length,
      },
      mcp_schemas: mcpSchemas,
      host_context_budget: hostContextBudget,
      findings,
      warnings,
      suggested_overrides: Object.keys(suggestedOverridesObj).length > 0
        ? {
            _doc: 'Paste into router_overrides.json to fix crowded-domain collisions without modifying SKILL.md',
            overrides: suggestedOverridesObj,
          }
        : null,
    },
  };
}

export function formatDoctorReport(res) {
  const s = res.summary;
  const lines = [];
  lines.push(`SkillPlumb Doctor — ${res.exit_code === 0 ? 'HEALTHY' : 'ISSUES FOUND'} (exit ${res.exit_code})`);
  lines.push(`Dirs scanned (${res.skill_dirs_scanned.length}): ${res.skill_dirs_scanned.join(', ') || '(none)'}`);
  if (Array.isArray(res.cold_skill_dirs_scanned) && res.cold_skill_dirs_scanned.length > 0) {
    lines.push(`Cold dirs scanned (${res.cold_skill_dirs_scanned.length}): ${res.cold_skill_dirs_scanned.join(', ')}`);
  }
  const tierPart = s.cold_skills_scanned > 0
    ? `${s.skills_scanned} skills (${s.hot_skills_scanned} hot, ${s.cold_skills_scanned} cold)`
    : `${s.skills_scanned} skills`;
  lines.push(
    `Entries: ${s.total_entries} (${tierPart}, ${s.mcps_scanned} MCPs across ${s.domains_active} domains)`
  );
  lines.push('');

  const rows = [
    ['Missing YAML frontmatter / name / Use when', s.missing_frontmatter_or_use_when_count],
    ['Bloated SKILL.md (>150 lines or >9KB or >35-line fence)', s.bloated_count],
    ['Crowded domain missing Not-for (domain_count >= 2)', s.crowded_missing_not_for_count],
    ['Broken or escaping relative links', s.broken_links_count],
    ['Hardcoded personal user-home paths', s.hardcoded_path_count],
    ['Overrides schema warnings', s.override_warnings_count],
    ['MCP broken command/executable paths', s.mcp_broken_paths_count ?? 0],
    ['MCP bloated tool schemas (>15 tools or >12KB)', s.mcp_schema_bloated_count ?? 0],
    ['MCP not observed in host schema cache', s.mcp_not_observed_in_cache_count ?? 0],
    ['Duplicate hot/cold skills (non-blocking warning)', s.duplicate_hot_cold_count ?? 0],
    ['Solo-domain missing Not-for (informational)', s.solo_missing_not_for_count],
  ];

  lines.push('| Check | Count |');
  lines.push('|---|---:|');
  for (const [label, count] of rows) {
    lines.push(`| ${label} | ${count} |`);
  }

  if (Array.isArray(res.mcp_schemas) && res.mcp_schemas.length > 0) {
    lines.push('');
    lines.push('MCP Schema Footprint:');
    lines.push('| Server | Tools | Schema Bytes | Est. Tokens | Instructions |');
    lines.push('|---|---:|---:|---:|---:|');
    for (const ms of res.mcp_schemas) {
      lines.push(`| ${ms.server} | ${ms.tools_count} | ${ms.schema_bytes} | ~${ms.est_tokens} | ${ms.instructions_bytes}B |`);
    }
  }

  if (res.host_context_budget) {
    lines.push(...formatHostContextBudgetSection(res.host_context_budget, { includeObservability: false }));
  }

  if (res.findings.length > 0) {
    lines.push('');
    lines.push('Findings:');
    for (const f of res.findings) {
      lines.push(`- [${f.severity.toUpperCase()}] ${f.skill} (${f.kind}): ${f.detail}`);
    }
  }

  if (Array.isArray(res.warnings) && res.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings (non-blocking):');
    for (const w of res.warnings) {
      lines.push(`- [WARNING] ${w.skill} (${w.kind}): ${w.detail}`);
    }
  }

  if (res.suggested_overrides) {
    lines.push('');
    lines.push('Suggested router_overrides.json snippet (zero-invasion fix):');
    lines.push('```json');
    lines.push(JSON.stringify(res.suggested_overrides, null, 2));
    lines.push('```');
  }

  return lines.join('\n') + '\n';
}
