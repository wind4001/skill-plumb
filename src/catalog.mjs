/**
 * Live skill & MCP catalog builder, source-fingerprinted auto-sync, and crowded-domain analyzer.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_DOMAINS,
  inferDomain,
  loadDomainsConfig,
  parseFrontmatterDomain,
} from './domains.mjs';
import {
  collectTieredSkillEntries,
  defaultCachePath,
  discoverColdSkillDirs,
  discoverMcpConfig,
  discoverOverridesPath,
  discoverSkillDirs,
  realpathNative,
} from './discovery.mjs';
import { loadOverrides } from './overrides.mjs';
import { detectDirectNoTool, scoreTwoStage } from './scorer.mjs';

const GENERIC_MCP_META = {
  markitdown: {
    domain: 'docs_io',
    purpose: 'Convert PDF, Office documents, and HTML to Markdown',
    use_when: 'converting local PDF or Office documents to Markdown',
    not_for: ['fetching live third-party library docs (use context7)', 'querying code call graphs'],
  },
  playwright: {
    domain: 'web_media',
    purpose: 'Headless browser automation, DOM inspection, and screenshots via Playwright MCP',
    use_when: 'automating or inspecting a live headless browser page',
    not_for: ['reusing an existing logged-in Chrome CDP session'],
  },
  codegraph: {
    domain: 'code_graph',
    purpose: 'Semantic code call graph queries (callers, callees, impact)',
    use_when: 'querying exact function callers, callees, or change impact',
    not_for: ['whole-repo cross-modal knowledge graphs', 'converting PDFs to Markdown'],
  },
  context7: {
    domain: 'docs_io',
    purpose: 'Fetch up-to-date official documentation and examples for external libraries',
    use_when: 'looking up current external library/SDK API documentation',
    not_for: ['converting local PDF or Office files'],
  },
  github: {
    domain: 'repo',
    purpose: 'Interact with GitHub repositories, issues, and pull requests via MCP',
    use_when: 'managing GitHub issues, PRs, or remote repo metadata',
    not_for: ['local pre-publish secret/path audits'],
  },
  postgres: {
    domain: 'db',
    purpose: 'Inspect PostgreSQL schemas and run read-only SQL diagnostics via MCP',
    use_when: 'inspecting live PostgreSQL tables or query plans',
    not_for: ['Docker compose deployment pipelines'],
  },
};

export function parseFrontmatter(raw) {
  const clean = String(raw || '').replace(/^\uFEFF/, '');
  const fm = clean.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return { ok: false, name: null, description: '', domain: null, body: '' };
  const body = fm[1];
  const nameMatch = body.match(/^name\s*:\s*["']?([^\r\n"']+)/m);
  const description = parseDescription(clean);
  const domain = parseFrontmatterDomain(clean);
  return {
    ok: true,
    name: nameMatch ? nameMatch[1].trim() : null,
    description,
    domain,
    body,
  };
}

export function parseDescription(raw) {
  const clean = String(raw || '').replace(/^\uFEFF/, '');
  const fm = clean.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return '';
  const fmLines = fm[1].split(/\r?\n/);

  let startIdx = -1;
  let rhs = '';
  for (let i = 0; i < fmLines.length; i++) {
    const m = fmLines[i].match(/^description\s*:\s*(.*)$/);
    if (m) {
      startIdx = i;
      rhs = m[1];
      break;
    }
  }
  if (startIdx < 0) return '';

  const rhsTrimmed = rhs.trim();

  // Block scalar (> / | with optional chomping +/- and indent digit)
  if (/^[>|](?:[+-]?\d*|\d*[+-]?)\s*(?:#.*)?$/.test(rhsTrimmed)) {
    const blockLines = [];
    for (let i = startIdx + 1; i < fmLines.length; i++) {
      const line = fmLines[i];
      if (/^[ \t]*$/.test(line)) {
        blockLines.push('');
      } else if (/^[ \t]+/.test(line)) {
        blockLines.push(line.replace(/^[ \t]+/, '').trimEnd());
      } else {
        break;
      }
    }
    return blockLines.filter((l, idx, arr) => l !== '' || (idx > 0 && idx < arr.length - 1)).join(' ').replace(/\s+/g, ' ').trim();
  }

  // Quoted scalar ("..." or '...', single-line or multiline)
  if (rhsTrimmed.startsWith('"') || rhsTrimmed.startsWith("'")) {
    const quote = rhsTrimmed[0];
    let combined = rhsTrimmed;
    for (let i = startIdx + 1; i < fmLines.length; i++) {
      if (quote === '"' && /^"(?:[^"\\]|\\.)*"(?:\s+#.*)?$/.test(combined)) break;
      if (quote === "'" && /^'(?:[^']|'')*'(?:\s+#.*)?$/.test(combined)) break;
      if (/^[^\s#][^:]*:/.test(fmLines[i])) break;
      combined += ' ' + fmLines[i].trim();
    }
    if (quote === '"') {
      const mq = combined.match(/^"((?:[^"\\]|\\.)*)"/);
      if (mq) {
        try { return JSON.parse('"' + mq[1] + '"').trim(); } catch { return mq[1].trim(); }
      }
    } else {
      const ms = combined.match(/^'((?:[^']|'')*)'/);
      if (ms) return ms[1].replace(/''/g, "'").trim();
    }
    return combined.slice(1).trim();
  }

  // Plain scalar with optional indented multiline continuations
  const plainParts = rhsTrimmed ? [rhsTrimmed] : [];
  for (let i = startIdx + 1; i < fmLines.length; i++) {
    const line = fmLines[i];
    if (/^[ \t]+\S/.test(line)) {
      plainParts.push(line.trim());
    } else {
      break;
    }
  }
  return plainParts.join(' ').trim();
}

export function extractRoutingClauses(desc) {
  const text = String(desc || '').trim();
  const useRe = /(?:^|[\s.;,，。；])(?:Use (?:when|immediately (?:before|when|after))|MUST USE|触发(?:方式|词|场景)*|何时用)[：:\s]*/i;
  const notRe = /(?:^|[\s.;,，。；])(?:Not for|不用于|Don't use for|不适用于)[：:\s]*/i;
  const uMatch = useRe.exec(text);
  const nMatch = notRe.exec(text);

  let useWhenRaw = '';
  let notForRaw = '';
  let purposeRaw = text;

  if (uMatch && nMatch) {
    if (uMatch.index < nMatch.index) {
      purposeRaw = text.slice(0, nMatch.index).trim();
      useWhenRaw = text.slice(uMatch.index + uMatch[0].length, nMatch.index).trim();
      notForRaw = text.slice(nMatch.index + nMatch[0].length).trim();
    } else {
      notForRaw = text.slice(nMatch.index + nMatch[0].length, uMatch.index).trim();
      useWhenRaw = text.slice(uMatch.index + uMatch[0].length).trim();
      purposeRaw = [text.slice(0, nMatch.index).trim(), text.slice(uMatch.index).trim()].filter(Boolean).join(' ');
    }
  } else if (nMatch) {
    purposeRaw = text.slice(0, nMatch.index).trim();
    notForRaw = text.slice(nMatch.index + nMatch[0].length).trim();
  } else if (uMatch) {
    useWhenRaw = text.slice(uMatch.index + uMatch[0].length).trim();
  }

  const parsedNotFor = notForRaw
    ? notForRaw.split(/[.;。；]/).map((s) => s.trim()).filter((s) => s.length >= 3)
    : [];

  return {
    purpose: (purposeRaw || text).slice(0, 220),
    useWhen: useWhenRaw ? useWhenRaw.split(/[。;\n]/)[0].trim() : (purposeRaw || text).slice(0, 160),
    hasUseWhen: Boolean(uMatch && useWhenRaw.length >= 3),
    notFor: parsedNotFor,
    hasNotFor: parsedNotFor.length > 0,
  };
}

function detectEntry(skillDir, name) {
  const preferred = [
    'scripts/eval_all.mjs',
    'scripts/audit_all.mjs',
  ];
  for (const rel of preferred) {
    if (fs.existsSync(path.join(skillDir, rel))) {
      return `node ${path.join(skillDir, rel).replace(/\\/g, '/')}`;
    }
  }
  const scriptsDir = path.join(skillDir, 'scripts');
  if (fs.existsSync(scriptsDir)) {
    const probes = fs.readdirSync(scriptsDir).filter((f) => /^(?:probe|preflight)_.*\.mjs$/i.test(f)).sort();
    if (probes.length > 0) {
      return `node ${path.join(scriptsDir, probes[0]).replace(/\\/g, '/')}`;
    }
  }
  return `skill:${name}`;
}

export function resolveCatalogContext(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const explicitSkills = Array.isArray(opts.skillsDirs) && opts.skillsDirs.length > 0
    ? opts.skillsDirs
    : (opts.skillsDir ? [opts.skillsDir] : null);
  const explicitColdSkills = Array.isArray(opts.coldSkillsDirs) && opts.coldSkillsDirs.length > 0
    ? opts.coldSkillsDirs
    : (opts.coldSkillsDir ? [opts.coldSkillsDir] : null);

  let skillsDirError = null;
  if (explicitSkills && !opts.allowMissingSkillsDir) {
    for (const dir of explicitSkills) {
      const abs = path.resolve(cwd, dir);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        skillsDirError = `Skill directory not found: ${dir}`;
        break;
      }
    }
  }

  let coldSkillsDirError = null;
  if (explicitColdSkills && !opts.allowMissingSkillsDir) {
    for (const dir of explicitColdSkills) {
      const abs = path.resolve(cwd, dir);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        coldSkillsDirError = `Cold skill directory not found: ${dir}`;
        break;
      }
    }
  }

  const skillDirs = (!explicitSkills && opts.disableSkillAutoDiscovery)
    ? []
    : discoverSkillDirs({ skillsDirs: explicitSkills, cwd });
  const coldSkillDirs = discoverColdSkillDirs({
    coldSkillsDirs: explicitColdSkills,
    hasExplicitHot: Boolean(explicitSkills) || Boolean(opts.disableSkillAutoDiscovery),
    cwd,
  });
  const mcpCfgPath = discoverMcpConfig({ mcpCfgPath: opts.mcpCfgPath, noMcp: opts.noMcp, cwd });
  let mcpCfgError = null;
  if (!opts.noMcp && typeof opts.mcpCfgPath === 'string') {
    if (!opts.mcpCfgPath.trim()) {
      mcpCfgError = 'MCP config file path cannot be empty';
    } else if (!fs.existsSync(mcpCfgPath) || !fs.statSync(mcpCfgPath).isFile()) {
      mcpCfgError = `MCP config file not found: ${opts.mcpCfgPath}`;
    }
  }

  const overridesPath = discoverOverridesPath({ overridesPath: opts.overridesPath, cwd });
  let overridesDirError = null;
  if (typeof opts.overridesPath === 'string' && !opts.overridesPath.trim()) {
    overridesDirError = 'Overrides file path cannot be empty';
  }
  const domainsRes = loadDomainsConfig(opts.domainsPath !== undefined ? opts.domainsPath : null, cwd);
  const overridesRes = overridesDirError
    ? { ok: false, overrides: {}, warnings: [], error: overridesDirError, path: null }
    : loadOverrides(overridesPath, { explicit: Boolean(opts.overridesPath) });
  const outFile = opts.outFile || defaultCachePath();

  return {
    cwd,
    skillDirs,
    coldSkillDirs,
    explicitColdSkills: Boolean(explicitColdSkills),
    skillsDirError,
    coldSkillsDirError,
    mcpCfgPath,
    mcpCfgError,
    overridesPath,
    outFile,
    domainsRes,
    overridesRes,
  };
}

export function buildLiveCatalog(opts = {}) {
  const ctx = resolveCatalogContext(opts);
  if (ctx.skillsDirError) {
    throw new Error(ctx.skillsDirError);
  }
  if (ctx.coldSkillsDirError) {
    throw new Error(ctx.coldSkillsDirError);
  }
  if (ctx.mcpCfgError) {
    throw new Error(ctx.mcpCfgError);
  }
  if (!ctx.domainsRes.ok) {
    throw new Error(ctx.domainsRes.error);
  }
  if (!ctx.overridesRes.ok) {
    throw new Error(ctx.overridesRes.error);
  }

  const domainsMap = ctx.domainsRes.domains || DEFAULT_DOMAINS;
  const overrides = ctx.overridesRes.overrides || {};
  const overrideWarnings = [...(ctx.overridesRes.warnings || [])];
  for (const [ovrKey, ovrVal] of Object.entries(overrides)) {
    if (ovrVal?.domain && !(ovrVal.domain in domainsMap)) {
      overrideWarnings.push({
        skill: ovrKey,
        field: 'domain',
        message: `Unknown domain "${ovrVal.domain}" in router_overrides.json (not in configured domains)`,
      });
    }
  }
  const entries = [];
  const tiered = collectTieredSkillEntries({
    hotDirs: ctx.skillDirs,
    coldDirs: ctx.coldSkillDirs,
  });

  for (const sk of tiered.entries) {
    const raw = fs.readFileSync(sk.mdPath, 'utf8');
    const desc = parseDescription(raw);
    const clauses = extractRoutingClauses(desc);

    const ovr = overrides[sk.name] || {};
    const fmDomain = parseFrontmatterDomain(raw);
    const domain = ovr.domain || fmDomain || inferDomain(sk.name, clauses.purpose, domainsMap);
    const mergedNotFor = [...new Set([...clauses.notFor, ...(ovr.not_for || [])])];
    const mergedAka = [...new Set(ovr.aka || [])];

    const entryStr = detectEntry(sk.realDir, sk.name);
    const dirFiles = fs.readdirSync(sk.realDir);
    const verifyFile = dirFiles.find((f) => /^verify_.*\.(mjs|js)$/.test(f)) || null;
    const mdBytes = Buffer.byteLength(raw, 'utf8');

    entries.push({
      id: `${domain}/${sk.name}`,
      name: sk.name,
      domain,
      kind: 'skill',
      tier: sk.tier,
      purpose: clauses.purpose,
      use_when: clauses.useWhen,
      not_for: mergedNotFor,
      aka: mergedAka,
      entry: entryStr,
      verify_script: verifyFile ? path.join(sk.realDir, verifyFile).replace(/\\/g, '/') : null,
      skill_md: sk.mdPath.replace(/\\/g, '/'),
      skill_md_bytes: mdBytes,
      source_dir: sk.realDir.replace(/\\/g, '/'),
    });
  }

  if (ctx.mcpCfgPath && fs.existsSync(ctx.mcpCfgPath)) {
    let cfg;
    try {
      cfg = JSON.parse(fs.readFileSync(ctx.mcpCfgPath, 'utf8'));
    } catch (err) {
      throw new Error(`Invalid JSON in MCP config ${ctx.mcpCfgPath}: ${err.message}`);
    }
    for (const mName of Object.keys(cfg.mcpServers || {}).sort()) {
      const serverDef = cfg.mcpServers[mName] || {};
      const ovr = overrides[`mcp:${mName}`] || overrides[mName] || {};
      const fallback = GENERIC_MCP_META[mName];
      const serverDesc = typeof serverDef.description === 'string' ? serverDef.description.trim() : '';
      const domain = ovr.domain || fallback?.domain || inferDomain(mName, serverDesc, domainsMap);
      const purpose = serverDesc || fallback?.purpose || `MCP server ${mName}`;
      const useWhen = serverDesc || fallback?.use_when || mName;
      const notFor = [...new Set([...(fallback?.not_for || []), ...(ovr.not_for || [])])];
      const aka = [...new Set(ovr.aka || [])];

      entries.push({
        id: `${domain}/mcp-${mName}`,
        name: `mcp:${mName}`,
        domain,
        kind: 'mcp',
        purpose,
        use_when: useWhen,
        not_for: notFor,
        aka,
        entry: `mcp:${mName}`,
        verify_script: null,
        skill_md_bytes: null,
      });
    }
  }

  buildLiveCatalog.lastMeta = {
    skillDirs: ctx.skillDirs,
    coldSkillDirs: ctx.coldSkillDirs,
    hotSkillsCount: tiered.hotEntries.length,
    coldSkillsCount: tiered.coldEntries.length,
    duplicateHotColdSkills: tiered.duplicates,
    mcpCfgPath: ctx.mcpCfgPath,
    overridesPath: ctx.overridesPath,
    domainsConfigPath: ctx.domainsRes.configPath,
    domains: domainsMap,
    overrideWarnings,
  };

  return entries;
}

export function computeSourceFingerprint(opts = {}) {
  const ctx = resolveCatalogContext(opts);
  const parts = [`dirs:${ctx.skillDirs.join(',')}`, `cold_dirs:${ctx.coldSkillDirs.join(',')}`];
  const tiered = collectTieredSkillEntries({
    hotDirs: ctx.skillDirs,
    coldDirs: ctx.coldSkillDirs,
  });
  for (const sk of tiered.entries) {
    try {
      const st = fs.statSync(sk.mdPath);
      const entryStr = detectEntry(sk.realDir, sk.name);
      const dirFiles = fs.readdirSync(sk.realDir);
      const verifyFile = dirFiles.find((f) => /^verify_.*\.(mjs|js)$/.test(f)) || '';
      parts.push(`s:${sk.tier}:${sk.name}:${Math.trunc(st.mtimeMs)}:${st.size}:e:${entryStr}:v:${verifyFile}`);
    } catch { /* ignore */ }
  }
  for (const dup of tiered.duplicates) {
    parts.push(`dup:${dup.name}:${dup.cold_md}`);
  }
  for (const [tag, p] of [['m', ctx.mcpCfgPath], ['o', ctx.overridesPath], ['d', ctx.domainsRes.configPath]]) {
    if (p && fs.existsSync(p)) {
      try {
        const st = fs.statSync(p);
        parts.push(`${tag}:${Math.trunc(st.mtimeMs)}:${st.size}`);
      } catch { /* ignore */ }
    }
  }
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex');
}

function metaPathFor(outFile) {
  const parsed = path.parse(path.resolve(outFile));
  return path.join(parsed.dir, `${parsed.name}.meta.json`);
}

export function buildCrowdedMissingNotFor(cat) {
  const byDom = new Map();
  for (const item of cat) {
    if (!byDom.has(item.domain)) byDom.set(item.domain, []);
    byDom.get(item.domain).push(item);
  }
  const out = [];
  for (const item of cat) {
    if (item.not_for && item.not_for.length > 0) continue;
    const peers = (byDom.get(item.domain) || []).filter((p) => p.name !== item.name);
    if (peers.length === 0) continue;
    const suggestedNotFor = peers.slice(0, 3).map((p) => {
      const snippet = String(p.use_when || p.purpose || p.name).split(/[，,.;。；]/)[0].trim();
      return `${snippet} (use ${p.name})`;
    });
    out.push({
      id: item.id,
      name: item.name,
      domain: item.domain,
      domain_count: peers.length + 1,
      suggested_override: {
        domain: item.domain,
        not_for: suggestedNotFor,
      },
    });
  }
  return out;
}

export function syncLiveCatalog(opts = {}) {
  const ctx = resolveCatalogContext(opts);
  const outFile = ctx.outFile;
  const metaFile = metaPathFor(outFile);

  const cat = buildLiveCatalog(opts);
  const metaInfo = buildLiveCatalog.lastMeta || {};
  const fingerprint = computeSourceFingerprint(opts);

  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(cat, null, 2) + '\n', 'utf8');
  fs.writeFileSync(metaFile, JSON.stringify({
    fingerprint,
    synced_at: new Date().toISOString(),
    total: cat.length,
    skill_dirs: ctx.skillDirs,
    cold_skill_dirs: ctx.coldSkillDirs,
  }, null, 2) + '\n', 'utf8');

  const missingNotFor = cat.filter((x) => !x.not_for || x.not_for.length === 0).map((x) => x.id);
  const crowdedMissingNotFor = buildCrowdedMissingNotFor(cat);
  const verifiedCount = cat.filter((x) => x.verify_script).length;
  const hotSkillsCount = cat.filter((x) => x.kind === 'skill' && (x.tier || 'hot') === 'hot').length;
  const coldSkillsCount = cat.filter((x) => x.kind === 'skill' && x.tier === 'cold').length;

  return {
    catalog: cat,
    domains: metaInfo.domains || DEFAULT_DOMAINS,
    summary: {
      synced: true,
      out: path.resolve(outFile),
      skill_dirs: ctx.skillDirs,
      cold_skill_dirs: ctx.coldSkillDirs,
      mcp_cfg: ctx.mcpCfgPath,
      overrides_path: ctx.overridesPath,
      domains_config: ctx.domainsRes.configPath,
      override_warnings: metaInfo.overrideWarnings || [],
      duplicate_hot_cold_skills: metaInfo.duplicateHotColdSkills || [],
      fingerprint,
      total: cat.length,
      skills: cat.filter((x) => x.kind === 'skill').length,
      hot_skills: hotSkillsCount,
      cold_skills: coldSkillsCount,
      mcps: cat.filter((x) => x.kind === 'mcp').length,
      verified_d_skills: verifiedCount,
      missing_not_for_count: missingNotFor.length,
      missing_not_for: missingNotFor,
      crowded_missing_not_for: crowdedMissingNotFor,
    },
  };
}

export function loadOrSyncCatalog(opts = {}) {
  const ctx = resolveCatalogContext(opts);
  if (ctx.skillsDirError) throw new Error(ctx.skillsDirError);
  if (ctx.coldSkillsDirError) throw new Error(ctx.coldSkillsDirError);
  if (ctx.mcpCfgError) throw new Error(ctx.mcpCfgError);
  if (!ctx.domainsRes.ok) throw new Error(ctx.domainsRes.error);
  if (!ctx.overridesRes.ok) throw new Error(ctx.overridesRes.error);

  const outFile = ctx.outFile;
  const metaFile = metaPathFor(outFile);
  const currentFp = computeSourceFingerprint(opts);

  let cachedFp = null;
  if (fs.existsSync(metaFile) && fs.existsSync(outFile)) {
    try {
      cachedFp = JSON.parse(fs.readFileSync(metaFile, 'utf8')).fingerprint || null;
    } catch { cachedFp = null; }
  }

  if (cachedFp === currentFp && fs.existsSync(outFile)) {
    try {
      const parsedCat = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      if (Array.isArray(parsedCat)) {
        return {
          catalog: parsedCat,
          domains: ctx.domainsRes.domains || DEFAULT_DOMAINS,
          override_warnings: ctx.overridesRes.warnings || [],
          auto_synced: false,
        };
      }
    } catch { /* rebuild corrupted cache cleanly */ }
  }

  const synced = syncLiveCatalog(opts);
  return {
    catalog: synced.catalog,
    domains: synced.domains,
    override_warnings: synced.summary.override_warnings || [],
    auto_synced: true,
    sync_summary: synced.summary,
  };
}

function estimateCompactTokens(text) {
  const s = String(text || '');
  const chars = s.length;
  const nonAscii = (s.match(/[^\x00-\x7f]/g) || []).length;
  return { chars, estTokens: Math.ceil((chars - nonAscii) / 4 + nonAscii * 0.8) };
}

function isDefaultColdDir(dir, cwd) {
  const defaults = [
    path.join(cwd, '.agents', 'skills-cold'),
    path.join(os.homedir(), '.agents', 'skills-cold'),
  ];
  let targetReal = path.resolve(cwd, dir);
  try {
    if (fs.existsSync(targetReal)) targetReal = realpathNative(targetReal);
  } catch { /* ignore */ }
  for (const def of defaults) {
    let defReal = def;
    try {
      if (fs.existsSync(defReal)) defReal = realpathNative(defReal);
    } catch { /* ignore */ }
    if (targetReal.toLowerCase() === defReal.toLowerCase()) return true;
  }
  return false;
}

function quoteCliPath(p) {
  const norm = String(p).replace(/\\/g, '/').replace(/"/g, '\\"');
  return `"${norm}"`;
}

export function renderColdIndexMarkdown(
  catalog,
  domainsMap = DEFAULT_DOMAINS,
  { cliPrefix = 'skill-plumb', extraColdDirs = [], cwd = process.cwd() } = {}
) {
  const coldSkills = (Array.isArray(catalog) ? catalog : []).filter(
    (x) => x && x.kind === 'skill' && x.tier === 'cold'
  );
  const customColdDirs = (Array.isArray(extraColdDirs) ? extraColdDirs : [])
    .filter((d) => d && !isDefaultColdDir(d, cwd));
  const coldFlags = customColdDirs.map((d) => `--cold-skills-dir ${quoteCliPath(d)}`).join(' ');
  const inspectCmd = coldFlags
    ? `${cliPrefix} inspect "<task intent>" --limit 3 ${coldFlags}`
    : `${cliPrefix} inspect "<task intent>" --limit 3`;

  if (coldSkills.length === 0) {
    const markdown = [
      '<!-- SKILL_PLUMB_COLD_INDEX_START -->',
      '<!-- No cold-tier skills indexed. -->',
      '<!-- SKILL_PLUMB_COLD_INDEX_END -->',
    ].join('\n');
    const { chars, estTokens } = estimateCompactTokens(markdown);
    return {
      markdown,
      inspect_command: inspectCmd,
      cold_skills_count: 0,
      cold_domains_count: 0,
      chars,
      est_tokens: estTokens,
      domains: [],
    };
  }

  const byDom = new Map();
  for (const item of coldSkills) {
    if (!byDom.has(item.domain)) byDom.set(item.domain, []);
    byDom.get(item.domain).push(item);
  }

  const lines = [
    '<!-- SKILL_PLUMB_COLD_INDEX_START -->',
    `## Cold-Tier Skills Index (${coldSkills.length} deferred skills)`,
    `Not listed in system prompt. Match domain below -> run \`${inspectCmd}\` -> \`read_file\` the returned \`predicted_skill_md\`.`,
  ];

  const domainSummaries = [];
  for (const dom of [...byDom.keys()].sort()) {
    const items = byDom.get(dom).sort((a, b) => a.name.localeCompare(b.name));
    const cues = [];
    const seenCue = new Set();
    const maxCues = Math.min(12, Math.max(6, items.length));
    const addCue = (rawCue) => {
      const clean = String(rawCue || '').replace(/\s+/g, ' ').trim();
      if (!clean || clean.length > 24) return false;
      const key = clean.toLowerCase();
      if (seenCue.has(key)) return false;
      seenCue.add(key);
      cues.push(clean);
      return true;
    };
    // Round-robin pass 1: pick 1 representative trigger per cold skill so no sibling skill is hidden
    for (const it of items) {
      if (cues.length >= maxCues) break;
      const firstAka = (it.aka || []).find((a) => String(a || '').trim().length > 0 && String(a).trim().length <= 24);
      if (!addCue(firstAka || it.name)) {
        addCue(it.name);
      }
    }
    // Round-robin pass 2: top up remaining slots with secondary aliases if domain has few skills
    if (cues.length < Math.min(6, maxCues)) {
      for (const it of items) {
        if (cues.length >= 6) break;
        for (const a of (it.aka || []).slice(1, 3)) {
          if (cues.length >= 6) break;
          addCue(a);
        }
      }
    }
    const cuePart = cues.join(' / ') || dom;
    lines.push(`- **${dom}** (${items.length}): ${cuePart}`);
    domainSummaries.push({
      domain: dom,
      count: items.length,
      skills: items.map((x) => x.name),
      cues,
    });
  }

  lines.push('<!-- SKILL_PLUMB_COLD_INDEX_END -->');
  const markdown = lines.join('\n');
  const { chars, estTokens } = estimateCompactTokens(markdown);
  return {
    markdown,
    inspect_command: inspectCmd,
    cold_skills_count: coldSkills.length,
    cold_domains_count: domainSummaries.length,
    chars,
    est_tokens: estTokens,
    domains: domainSummaries,
  };
}

export function runBrief(opts = {}) {
  const ctx = resolveCatalogContext(opts);
  const { catalog: cat, domains, override_warnings, auto_synced } = loadOrSyncCatalog(opts);
  if (opts.coldIndex) {
    const rendered = renderColdIndexMarkdown(cat, domains, {
      cliPrefix: opts.cliPrefix || 'skill-plumb',
      extraColdDirs: ctx.explicitColdSkills ? ctx.coldSkillDirs : [],
      cwd: ctx.cwd,
    });
    return {
      exitCode: 0,
      result: {
        auto_synced,
        cold_index: true,
        cold_skill_dirs: ctx.coldSkillDirs.map((d) => d.replace(/\\/g, '/')),
        override_warnings,
        ...rendered,
      },
    };
  }

  const byDom = new Map();
  let hotSkills = 0;
  let coldSkills = 0;
  for (const item of cat) {
    if (!byDom.has(item.domain)) byDom.set(item.domain, []);
    byDom.get(item.domain).push(item);
    if (item.kind === 'skill') {
      if (item.tier === 'cold') coldSkills++;
      else hotSkills++;
    }
  }
  return {
    exitCode: 0,
    result: {
      auto_synced,
      total_entries: cat.length,
      hot_skills: hotSkills,
      cold_skills: coldSkills,
      domain_count: byDom.size,
      override_warnings,
      direct_action_rule: 'Simple literal edits, targeted file reads, or running git/test commands do NOT require inspect or external skills.',
      domains: [...byDom.entries()].map(([domain, items]) => ({
        domain,
        count: items.length,
        hot_count: items.filter((i) => i.kind === 'skill' && (i.tier || 'hot') === 'hot').length,
        cold_count: items.filter((i) => i.kind === 'skill' && i.tier === 'cold').length,
        brief: domains[domain]?.brief || domain,
      })),
    },
  };
}

export function runList(domain, opts = {}) {
  const { catalog: cat, override_warnings, auto_synced } = loadOrSyncCatalog(opts);
  const byDom = new Map();
  for (const item of cat) {
    if (!byDom.has(item.domain)) byDom.set(item.domain, []);
    byDom.get(item.domain).push(item);
  }
  if (!domain || !byDom.has(domain)) {
    return {
      exitCode: 1,
      error: `Unknown domain "${domain || ''}". Valid: ${[...byDom.keys()].join(', ') || '(none)'}`,
    };
  }
  return {
    exitCode: 0,
    result: {
      auto_synced,
      domain,
      count: byDom.get(domain).length,
      override_warnings,
      items: byDom.get(domain).map((x) => {
        const out = {
          id: x.id,
          use_when: String(x.use_when || '').slice(0, 95),
          not_for: (x.not_for || []).slice(0, 2),
          entry: x.entry,
        };
        if (x.kind === 'skill') {
          out.tier = x.tier || 'hot';
          out.skill_md = x.skill_md || null;
        }
        return out;
      }),
    },
  };
}

export function runInspect(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) {
    return { exitCode: 1, error: 'Provide a non-empty query string for inspect.' };
  }
  const { catalog: cat, domains, override_warnings, auto_synced } = loadOrSyncCatalog(opts);
  if (!opts.domain) {
    const direct = detectDirectNoTool(q);
    if (direct.isDirect) {
      return {
        exitCode: 0,
        result: {
          query: q,
          auto_synced,
          predicted: 'NONE',
          direct_no_tool: true,
          direct_reason: direct.reason,
          ambiguous: false,
          missing_not_for_warning: false,
          override_warnings,
        },
      };
    }
  }

  const scored = scoreTwoStage(cat, q, {
    domain: opts.domain || null,
    limit: opts.limit || 5,
    domains,
  });
  if (scored.error) {
    return { exitCode: 1, error: scored.error };
  }
  const top1 = scored.top_k?.[0];
  const top2 = scored.top_k?.[1];
  const top1Missing = Boolean(top1 && (!top1.not_for || top1.not_for.length === 0));
  const top2Missing = Boolean(top2 && (!top2.not_for || top2.not_for.length === 0));
  const closeMargin = Boolean(top1 && top2 && top1.score > 0 && ((top1.score - top2.score) / top1.score) < 0.2);

  const isAmbiguous = scored.predicted !== 'NONE' && closeMargin && (top1Missing || top2Missing);
  const missingWarn = isAmbiguous || (scored.predicted !== 'NONE' && top1Missing);

  const outObj = {
    query: q,
    auto_synced,
    ...scored,
    ambiguous: isAmbiguous,
    missing_not_for_warning: missingWarn,
    override_warnings,
  };
  if (scored.predicted !== 'NONE' && top1?.kind === 'skill') {
    outObj.predicted_tier = top1.tier || 'hot';
    outObj.predicted_skill_md = top1.skill_md || null;
    if (outObj.predicted_tier === 'cold') {
      outObj.load_hint = 'cold_skill_read_md';
      outObj.load_instruction = 'Cold-tier skill matched. Call read_file on predicted_skill_md to load its contract before executing.';
    }
  }
  if (isAmbiguous) {
    outObj.recommended_action = 'llm_disambiguate_top_candidates';
    outObj.candidates = scored.top_k.slice(0, 3).map((c) => {
      const cand = {
        id: c.id,
        domain: c.domain,
        score: c.score,
        use_when: c.use_when,
        not_for: c.not_for,
        entry: c.entry,
      };
      if (c.kind === 'skill') {
        cand.tier = c.tier || 'hot';
        cand.skill_md = c.skill_md || null;
      }
      return cand;
    });
  }
  return { exitCode: 0, result: outObj };
}
