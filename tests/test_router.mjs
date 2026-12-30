import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildLiveCatalog,
  collectTieredSkillEntries,
  detectDirectNoTool,
  discoverColdSkillDirs,
  execSafe,
  extractRoutingClauses,
  loadDomainsConfig,
  loadOrSyncCatalog,
  parseDescription,
  parseFrontmatterDomain,
  runBrief,
  runInspect,
  runList,
  scoreTwoStage,
  syncLiveCatalog,
} from '../src/index.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-router-test-with spaces-'));
try {
  const skillsDir = path.join(tmp, 'skills');
  const skillsDir2 = path.join(tmp, 'skills-extra');
  const ovrFile = path.join(tmp, 'router_overrides.json');
  const catFile = path.join(tmp, 'live_catalog.json');
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.mkdirSync(skillsDir2, { recursive: true });
  fs.writeFileSync(ovrFile, JSON.stringify({ _doc: 'test', overrides: {} }, null, 2));

  const common = {
    skillsDirs: [skillsDir],
    noMcp: true,
    overridesPath: ovrFile,
    outFile: catFile,
  };

  // 1. Initial skill triggers auto_synced: true, then cached auto_synced: false
  fs.mkdirSync(path.join(skillsDir, 'deploy-helper'), { recursive: true });
  fs.writeFileSync(
    path.join(skillsDir, 'deploy-helper', 'SKILL.md'),
    '---\nname: deploy-helper\nx-domain: deploy\ndescription: "Deploy compose services. Use when deploying compose apps. Not for DB migrations."\n---\n# Helper\n'
  );
  const firstLoad = loadOrSyncCatalog(common);
  assert.equal(firstLoad.auto_synced, true);
  assert.equal(firstLoad.catalog.length, 1);

  const secondLoad = loadOrSyncCatalog(common);
  assert.equal(secondLoad.auto_synced, false);

  // 2. Drop new skill with x-domain: db without calling sync -> auto-refreshes
  fs.mkdirSync(path.join(skillsDir, 'pg-schema-audit'), { recursive: true });
  fs.writeFileSync(
    path.join(skillsDir, 'pg-schema-audit', 'SKILL.md'),
    '---\nname: pg-schema-audit\nx-domain: db\ndescription: "Audit Postgres permissions. Use when checking database grants and schema foreign keys. Not for Docker deploy."\n---\n# PG\n'
  );
  const thirdLoad = loadOrSyncCatalog(common);
  assert.equal(thirdLoad.auto_synced, true);
  assert.equal(thirdLoad.catalog.length, 2);

  const insDb = runInspect('checking pg-schema-audit database grants', common);
  assert.equal(insDb.exitCode, 0);
  assert.equal(insDb.result.auto_synced, false);
  assert.equal(insDb.result.predicted, 'db/pg-schema-audit');

  // 3. Direct-no-tool abstention (English + Chinese)
  assert.equal(detectDirectNoTool('fix typo in README.md').isDirect, true);
  assert.equal(detectDirectNoTool('check git status').isDirect, true);
  assert.equal(detectDirectNoTool('把 README.md 第一行标题里的 Draft 删掉').isDirect, true);
  assert.equal(detectDirectNoTool('audit .env against .env.example before deploy').isDirect, false);

  // 4. Crowded missing Not-for triggers sync warning & inspect ambiguity; overrides fix without editing SKILL.md
  const extDir = path.join(tmp, 'ext-skills');
  const extOvr = path.join(tmp, 'ext_overrides.json');
  const extCat = path.join(tmp, 'ext_catalog.json');
  const extOpts = { skillsDirs: [extDir], noMcp: true, overridesPath: extOvr, outFile: extCat };
  fs.mkdirSync(path.join(extDir, 'pg-helper-a'), { recursive: true });
  fs.mkdirSync(path.join(extDir, 'pg-helper-b'), { recursive: true });
  fs.writeFileSync(extOvr, JSON.stringify({ _doc: 'ext', overrides: {} }, null, 2));

  const pathA = path.join(extDir, 'pg-helper-a', 'SKILL.md');
  const pathB = path.join(extDir, 'pg-helper-b', 'SKILL.md');
  fs.writeFileSync(
    pathA,
    '---\nname: pg-helper-a\nx-domain: db\ndescription: "PostgreSQL schema foreign key index check tool. Use when tuning database indexes."\n---\n# A\n'
  );
  fs.writeFileSync(
    pathB,
    '---\nname: pg-helper-b\nx-domain: db\ndescription: "PostgreSQL query slow runtime index check tool. Use when tuning database queries."\n---\n# B\n'
  );
  const hashA = crypto.createHash('sha256').update(fs.readFileSync(pathA)).digest('hex');
  const hashB = crypto.createHash('sha256').update(fs.readFileSync(pathB)).digest('hex');

  const extSync = syncLiveCatalog(extOpts);
  assert.equal(extSync.summary.missing_not_for_count, 2);
  assert.equal(extSync.summary.crowded_missing_not_for.length, 2);
  assert.ok(extSync.summary.crowded_missing_not_for[0].suggested_override.not_for.length >= 1);

  const ambig = runInspect('PostgreSQL database tuning index check', extOpts);
  assert.equal(ambig.result.ambiguous, true);
  assert.equal(ambig.result.missing_not_for_warning, true);
  assert.equal(ambig.result.recommended_action, 'llm_disambiguate_top_candidates');
  assert.ok(ambig.result.candidates.length >= 2);

  // Zero-invasion overrides resolve ambiguity without altering SKILL.md bytes
  fs.writeFileSync(extOvr, JSON.stringify({
    _doc: 'resolved',
    overrides: {
      'pg-helper-a': {
        domain: 'db',
        aka: ['schema foreign key index check'],
        not_for: ['slow query runtime tuning'],
      },
      'pg-helper-b': {
        domain: 'db',
        aka: ['slow query runtime tuning'],
        not_for: ['schema foreign key index check'],
      },
    },
  }, null, 2));

  const resolved = runInspect('PostgreSQL schema foreign key index check', extOpts);
  assert.equal(resolved.result.auto_synced, true);
  assert.equal(resolved.result.predicted, 'db/pg-helper-a');
  assert.equal(resolved.result.ambiguous, false);
  assert.equal(resolved.result.missing_not_for_warning, false);

  const cleanSync = syncLiveCatalog(extOpts);
  assert.equal(cleanSync.summary.missing_not_for_count, 0);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(pathA)).digest('hex'), hashA);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(pathB)).digest('hex'), hashB);

  // 5. Non-array not_for emits explicit warning instead of silent drop
  const warnOvr = path.join(tmp, 'warn_overrides.json');
  fs.writeFileSync(warnOvr, JSON.stringify({
    overrides: {
      'pg-helper-a': {
        domain: 'db',
        not_for: 'slow query runtime tuning',
      },
    },
  }, null, 2));
  const warnSync = syncLiveCatalog({ ...extOpts, overridesPath: warnOvr });
  assert.ok(warnSync.summary.override_warnings.length >= 1);
  assert.equal(warnSync.summary.override_warnings[0].field, 'not_for');

  // 6. Sibling brand-token self-penalty protection
  const siblingCatalog = [
    {
      id: 'meta_collab/codex-cli-calling',
      name: 'codex-cli-calling',
      domain: 'meta_collab',
      kind: 'skill',
      purpose: 'Invoke Codex CLI non-interactively via codex exec for CI scripts.',
      use_when: 'running single-shot codex exec CLI commands or CI automation',
      not_for: ['multi-phase collaborative review loops (use codex-collab)'],
      aka: ['codex exec', 'headless codex'],
      entry: 'skill:codex-cli-calling',
    },
    {
      id: 'meta_collab/codex-collab',
      name: 'codex-collab',
      domain: 'meta_collab',
      kind: 'skill',
      purpose: 'Multi-phase dual-agent planning and adversarial review loops with Codex.',
      use_when: 'multi-phase Codex review and adversarial iteration',
      not_for: ['single-shot non-interactive codex exec snippets (use codex-cli-calling)'],
      aka: ['codex collaboration'],
      entry: 'skill:codex-collab',
    },
  ];
  const sibRes = scoreTwoStage(siblingCatalog, 'codex exec single-shot CI script');
  assert.equal(sibRes.predicted, 'meta_collab/codex-cli-calling');
  assert.equal(sibRes.top_k[0].penalized.length, 0, 'Self brand token must not self-penalize');

  // 7. Custom domains.json support + multi-dir deduplication
  const customDomainsFile = path.join(tmp, 'domains.json');
  fs.writeFileSync(customDomainsFile, JSON.stringify({
    domains: {
      ml_ops: {
        brief: 'Machine learning training and GPU pipelines',
        priors: 'pytorch cuda lora training dataset',
        namePatterns: ['^ml-'],
        textPatterns: ['\\b(?:pytorch|cuda|lora)\\b'],
      },
    },
  }, null, 2));
  fs.mkdirSync(path.join(skillsDir2, 'ml-lora-tune'), { recursive: true });
  fs.writeFileSync(
    path.join(skillsDir2, 'ml-lora-tune', 'SKILL.md'),
    '---\nname: ml-lora-tune\ndescription: "Fine-tune LoRA weights on PyTorch. Use when training LoRA adapters. Not for SQL queries."\n---\n# ML\n'
  );
  // Duplicate skill name in second dir should deduplicate to first dir
  fs.mkdirSync(path.join(skillsDir2, 'deploy-helper'), { recursive: true });
  fs.writeFileSync(
    path.join(skillsDir2, 'deploy-helper', 'SKILL.md'),
    '---\nname: deploy-helper\nx-domain: deploy\ndescription: "Duplicate"\n---\n'
  );
  const domCfg = loadDomainsConfig(customDomainsFile, tmp);
  assert.equal(domCfg.ok, true);
  const multiCat = buildLiveCatalog({
    skillsDirs: [skillsDir, skillsDir2],
    noMcp: true,
    domainsPath: customDomainsFile,
    overridesPath: ovrFile,
  });
  assert.equal(multiCat.length, 3);
  const mlItem = multiCat.find((x) => x.name === 'ml-lora-tune');
  assert.equal(mlItem?.domain, 'ml_ops');

  // 8. Custom domain priority beats built-in domains when both match
  const prioDomFile = path.join(tmp, 'prio_domains.json');
  fs.writeFileSync(prioDomFile, JSON.stringify({
    domains: {
      ml_sec: {
        brief: 'ML security & model adversarial defense',
        priors: 'pytorch adversarial security',
        namePatterns: ['^ml-'],
        textPatterns: ['\\badversarial\\b'],
      },
    },
  }, null, 2));
  const prioSkills = path.join(tmp, 'prio-skills');
  fs.mkdirSync(path.join(prioSkills, 'ml-guard'), { recursive: true });
  fs.writeFileSync(
    path.join(prioSkills, 'ml-guard', 'SKILL.md'),
    '---\nname: ml-guard\ndescription: "Adversarial security check. Use when auditing security. Not for SQL."\n---\n# Guard\n'
  );
  const prioCat = buildLiveCatalog({ skillsDirs: [prioSkills], noMcp: true, domainsPath: prioDomFile });
  assert.equal(prioCat[0].domain, 'ml_sec');

  // 9. Invalid regex in domains.json returns { ok: false } instead of crashing
  const badDomFile = path.join(tmp, 'bad_domains.json');
  fs.writeFileSync(badDomFile, JSON.stringify({
    domains: { broken: { namePatterns: ['['] } },
  }, null, 2));
  const badDomRes = loadDomainsConfig(badDomFile, tmp);
  assert.equal(badDomRes.ok, false);
  assert.match(badDomRes.error, /Invalid regex/);

  // 10. Explicit nonexistent --mcp-cfg throws cleanly
  assert.throws(
    () => buildLiveCatalog({ skillsDirs: [skillsDir], mcpCfgPath: path.join(tmp, 'missing-mcp.json') }),
    /MCP config file not found/
  );

  // 11. UTF-8 BOM, multiline block scalar with blank line, plain continuation, Not-for before Use-when
  const bomSkillMd = '\uFEFF---\nname: bom-skill\nx-domain: db\ndescription: >-\n  Audit Postgres tables.\n\n  Not for Docker deploy.\n  Use when checking Postgres indexes.\n---\n';
  const parsedBomDesc = parseDescription(bomSkillMd);
  assert.match(parsedBomDesc, /Audit Postgres tables\./);
  assert.match(parsedBomDesc, /Use when checking Postgres indexes\./);
  const bomDir = path.join(tmp, 'bom-skills');
  fs.mkdirSync(path.join(bomDir, 'bom-skill'), { recursive: true });
  fs.writeFileSync(path.join(bomDir, 'bom-skill', 'SKILL.md'), bomSkillMd);
  const bomCat = buildLiveCatalog({ skillsDirs: [bomDir], noMcp: true });
  assert.equal(bomCat[0].domain, 'db');
  assert.match(bomCat[0].use_when, /checking Postgres indexes/);
  assert.deepEqual(bomCat[0].not_for, ['Docker deploy']);

  const plainMultiline = '---\nname: plain-ml\ndescription: First line\n  second line continuation.\n---\n';
  assert.equal(parseDescription(plainMultiline), 'First line second line continuation.');

  // 12. Fingerprint tracks scripts/probe_*.mjs additions & recovers corrupt cache JSON
  const fpCatFile = path.join(tmp, 'fp_cat.json');
  const fpOpts = { skillsDirs: [bomDir], noMcp: true, outFile: fpCatFile };
  const fp1 = loadOrSyncCatalog(fpOpts);
  assert.equal(fp1.auto_synced, true);
  fs.mkdirSync(path.join(bomDir, 'bom-skill', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(bomDir, 'bom-skill', 'scripts', 'probe_bom_skill.mjs'), '// probe\n');
  const fp2 = loadOrSyncCatalog(fpOpts);
  assert.equal(fp2.auto_synced, true);
  assert.match(fp2.catalog[0].entry, /probe_bom_skill\.mjs/);

  fs.writeFileSync(fpCatFile, '{corrupt json', 'utf8');
  const fp3 = loadOrSyncCatalog(fpOpts);
  assert.equal(fp3.auto_synced, true);
  assert.equal(fp3.catalog.length, 1);

  // 13. inspect --domain validation, NONE non-ambiguous, and tightened simpleReadOrStatus guard
  const badDomInspect = runInspect('anything', { ...fpOpts, domain: 'nonexistent-domain' });
  assert.equal(badDomInspect.exitCode, 1);
  const explicitDomInspect = runInspect('just read postgres indexes', { ...fpOpts, domain: 'db' });
  assert.equal(explicitDomInspect.exitCode, 0);
  assert.equal(explicitDomInspect.result.direct_no_tool, false);
  assert.equal(explicitDomInspect.result.predicted, 'db/bom-skill');

  assert.equal(detectDirectNoTool('check git log for bot commits').isDirect, false);
  assert.equal(detectDirectNoTool('check package.json lifecycle scripts').isDirect, false);

  const lowScorePair = [
    { id: 'db/a', name: 'a', domain: 'db', kind: 'skill', purpose: 'alpha', use_when: 'alpha', not_for: [], aka: [], entry: 'skill:a' },
    { id: 'db/b', name: 'b', domain: 'db', kind: 'skill', purpose: 'beta', use_when: 'beta', not_for: [], aka: [], entry: 'skill:b' },
  ];
  const lowIns = scoreTwoStage(lowScorePair, 'completely unrelated zzz');
  assert.equal(lowIns.predicted, 'NONE');

  // 14. Windows execSafe handles spaces in BOTH .cmd path and arguments
  if (process.platform === 'win32') {
    const cmdDir = path.join(tmp, 'bin with spaces');
    fs.mkdirSync(cmdDir, { recursive: true });
    const cmdFile = path.join(cmdDir, 'my tool.cmd');
    fs.writeFileSync(cmdFile, '@echo off\r\necho %~1^|%~2\r\n', 'utf8');
    const cmdOut = execSafe(cmdFile, ['hello world', 'second arg'], { encoding: 'utf8' }).trim();
    assert.equal(cmdOut, 'hello world|second arg');
  }

  // 15. General-domain Chinese queries, topDomScore===0 -> NONE, CJK+ASCII compound matching, bare git status, Use immediately before, unknown override domain
  const genSkillsDir = path.join(tmp, 'gen-skills');
  fs.mkdirSync(path.join(genSkillsDir, 'photo-fix'), { recursive: true });
  fs.mkdirSync(path.join(genSkillsDir, 'story-deslop'), { recursive: true });
  fs.mkdirSync(path.join(genSkillsDir, 'story-long-write'), { recursive: true });
  fs.mkdirSync(path.join(genSkillsDir, 'quality-gate'), { recursive: true });
  fs.writeFileSync(path.join(genSkillsDir, 'photo-fix', 'SKILL.md'), '---\nname: photo-fix\nx-domain: web_media\ndescription: "Retouch photos. Use when editing photo lighting. Not for novel writing."\n---\n');
  fs.writeFileSync(path.join(genSkillsDir, 'story-deslop', 'SKILL.md'), '---\nname: story-deslop\ndescription: "小说正文去AI味润色。Use when 「帮这章去AI味」「网文去AI味润色」。Not for 制定长篇全局写作纪律。"\n---\n');
  fs.writeFileSync(path.join(genSkillsDir, 'story-long-write', 'SKILL.md'), '---\nname: story-long-write\ndescription: "长篇网文规划与连载写作。Use when 「我想写小说」「帮我开书」「出卷纲」。Not for 短篇小说创作。"\n---\n');
  fs.writeFileSync(path.join(genSkillsDir, 'quality-gate', 'SKILL.md'), '---\nname: quality-gate\nx-domain: meta_collab\ndescription: "长篇全局质量闸门。Use when 制定长篇写作纪律或质量体系，不用于单章已成稿做三层表达式去 AI 味润色（use story-deslop）。"\n---\n');

  const genOvrPath = path.join(tmp, 'gen-overrides.json');
  fs.writeFileSync(genOvrPath, JSON.stringify({
    overrides: {
      'photo-fix': { domain: 'web_media', aka: ['修照片'] },
      'bogus-entry': { domain: 'no_such_domain' },
    },
  }, null, 2));

  const genDomPath = path.join(tmp, 'gen-domains.json');
  fs.writeFileSync(genDomPath, JSON.stringify({ domains: {} }, null, 2));

  const genCat = buildLiveCatalog({ skillsDirs: [genSkillsDir], noMcp: true, overridesPath: genOvrPath, domainsPath: genDomPath });
  assert.ok(buildLiveCatalog.lastMeta.overrideWarnings.some((w) => w.field === 'domain' && /no_such_domain/.test(w.message)));

  const novelRes = scoreTwoStage(genCat, '我想写小说');
  assert.equal(novelRes.predicted, 'general/story-long-write');
  const deslopRes = scoreTwoStage(genCat, '帮这章去AI味');
  assert.equal(deslopRes.predicted, 'general/story-deslop');
  const unrelatedRes = scoreTwoStage(genCat, 'totally_unrelated_quantum_foobar');
  assert.equal(unrelatedRes.predicted, 'NONE');
  assert.deepEqual(unrelatedRes.stage1_domains, []);

  assert.equal(detectDirectNoTool('git status').isDirect, true);
  assert.equal(detectDirectNoTool('git status --short').isDirect, true);
  assert.equal(detectDirectNoTool('git status audit secrets').isDirect, false);
  assert.equal(detectDirectNoTool('把 README.md 里的拼写错别字改一下').isDirect, true);
  assert.equal(detectDirectNoTool('改一下首页副标题文案').isDirect, true);
  assert.equal(detectDirectNoTool('把 README.md 里的硬编码路径和密钥审计一下').isDirect, false);

  const immClauses = extractRoutingClauses('Verify evidence. Use immediately before any completion claim, commit, or PR，不用于 early exploration.');
  assert.equal(immClauses.hasUseWhen, true);
  assert.equal(immClauses.hasNotFor, true);
  assert.match(immClauses.notFor[0], /early exploration/);

  // 16. Hot/cold two-tier discovery, hermetic isolation, hot precedence, fingerprint sync, inspect cold load_hint & cold index
  const tierWs = path.join(tmp, 'tier-ws');
  const hotDir = path.join(tierWs, '.agents', 'skills');
  const defaultColdDir = path.join(tierWs, '.agents', 'skills-cold');
  const explicitColdDir = path.join(tmp, 'custom-cold-skills');
  const tierCatFile = path.join(tmp, 'tier-catalog.json');
  fs.mkdirSync(path.join(hotDir, 'hot-core'), { recursive: true });
  fs.mkdirSync(path.join(hotDir, 'shared-dup'), { recursive: true });
  fs.mkdirSync(path.join(defaultColdDir, 'default-cold-only'), { recursive: true });
  fs.mkdirSync(path.join(explicitColdDir, 'shared-dup'), { recursive: true });
  fs.mkdirSync(path.join(explicitColdDir, 'cold-novel-writer'), { recursive: true });
  fs.mkdirSync(path.join(explicitColdDir, 'cold-docker-portal'), { recursive: true });

  fs.writeFileSync(
    path.join(hotDir, 'hot-core', 'SKILL.md'),
    '---\nname: hot-core\nx-domain: repo\ndescription: "Core hot repo helper. Use when auditing repo commits. Not for novel writing."\n---\n# Hot\n'
  );
  fs.writeFileSync(
    path.join(hotDir, 'shared-dup', 'SKILL.md'),
    '---\nname: shared-dup\nx-domain: db\ndescription: "Hot version wins. Use when checking hot postgres migrations. Not for docker."\n---\n# Hot Dup\n'
  );
  fs.writeFileSync(
    path.join(defaultColdDir, 'default-cold-only', 'SKILL.md'),
    '---\nname: default-cold-only\nx-domain: docs_io\ndescription: "Default cold skill. Use when converting slides. Not for git."\n---\n# Default Cold\n'
  );
  fs.writeFileSync(
    path.join(explicitColdDir, 'shared-dup', 'SKILL.md'),
    '---\nname: shared-dup\nx-domain: db\ndescription: "Shadowed cold version. Use when checking shadowed cold copy. Not for docker."\n---\n# Cold Dup\n'
  );
  fs.writeFileSync(
    path.join(explicitColdDir, 'cold-novel-writer', 'SKILL.md'),
    '---\nname: cold-novel-writer\nx-domain: general\ndescription: "长篇连载网文写作。Use when 写长篇连载小说大纲与章节。Not for 代码审计。"\n---\n# Cold Novel\n'
  );
  fs.writeFileSync(
    path.join(explicitColdDir, 'cold-docker-portal', 'SKILL.md'),
    '---\nname: cold-docker-portal\nx-domain: deploy\ndescription: "Multi-app Docker portal hosting. Use when deploying multi-app docker tar portal. Not for novel writing."\n---\n# Cold Docker\n'
  );

  // Hermetic isolation: explicit --skills-dir without --cold-skills-dir must NOT probe cwd/.agents/skills-cold or host ~/.agents/skills-cold
  assert.deepEqual(discoverColdSkillDirs({ hasExplicitHot: true, cwd: tierWs }), []);
  const isolatedHotOnly = buildLiveCatalog({ skillsDirs: [hotDir], cwd: tierWs, noMcp: true, overridesPath: ovrFile });
  assert.equal(isolatedHotOnly.some((x) => x.name === 'default-cold-only'), false, 'explicit hot dir must not leak cwd/.agents/skills-cold');
  assert.ok(isolatedHotOnly.every((x) => x.tier === 'hot'));

  // Default auto-probe (isolated HOME) discovers BOTH <cwd>/.agents/skills-cold and ~/.agents/skills-cold
  const isolatedHome = path.join(tmp, 'tier-isolated-home');
  const homeColdSkillDir = path.join(isolatedHome, '.agents', 'skills-cold', 'home-cold-skill');
  fs.mkdirSync(homeColdSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(homeColdSkillDir, 'SKILL.md'),
    '---\nname: home-cold-skill\nx-domain: sec\ndescription: "Home cold sec scanner. Use when scanning secrets. Not for novel."\n---\n'
  );
  const autoDiscOut = execFileSync(
    'node',
    [
      '-e',
      `import { buildLiveCatalog } from ${JSON.stringify(new URL('../src/index.mjs', import.meta.url).href)}; const cat = buildLiveCatalog({ cwd: process.argv[1], noMcp: true, overridesPath: process.argv[2] }); console.log(JSON.stringify(cat.map((x) => ({ name: x.name, tier: x.tier }))));`,
      tierWs,
      ovrFile,
    ],
    { encoding: 'utf8', env: { ...process.env, HOME: isolatedHome, USERPROFILE: isolatedHome } }
  );
  const autoDiscParsed = JSON.parse(autoDiscOut);
  assert.ok(autoDiscParsed.some((x) => x.name === 'hot-core' && x.tier === 'hot'));
  assert.ok(autoDiscParsed.some((x) => x.name === 'default-cold-only' && x.tier === 'cold'));
  assert.ok(autoDiscParsed.some((x) => x.name === 'home-cold-skill' && x.tier === 'cold'));

  // Hot-tier precedence + duplicate recording + same realMd no-duplicate check
  const tieredCheck = collectTieredSkillEntries({ hotDirs: [hotDir], coldDirs: [explicitColdDir] });
  assert.equal(tieredCheck.duplicates.length, 1);
  assert.equal(tieredCheck.duplicates[0].name, 'shared-dup');
  assert.equal(tieredCheck.entries.find((e) => e.name === 'shared-dup')?.tier, 'hot');
  const sameRootCheck = collectTieredSkillEntries({ hotDirs: [hotDir], coldDirs: [hotDir] });
  assert.equal(sameRootCheck.duplicates.length, 0, 'identical realMd across hot/cold must NOT be flagged as duplicate');

  // Catalog, fingerprint refresh on cold changes, brief/list/inspect cold metadata
  const tierOpts = {
    skillsDirs: [hotDir],
    coldSkillsDirs: [explicitColdDir],
    noMcp: true,
    overridesPath: ovrFile,
    outFile: tierCatFile,
  };
  const briefRes = runBrief(tierOpts);
  assert.equal(briefRes.exitCode, 0);
  assert.equal(briefRes.result.hot_skills, 2);
  assert.equal(briefRes.result.cold_skills, 2);

  const listDeploy = runList('deploy', tierOpts);
  assert.equal(listDeploy.exitCode, 0);
  assert.equal(listDeploy.result.items[0].tier, 'cold');
  assert.ok(fs.existsSync(listDeploy.result.items[0].skill_md));

  const coldInspect = runInspect('写长篇连载小说大纲与章节', tierOpts);
  assert.equal(coldInspect.exitCode, 0);
  assert.equal(coldInspect.result.predicted, 'general/cold-novel-writer');
  assert.equal(coldInspect.result.predicted_tier, 'cold');
  assert.equal(coldInspect.result.load_hint, 'cold_skill_read_md');
  assert.ok(fs.existsSync(coldInspect.result.predicted_skill_md));
  assert.equal(coldInspect.result.top_k[0].tier, 'cold');
  assert.equal(coldInspect.result.top_k[0].skill_md, coldInspect.result.predicted_skill_md);

  // Cold-dir mutation triggers automatic fingerprint sync
  fs.mkdirSync(path.join(explicitColdDir, 'cold-new-added'), { recursive: true });
  fs.writeFileSync(
    path.join(explicitColdDir, 'cold-new-added', 'SKILL.md'),
    '---\nname: cold-new-added\nx-domain: eval\ndescription: "Evaluate OSS repos. Use when vetting third-party OSS. Not for novel."\n---\n'
  );
  const briefAfterColdAdd = runBrief(tierOpts);
  assert.equal(briefAfterColdAdd.result.auto_synced, true, 'adding a skill to cold dir must refresh catalog fingerprint');
  assert.equal(briefAfterColdAdd.result.cold_skills, 3);

  // brief --cold-index renders bounded markdown with markers + graceful empty block
  const coldIdxRes = runBrief({ ...tierOpts, coldIndex: true });
  assert.equal(coldIdxRes.exitCode, 0);
  assert.equal(coldIdxRes.result.cold_skills_count, 3);
  assert.match(coldIdxRes.result.markdown, /<!-- SKILL_PLUMB_COLD_INDEX_START -->/);
  assert.match(coldIdxRes.result.markdown, /<!-- SKILL_PLUMB_COLD_INDEX_END -->/);
  assert.match(coldIdxRes.result.markdown, /--cold-skills-dir/);

  const emptyColdIdx = runBrief({ skillsDirs: [hotDir], noMcp: true, overridesPath: ovrFile, outFile: path.join(tmp, 'empty-cold-cat.json'), coldIndex: true });
  assert.equal(emptyColdIdx.exitCode, 0);
  assert.equal(emptyColdIdx.result.cold_skills_count, 0);
  assert.match(emptyColdIdx.result.markdown, /No cold-tier skills indexed/);

  // 17. Meta-skill 'skill' token recall & CJK pronoun stop-grams prevent colloquial misrouting
  const metaCatalog = [
    {
      id: 'meta_collab/skill-reviewer',
      name: 'skill-reviewer',
      domain: 'meta_collab',
      kind: 'skill',
      purpose: 'Review skill quality and Plan-D compliance.',
      use_when: 'auditing existing skills quality and specs',
      not_for: ['审查小说剧情漏洞（use story-review）'],
      aka: ['审skill', 'skill规范', 'skill质量'],
      entry: 'skill:skill-reviewer',
    },
    {
      id: 'general/resume-helper',
      name: 'resume-helper',
      domain: 'general',
      kind: 'skill',
      purpose: 'Optimize architect resumes.',
      use_when: '优化架构师简历',
      not_for: ['小说导入'],
      aka: ['简历', '改简历'],
      entry: 'skill:resume-helper',
    },
    {
      id: 'general/story-import',
      name: 'story-import',
      domain: 'general',
      kind: 'skill',
      purpose: 'Import existing novel drafts.',
      use_when: '把我的书导进来反向解析',
      not_for: ['简历优化'],
      aka: ['导入小说'],
      entry: 'skill:story-import',
    },
  ];
  assert.equal(scoreTwoStage(metaCatalog, '审一下这个skill写的规范吗').predicted, 'meta_collab/skill-reviewer');
  assert.equal(scoreTwoStage(metaCatalog, '改一下我的简历').predicted, 'general/resume-helper');

  // 18. Regression: parseFrontmatterDomain nested-key semantics + worst-case no-domain ReDoS hard-timeout subprocess test
  const nestedWithSubDomainMd = `---\nname: nested-sub\ndescription: "Test nested metadata."\nmetadata:\n  version: 0.88.2 # comment\n  openclaw:\n    domain: nested-should-not-match\n---\n# Body\n`;
  assert.equal(parseFrontmatterDomain(nestedWithSubDomainMd), null, 'nested sub-object domain under metadata must not match top-level metadata.domain');

  const validMetaDomMd = `---\nname: meta-dom\ndescription: "Test meta domain."\nmetadata:\n  version: "1.0"\n  # comment line\n\n  domain: "deploy"\n---\n`;
  assert.equal(parseFrontmatterDomain(validMetaDomMd), 'deploy');
  assert.equal(parseFrontmatterDomain('---\nname: xdom\nx-domain: sec\nmetadata:\n  domain: deploy\n---\n'), 'sec');

  // Worst-case ReDoS stress sample: 30 deeply indented lines under metadata with ZERO `domain:` anywhere, under 2s hard timeout
  const noDomainLines = Array.from({ length: 30 }, (_, i) => `        - name: VAR_${i}\n          description: "Nested description ${i}"`).join('\n');
  const worstCaseRedosMd = `---\nname: heavy-meta\ndescription: "Test no-domain worst-case ReDoS."\nmetadata:\n  version: 0.88.2 # comment\n  openclaw:\n    requires:\n      bins:\n        - tool\n    envVars:\n${noDomainLines}\n---\n# Body\n`;
  const redosFixtureFile = path.join(tmp, 'redos-no-domain.md');
  fs.writeFileSync(redosFixtureFile, worstCaseRedosMd, 'utf8');
  const redosOut = execFileSync(
    'node',
    [
      '-e',
      `import fs from 'node:fs'; import { parseFrontmatterDomain } from ${JSON.stringify(new URL('../src/index.mjs', import.meta.url).href)}; console.log(JSON.stringify(parseFrontmatterDomain(fs.readFileSync(process.argv[1], 'utf8'))));`,
      redosFixtureFile,
    ],
    { encoding: 'utf8', timeout: 2000 }
  ).trim();
  assert.equal(JSON.parse(redosOut), null, 'worst-case no-domain metadata block must return null well within 2s hard timeout');

  console.log('test_router.mjs PASSED (18/18)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
