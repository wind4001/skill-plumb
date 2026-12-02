/**
 * Read-only skill usage & distrust-tax aggregator (`skill-plumb stats`).
 * Decouples host log parsing behind pluggable adapters in `src/stats/adapters/`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { collectSkillEntries, discoverSkillDirs } from './discovery.mjs';
import { antigravityAdapter } from './stats/adapters/antigravity.mjs';
import { codexAdapter } from './stats/adapters/codex.mjs';

const ADAPTERS = {
  antigravity: antigravityAdapter,
  codex: codexAdapter,
};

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

export function runStats(opts = {}) {
  const days = opts.days ?? 14;
  if (!Number.isInteger(days) || days <= 0) {
    return { exitCode: 1, error: '--days must be a positive integer' };
  }

  const adapterOpt = opts.adapter || 'auto';
  if (!['auto', 'antigravity', 'codex'].includes(adapterOpt)) {
    return { exitCode: 1, error: `--adapter must be auto | antigravity | codex (got ${adapterOpt})` };
  }

  const cwd = opts.cwd || process.cwd();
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
  let knownSkills = [];
  if (explicitSkillsDirs) {
    const resolvedSkillDirs = [];
    for (const d of explicitSkillsDirs) {
      const abs = path.resolve(cwd, d);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        return { exitCode: 1, error: `Skill directory not found: ${d}` };
      }
      resolvedSkillDirs.push(abs);
    }
    knownSkills = collectSkillEntries(resolvedSkillDirs).map((e) => e.name);
  } else {
    const discoveredDirs = discoverSkillDirs(cwd);
    knownSkills = collectSkillEntries(discoveredDirs).map((e) => e.name);
  }

  const cutoffMs = Date.now() - days * 86400 * 1000;
  const selectedAdapters = adapterOpt === 'auto'
    ? [ADAPTERS.antigravity, ADAPTERS.codex]
    : [ADAPTERS[adapterOpt]];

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

  for (const adapter of selectedAdapters) {
    const disc = adapter.discover({ logsDirs: explicitLogsDirs, cutoffMs });
    if (disc.skipped.length > 0) scopesSkipped.push(...disc.skipped);
    if (disc.files.length > 0 || adapterOpt !== 'auto') {
      adaptersUsed.push(adapter.name);
    }

    for (const file of disc.files) {
      filesScanned++;
      const parsed = adapter.parseFile(file, cutoffMs);
      if (parsed.error) {
        scopesSkipped.push({ scope: `${adapter.name}_parse`, path: file, reason: parsed.error });
        continue;
      }
      if (parsed.outOfWindow) continue;
      totalLines += parsed.totalLines || 0;
      unparsedLines += parsed.unparsedLines || 0;
      const sess = parsed.session;
      if (!sess) continue;

      const hasActivity =
        sess.skillsRead.length > 0 ||
        sess.probeCalls.length > 0 ||
        sess.inspectCalls > 0;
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

  const incomplete = scopesSkipped.length > 0 || unparsedLines > 0;
  const exitCode = incomplete ? 2 : 0;

  return {
    exitCode,
    result: {
      exit_code: exitCode,
      exit_meaning: incomplete ? 'incomplete_coverage' : 'complete_coverage',
      scan_completed: true,
      window_days: days,
      include_dev: Boolean(opts.includeDev),
      adapters_used: adaptersUsed,
      logs_dirs_scanned: explicitLogsDirs.map((d) => d.replace(/\\/g, '/')),
      summary: {
        files_scanned: filesScanned,
        sessions_with_skill_activity: sessionsInWindow,
        real_sessions: realSessions,
        dev_sessions_excluded: devSessionsExcluded,
        inspect_calls: totalInspectCalls,
        skills_used_count: perSkill.length,
        known_skills_count: knownSkills.length,
        unused_skills_count: unusedSkills.length,
        unparsed_lines: unparsedLines,
        scopes_skipped_count: scopesSkipped.length,
      },
      per_skill: perSkill,
      unused_skills: unusedSkills,
      scopes_skipped: scopesSkipped,
    },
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
