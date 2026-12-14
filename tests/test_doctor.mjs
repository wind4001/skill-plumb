import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatDoctorReport, runDoctor } from '../src/index.mjs';

function snapshotHashes(rootDir) {
  const out = {};
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else out[path.relative(rootDir, full)] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  }
  walk(rootDir);
  return out;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-doctor-test-with spaces-'));
try {
  // 1. Healthy fixture directory returns exit 0
  const emptyOvr = path.join(tmp, 'empty-ovr.json');
  fs.writeFileSync(emptyOvr, JSON.stringify({ overrides: {} }, null, 2));
  const cleanDir = path.join(tmp, 'clean-skills');
  fs.mkdirSync(path.join(cleanDir, 'alpha-db', 'references'), { recursive: true });
  fs.writeFileSync(path.join(cleanDir, 'alpha-db', 'references', 'guide.md'), '# Guide\n');
  fs.writeFileSync(
    path.join(cleanDir, 'alpha-db', 'SKILL.md'),
    '---\nname: alpha-db\nx-domain: db\ndescription: "Audit Postgres schemas. Use when checking tables. Not for query tuning."\n---\n\nSee [guide](references/guide.md)\n'
  );
  const cleanDoc = runDoctor({ skillsDirs: [cleanDir], noMcp: true, overridesPath: emptyOvr });
  assert.equal(cleanDoc.exitCode, 0);
  assert.equal(cleanDoc.result.summary.findings_count, 0);

  // 2. Messy fixture dir surfaces bloated SKILL.md, crowded missing Not-for, broken link, path leak & override warning
  const messyDir = path.join(tmp, 'messy-skills');
  const ovrFile = path.join(tmp, 'bad_overrides.json');
  fs.mkdirSync(path.join(messyDir, 'pg-one'), { recursive: true });
  fs.mkdirSync(path.join(messyDir, 'pg-two'), { recursive: true });

  const longBody = Array.from({ length: 160 }, (_, i) => `Rule ${i}`).join('\n');
  const leakPath = ['/home', 'bobdev', 'scripts', 'run.mjs'].join('/');
  fs.writeFileSync(
    path.join(messyDir, 'pg-one', 'SKILL.md'),
    `---\nname: pg-one\nx-domain: db\ndescription: "Postgres linter one. Use when checking FK constraints."\n---\n\nRun \`${leakPath}\`\nSee [missing](references/missing.md)\n${longBody}\n`
  );
  fs.writeFileSync(
    path.join(messyDir, 'pg-two', 'SKILL.md'),
    '---\nname: pg-two\nx-domain: db\ndescription: "Postgres linter two. Use when checking slow queries."\n---\n# Two\n'
  );
  fs.writeFileSync(ovrFile, JSON.stringify({
    overrides: {
      'pg-two': {
        domain: 'db',
        not_for: 'non-array string value',
      },
    },
  }, null, 2));

  const beforeHashes = snapshotHashes(messyDir);
  const messyDoc = runDoctor({
    skillsDirs: [messyDir],
    overridesPath: ovrFile,
    noMcp: true,
  });
  const afterHashes = snapshotHashes(messyDir);

  assert.deepEqual(afterHashes, beforeHashes, 'doctor MUST be strictly read-only');
  assert.equal(messyDoc.exitCode, 2);
  const s = messyDoc.result.summary;
  assert.equal(s.bloated_count, 1);
  assert.equal(s.crowded_missing_not_for_count, 1);
  assert.equal(s.broken_links_count, 1);
  assert.equal(s.hardcoded_path_count, 1);
  assert.equal(s.override_warnings_count, 1);

  assert.ok(messyDoc.result.suggested_overrides?.overrides?.['pg-one']);
  const textReport = formatDoctorReport(messyDoc.result);
  assert.match(textReport, /ISSUES FOUND/);
  assert.match(textReport, /pg-one/);
  assert.match(textReport, /Suggested router_overrides\.json/);

  // 3. Explicit nonexistent --skills-dir or --mcp-cfg must return exitCode 1 (never 0 HEALTHY)
  const missingDirDoc = runDoctor({ skillsDirs: [path.join(tmp, 'no-such-skills-dir')], noMcp: true });
  assert.equal(missingDirDoc.exitCode, 1);
  const missingMcpDoc = runDoctor({ skillsDirs: [cleanDir], mcpCfgPath: path.join(tmp, 'no-such-mcp.json') });
  assert.equal(missingMcpDoc.exitCode, 1);

  // 4. Unclosed >35-line fence flagged bloated; example link inside code block ignored
  const edgeDir = path.join(tmp, 'edge-skills');
  fs.mkdirSync(path.join(edgeDir, 'edge-skill'), { recursive: true });
  const unclosed = ['```bash', ...Array.from({ length: 40 }, (_, i) => `echo ${i}`)].join('\n');
  fs.writeFileSync(
    path.join(edgeDir, 'edge-skill', 'SKILL.md'),
    `---\nname: edge-skill\nx-domain: repo\ndescription: "Edge case check. Use when testing doctor. Not for db."\n---\n\n\`\`\`md\n[example](references/not-real.md)\n\`\`\`\n\n${unclosed}\n`
  );
  const edgeDoc = runDoctor({ skillsDirs: [edgeDir], noMcp: true });
  assert.equal(edgeDoc.exitCode, 2);
  assert.equal(edgeDoc.result.summary.bloated_count, 1);
  assert.equal(edgeDoc.result.summary.broken_links_count, 0);

  // 5. Missing frontmatter / Use when surfaced in both summary and formatted report table
  const noFmDir = path.join(tmp, 'nofm-skills');
  fs.mkdirSync(path.join(noFmDir, 'plain-md'), { recursive: true });
  fs.writeFileSync(path.join(noFmDir, 'plain-md', 'SKILL.md'), '# No YAML Frontmatter\nJust plain text.\n');
  const noFmDoc = runDoctor({ skillsDirs: [noFmDir], noMcp: true });
  assert.equal(noFmDoc.exitCode, 2);
  assert.equal(noFmDoc.result.summary.missing_frontmatter_or_use_when_count, 1);
  const noFmTable = formatDoctorReport(noFmDoc.result);
  assert.match(noFmTable, /Missing YAML frontmatter \/ name \/ Use when \| 1/);

  // 6. MCP-only crowded domain missing not_for exits 2 and reports finding; references/*.md hardcoded user-profile path caught
  const mcpOnlySkills = path.join(tmp, 'mcp-only-skills');
  fs.mkdirSync(mcpOnlySkills);
  const mcpOnlyCfg = path.join(tmp, 'mcp-only.json');
  fs.writeFileSync(mcpOnlyCfg, JSON.stringify({
    mcpServers: {
      context7: {},
      'docs-mcp-server': {},
    },
  }, null, 2));
  const mcpDoc = runDoctor({ skillsDirs: [mcpOnlySkills], mcpCfgPath: mcpOnlyCfg, overridesPath: emptyOvr });
  assert.equal(mcpDoc.exitCode, 2);
  assert.ok(mcpDoc.result.findings.some((f) => f.kind === 'crowded_missing_not_for' && f.skill === 'mcp:docs-mcp-server'));

  const refLeakSkills = path.join(tmp, 'ref-leak-skills');
  fs.mkdirSync(path.join(refLeakSkills, 'ref-skill', 'references'), { recursive: true });
  fs.writeFileSync(
    path.join(refLeakSkills, 'ref-skill', 'SKILL.md'),
    '---\nname: ref-skill\nx-domain: repo\ndescription: "Ref check. Use when checking refs. Not for db checks."\n---\n\nSee [guide](references/guide.md).\n'
  );
  const refLeakPath = ['/home', 'secretuser', 'tool'].join('/');
  fs.writeFileSync(path.join(refLeakSkills, 'ref-skill', 'references', 'guide.md'), `Run \`${refLeakPath}\`.\n`);
  const refDoc = runDoctor({ skillsDirs: [refLeakSkills], noMcp: true });
  assert.equal(refDoc.exitCode, 2);
  assert.ok(refDoc.result.findings.some((f) => f.kind === 'hardcoded_user_path' && f.files.includes('references/guide.md')));

  // 7. Per-skill max_bytes & max_lines overrides silence bloat warning; invalid max_bytes emits override warning; est_tokens reported
  const ovrBloatDir = path.join(tmp, 'ovr-bloat-skills');
  fs.mkdirSync(path.join(ovrBloatDir, 'ext-cjk-skill'), { recursive: true });
  fs.mkdirSync(path.join(ovrBloatDir, 'ext-long-skill'), { recursive: true });
  const cjkBlock = '中文说明内容测试。'.repeat(420); // ~11KB but only ~5 lines
  fs.writeFileSync(
    path.join(ovrBloatDir, 'ext-cjk-skill', 'SKILL.md'),
    `---\nname: ext-cjk-skill\nx-domain: repo\ndescription: "CJK bloat test. Use when testing CJK. Not for database queries."\n---\n\n${cjkBlock}\n`
  );
  const longLines165 = Array.from({ length: 165 }, (_, i) => `L${i + 1}`).join('\n');
  fs.writeFileSync(
    path.join(ovrBloatDir, 'ext-long-skill', 'SKILL.md'),
    `---\nname: ext-long-skill\nx-domain: repo\ndescription: "Line bloat test. Use when testing max_lines. Not for SQL tuning."\n---\n\n${longLines165}\n`
  );
  const rawBloatDoc = runDoctor({ skillsDirs: [ovrBloatDir], noMcp: true, overridesPath: emptyOvr });
  assert.equal(rawBloatDoc.exitCode, 2);
  assert.equal(rawBloatDoc.result.summary.bloated_count, 2);
  const bloatFinding = rawBloatDoc.result.findings.find((f) => f.kind === 'bloated_skill_md');
  assert.ok(bloatFinding && Number.isInteger(bloatFinding.est_tokens) && bloatFinding.est_tokens > 0);
  assert.match(formatDoctorReport(rawBloatDoc.result), /~\d+ tok/);

  const validMaxOvr = path.join(tmp, 'valid-max-ovr.json');
  fs.writeFileSync(validMaxOvr, JSON.stringify({
    overrides: {
      'ext-cjk-skill': { domain: 'repo', max_bytes: 15000 },
      'ext-long-skill': { domain: 'repo', max_lines: 200 },
    },
  }));
  const relaxedDoc = runDoctor({ skillsDirs: [ovrBloatDir], noMcp: true, overridesPath: validMaxOvr });
  assert.equal(relaxedDoc.exitCode, 0);

  const badMaxOvr = path.join(tmp, 'bad-max-ovr.json');
  fs.writeFileSync(badMaxOvr, JSON.stringify({
    overrides: { 'ext-cjk-skill': { domain: 'repo', max_bytes: -10 } },
  }));
  const badMaxDoc = runDoctor({ skillsDirs: [ovrBloatDir], noMcp: true, overridesPath: badMaxOvr });
  assert.equal(badMaxDoc.exitCode, 2);
  assert.ok(badMaxDoc.result.findings.some((f) => f.kind === 'override_schema_warning' && f.field === 'max_bytes'));

  // 8. MCP binary path check, schema budget audit, cache observation check & explicit --mcp-schema-dir validation
  const mcpAuditSkills = path.join(tmp, 'mcp-audit-skills');
  fs.mkdirSync(mcpAuditSkills, { recursive: true });
  const existingExe = path.join(tmp, 'fake-node.exe');
  fs.writeFileSync(existingExe, 'stub');
  const existingEntry = path.join(tmp, 'server.mjs');
  fs.writeFileSync(existingEntry, 'export {};\n');
  const missingChrome = path.join(tmp, 'missing-chromium.exe');

  const mcpAuditCfg = path.join(tmp, 'mcp-audit.json');
  fs.writeFileSync(mcpAuditCfg, JSON.stringify({
    mcpServers: {
      playwright: {
        command: existingExe,
        args: [existingEntry, '--executable-path', missingChrome],
      },
      unloaded: {
        command: existingExe,
        args: [existingEntry],
      },
      disabledSrv: {
        disabled: true,
        command: path.join(tmp, 'never-checked.exe'),
      },
    },
  }, null, 2));

  const mcpSchemaCache = path.join(tmp, 'mcp-schema-cache');
  const pwSchemaDir = path.join(mcpSchemaCache, 'playwright');
  fs.mkdirSync(pwSchemaDir, { recursive: true });
  for (let i = 0; i < 16; i++) {
    fs.writeFileSync(path.join(pwSchemaDir, `tool_${i}.json`), JSON.stringify({ name: `tool_${i}`, desc: 'x'.repeat(200) }));
  }

  const mcpAuditOvr = path.join(tmp, 'mcp-audit-ovr.json');
  fs.writeFileSync(mcpAuditOvr, JSON.stringify({
    overrides: {
      'mcp:playwright': { domain: 'web_media', not_for: ['Local CDP session reuse (use browser-cdp)'] },
      'mcp:unloaded': { domain: 'general', not_for: ['Unrelated tasks'] },
      'mcp:disabledSrv': { domain: 'general', not_for: ['Disabled'] },
    },
  }, null, 2));

  const mcpAuditDoc = runDoctor({
    skillsDirs: [mcpAuditSkills],
    mcpCfgPath: mcpAuditCfg,
    mcpSchemaDir: mcpSchemaCache,
    overridesPath: mcpAuditOvr,
  });
  assert.equal(mcpAuditDoc.exitCode, 2);
  assert.equal(mcpAuditDoc.result.summary.mcp_broken_paths_count, 1, 'missing --executable-path caught, disabledSrv skipped');
  assert.equal(mcpAuditDoc.result.summary.mcp_schema_bloated_count, 1, '16 tools exceeds default 15-tool budget');
  assert.equal(mcpAuditDoc.result.summary.mcp_not_observed_in_cache_count, 1, 'unloaded server flagged as not observed in cache');
  assert.ok(mcpAuditDoc.result.findings.some((f) => f.kind === 'mcp_broken_path' && f.skill === 'mcp:playwright'));
  assert.ok(mcpAuditDoc.result.findings.some((f) => f.kind === 'mcp_schema_bloated' && f.skill === 'mcp:playwright'));
  assert.ok(mcpAuditDoc.result.findings.some((f) => f.kind === 'mcp_not_observed_in_cache' && f.skill === 'mcp:unloaded'));
  const mcpReport = formatDoctorReport(mcpAuditDoc.result);
  assert.match(mcpReport, /MCP Schema Footprint:/);
  assert.match(mcpReport, /\| playwright \| 16 \|/);

  // Empty/wiped schema cache directory MUST still flag every enabled configured MCP as not observed
  const emptySchemaCache = path.join(tmp, 'empty-mcp-schema-cache');
  fs.mkdirSync(emptySchemaCache, { recursive: true });
  const emptyCacheDoc = runDoctor({
    skillsDirs: [mcpAuditSkills],
    mcpCfgPath: mcpAuditCfg,
    mcpSchemaDir: emptySchemaCache,
    overridesPath: mcpAuditOvr,
  });
  assert.equal(emptyCacheDoc.exitCode, 2);
  assert.equal(emptyCacheDoc.result.summary.mcp_not_observed_in_cache_count, 2, 'empty schema cache must flag all enabled configured MCPs');

  // Explicit nonexistent --mcp-schema-dir returns exitCode 1
  const badSchemaDoc = runDoctor({ skillsDirs: [mcpAuditSkills], mcpCfgPath: mcpAuditCfg, mcpSchemaDir: path.join(tmp, 'no-such-cache') });
  assert.equal(badSchemaDoc.exitCode, 1);

  // 9. Hot/cold duplicate skill emits non-blocking warning (exitCode stays 0 when no blocking findings);
  //    blocking issues in cold skills still trigger exit 2; missing explicit --cold-skills-dir exits 1
  const dupHotDir = path.join(tmp, 'dup-hot');
  const dupColdDir = path.join(tmp, 'dup-cold');
  fs.mkdirSync(path.join(dupHotDir, 'shared-clean'), { recursive: true });
  fs.mkdirSync(path.join(dupColdDir, 'shared-clean'), { recursive: true });
  fs.mkdirSync(path.join(dupColdDir, 'cold-clean'), { recursive: true });
  fs.writeFileSync(
    path.join(dupHotDir, 'shared-clean', 'SKILL.md'),
    '---\nname: shared-clean\nx-domain: repo\ndescription: "Hot copy. Use when checking git hooks. Not for DB."\n---\n# Hot\n'
  );
  fs.writeFileSync(
    path.join(dupColdDir, 'shared-clean', 'SKILL.md'),
    '---\nname: shared-clean\nx-domain: repo\ndescription: "Shadowed cold copy. Use when checking git hooks. Not for DB."\n---\n# Cold\n'
  );
  fs.writeFileSync(
    path.join(dupColdDir, 'cold-clean', 'SKILL.md'),
    '---\nname: cold-clean\nx-domain: db\ndescription: "Cold clean skill. Use when inspecting Postgres tables. Not for git."\n---\n# Cold Clean\n'
  );
  const dupDoc = runDoctor({
    skillsDirs: [dupHotDir],
    coldSkillsDirs: [dupColdDir],
    noMcp: true,
    overridesPath: emptyOvr,
  });
  assert.equal(dupDoc.exitCode, 0, 'duplicate_hot_cold_skill warning must be non-blocking');
  assert.equal(dupDoc.result.summary.hot_skills_scanned, 1);
  assert.equal(dupDoc.result.summary.cold_skills_scanned, 1);
  assert.equal(dupDoc.result.summary.duplicate_hot_cold_count, 1);
  assert.equal(dupDoc.result.warnings.length, 1);
  assert.equal(dupDoc.result.warnings[0].kind, 'duplicate_hot_cold_skill');
  assert.equal(dupDoc.result.warnings[0].skill, 'shared-clean');
  const dupReport = formatDoctorReport(dupDoc.result);
  assert.match(dupReport, /Warnings \(non-blocking\):/);
  assert.match(dupReport, /duplicate_hot_cold_skill/);

  // Blocking issue in cold dir (broken link) still fails doctor with exit 2
  const brokenColdDir = path.join(tmp, 'broken-cold');
  fs.mkdirSync(path.join(brokenColdDir, 'bad-cold'), { recursive: true });
  fs.writeFileSync(
    path.join(brokenColdDir, 'bad-cold', 'SKILL.md'),
    '---\nname: bad-cold\nx-domain: deploy\ndescription: "Bad cold skill. Use when testing links. Not for db."\n---\nSee [broken](references/nope.md)\n'
  );
  const brokenColdDoc = runDoctor({
    skillsDirs: [dupHotDir],
    coldSkillsDirs: [brokenColdDir],
    noMcp: true,
    overridesPath: emptyOvr,
  });
  assert.equal(brokenColdDoc.exitCode, 2);
  assert.ok(brokenColdDoc.result.findings.some((f) => f.kind === 'broken_link' && f.skill === 'bad-cold'));

  const missingColdDoc = runDoctor({ skillsDirs: [dupHotDir], coldSkillsDirs: [path.join(tmp, 'no-such-cold')], noMcp: true });
  assert.equal(missingColdDoc.exitCode, 1);

  console.log('test_doctor.mjs PASSED (9/9)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
