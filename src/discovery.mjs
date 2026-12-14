/**
 * Multi-host skill directory, MCP config, and override file discovery + safe cross-platform execution.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function realpathNative(p) {
  return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p);
}

export function discoverSkillDirs({ skillsDirs = null, cwd = process.cwd() } = {}) {
  if (Array.isArray(skillsDirs) && skillsDirs.length > 0) {
    const seen = new Set();
    const out = [];
    for (const dir of skillsDirs) {
      if (!dir) continue;
      const abs = path.resolve(cwd, dir);
      let key = abs;
      try {
        if (fs.existsSync(abs)) key = realpathNative(abs);
      } catch { /* ignore */ }
      if (!seen.has(key)) {
        seen.add(key);
        out.push(abs);
      }
    }
    return out;
  }

  const home = os.homedir();
  const candidates = [
    path.join(cwd, '.agents', 'skills'),
    path.join(home, '.agents', 'skills'),
    path.join(home, '.claude', 'skills'),
    path.join(home, '.codex', 'skills'),
    path.join(home, '.gemini', 'config', 'skills'),
  ];

  const seen = new Set();
  const existing = [];
  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      const real = realpathNative(dir);
      if (!seen.has(real)) {
        seen.add(real);
        existing.push(dir);
      }
    } catch { /* ignore */ }
  }
  return existing;
}

export function discoverColdSkillDirs({
  coldSkillsDirs = null,
  hasExplicitHot = false,
  cwd = process.cwd(),
} = {}) {
  if (Array.isArray(coldSkillsDirs) && coldSkillsDirs.length > 0) {
    const seen = new Set();
    const out = [];
    for (const dir of coldSkillsDirs) {
      if (!dir) continue;
      const abs = path.resolve(cwd, dir);
      let key = abs;
      try {
        if (fs.existsSync(abs)) key = realpathNative(abs);
      } catch { /* ignore */ }
      if (!seen.has(key)) {
        seen.add(key);
        out.push(abs);
      }
    }
    return out;
  }

  // Hermetic isolation: explicit --skills-dir without --cold-skills-dir must never probe host ~/.agents/skills-cold
  if (hasExplicitHot) return [];

  const home = os.homedir();
  const candidates = [
    path.join(cwd, '.agents', 'skills-cold'),
    path.join(home, '.agents', 'skills-cold'),
  ];

  const seen = new Set();
  const existing = [];
  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      const real = realpathNative(dir);
      if (!seen.has(real)) {
        seen.add(real);
        existing.push(dir);
      }
    } catch { /* ignore */ }
  }
  return existing;
}

export function collectSkillEntries(skillDirs) {
  const seenFiles = new Set();
  const seenNames = new Set();
  const entries = [];

  for (const root of skillDirs) {
    if (!root || !fs.existsSync(root)) continue;
    let names;
    try {
      names = fs.readdirSync(root).sort();
    } catch {
      continue;
    }

    for (const name of names) {
      if (name.startsWith('.')) continue;
      const dir = path.join(root, name);
      const mdPath = path.join(dir, 'SKILL.md');
      try {
        if (!fs.existsSync(mdPath) || !fs.statSync(mdPath).isFile()) continue;
        const realMd = realpathNative(mdPath);
        const realDir = realpathNative(dir);
        if (seenFiles.has(realMd) || seenNames.has(name)) continue;
        seenFiles.add(realMd);
        seenNames.add(name);
        entries.push({
          name,
          dir,
          realDir,
          mdPath: realMd,
          sourceRoot: root,
        });
      } catch { /* ignore unreadable/broken symlink */ }
    }
  }
  return entries;
}

/**
 * Collect skill entries across hot and cold directories with hot-tier precedence.
 * Same-name skills pointing to distinct physical SKILL.md files are shadowed by hot
 * and recorded in `duplicates` (non-blocking warning for `doctor`, excluded from cold savings).
 */
export function collectTieredSkillEntries({ hotDirs = [], coldDirs = [] } = {}) {
  const seenFiles = new Set();
  const hotByName = new Map();
  const seenNames = new Set();
  const entries = [];
  const hotEntries = [];
  const coldEntries = [];
  const duplicates = [];

  const scanTier = (dirs, tier) => {
    for (const root of dirs) {
      if (!root || !fs.existsSync(root)) continue;
      let names;
      try {
        names = fs.readdirSync(root).sort();
      } catch {
        continue;
      }

      for (const name of names) {
        if (name.startsWith('.')) continue;
        const dir = path.join(root, name);
        const mdPath = path.join(dir, 'SKILL.md');
        try {
          if (!fs.existsSync(mdPath) || !fs.statSync(mdPath).isFile()) continue;
          const realMd = realpathNative(mdPath);
          const realDir = realpathNative(dir);
          if (seenFiles.has(realMd)) continue;
          if (seenNames.has(name)) {
            if (tier === 'cold' && hotByName.has(name)) {
              const hot = hotByName.get(name);
              duplicates.push({
                name,
                hot_dir: hot.realDir.replace(/\\/g, '/'),
                hot_md: hot.mdPath.replace(/\\/g, '/'),
                cold_dir: realDir.replace(/\\/g, '/'),
                cold_md: realMd.replace(/\\/g, '/'),
              });
            }
            continue;
          }
          seenFiles.add(realMd);
          seenNames.add(name);
          const rec = {
            name,
            dir,
            realDir,
            mdPath: realMd,
            sourceRoot: root,
            tier,
          };
          entries.push(rec);
          if (tier === 'hot') {
            hotByName.set(name, rec);
            hotEntries.push(rec);
          } else {
            coldEntries.push(rec);
          }
        } catch { /* ignore unreadable/broken symlink */ }
      }
    }
  };

  scanTier(hotDirs, 'hot');
  scanTier(coldDirs, 'cold');
  return { entries, hotEntries, coldEntries, duplicates };
}

export function discoverMcpConfig({ mcpCfgPath = undefined, noMcp = false, cwd = process.cwd() } = {}) {
  if (noMcp || mcpCfgPath === null) return null;
  if (typeof mcpCfgPath === 'string') {
    if (!mcpCfgPath.trim()) return '';
    return path.resolve(cwd, mcpCfgPath);
  }

  const home = os.homedir();
  const candidates = [
    path.join(cwd, '.mcp.json'),
    path.join(home, '.gemini', 'config', 'mcp_config.json'),
    path.join(home, '.config', 'claude', 'mcp_config.json'),
    path.join(home, '.claude.json'),
  ];

  for (const c of candidates) {
    try {
      if (!fs.existsSync(c) || !fs.statSync(c).isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(c, 'utf8'));
      if (parsed && typeof parsed.mcpServers === 'object' && parsed.mcpServers !== null) {
        return c;
      }
    } catch { /* ignore invalid candidate */ }
  }
  return null;
}

export function discoverMcpSchemaDir({
  mcpSchemaDir = undefined,
  noMcp = false,
  explicitMcpCfg = false,
  mcpCfgPath = null,
  cwd = process.cwd(),
} = {}) {
  if (noMcp || mcpSchemaDir === null) return { path: null, host: null, explicit: false };
  if (typeof mcpSchemaDir === 'string') {
    if (!mcpSchemaDir.trim()) return { path: '', host: 'explicit', explicit: true };
    return { path: path.resolve(cwd, mcpSchemaDir), host: 'explicit', explicit: true };
  }
  // Never probe developer's live host schema cache when caller passed an isolated fixture --mcp-cfg
  if (explicitMcpCfg) return { path: null, host: null, explicit: false };

  const home = os.homedir();
  const agyCache = path.join(home, '.gemini', 'antigravity', 'mcp');
  const normCfg = mcpCfgPath ? mcpCfgPath.replace(/\\/g, '/').toLowerCase() : '';
  const cfgIsAntigravity = !normCfg || normCfg.endsWith('/.gemini/config/mcp_config.json');
  if (cfgIsAntigravity && fs.existsSync(agyCache) && fs.statSync(agyCache).isDirectory()) {
    return { path: agyCache, host: 'antigravity', explicit: false };
  }
  return { path: null, host: null, explicit: false };
}

export function discoverOverridesPath({ overridesPath = null, cwd = process.cwd() } = {}) {
  if (typeof overridesPath === 'string') {
    return overridesPath.trim() ? path.resolve(cwd, overridesPath) : '';
  }
  const home = os.homedir();
  const candidates = [
    path.join(cwd, 'router_overrides.json'),
    path.join(cwd, '.skill-plumb', 'router_overrides.json'),
    path.join(home, '.config', 'skill-plumb', 'router_overrides.json'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export function defaultCachePath() {
  const dir = process.env.SKILL_PLUMB_CACHE_DIR || path.join(os.homedir(), '.cache', 'skill-plumb');
  return path.join(dir, 'live_catalog.json');
}

export function findExecutable(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const d of dirs) {
    for (const ext of exts) {
      const p = path.join(d, name + ext);
      try {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
      } catch { /* ignore */ }
    }
  }
  return null;
}

function quoteWinCmdArg(arg) {
  const s = String(arg);
  if (s.length > 0 && !/[\s"&|<>^()!%]/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * Safely execute binaries on Windows (wrapping `.cmd`/`.bat` shims via `cmd.exe /d /s /c`
 * with outer-quoted command string and `windowsVerbatimArguments` so spaces in both
 * binary path and arguments work reliably and avoid Node 24+ `EINVAL` spawn errors).
 */
export function execSafe(bin, args = [], opts = {}) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
    const cmdLine = [quoteWinCmdArg(bin), ...args.map(quoteWinCmdArg)].join(' ');
    return execFileSync('cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], {
      ...opts,
      windowsVerbatimArguments: true,
    });
  }
  return execFileSync(bin, args, opts);
}
