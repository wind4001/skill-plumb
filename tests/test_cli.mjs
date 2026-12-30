import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'skill-plumb.mjs');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function runCli(args, cwd = ROOT, envOverride = null) {
  try {
    const stdout = execFileSync('node', [BIN, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 25000,
      env: envOverride ? { ...process.env, ...envOverride } : process.env,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (e) {
    return { status: e.status ?? 1, stdout: e.stdout || '', stderr: e.stderr || '' };
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-cli-test-with spaces-'));
try {
  // 1. --help & --version & unknown command
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes(`skill-plumb v${PKG_VERSION}`));

  const ver = runCli(['--version']);
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), PKG_VERSION);

  const unk = runCli(['does-not-exist']);
  assert.equal(unk.status, 1);

  // 2. init-plugin (both formats) with zero personal path leaks
  const pluginDir = path.join(tmp, 'my-plugin');
  const initRes = runCli(['init-plugin', '--out', pluginDir]);
  assert.equal(initRes.status, 0, initRes.stderr);
  assert.ok(fs.existsSync(path.join(pluginDir, 'plugin.json')));
  const agentsContent = fs.readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(agentsContent, /npx --yes skill-plumb inspect/);
  assert.equal(/[A-Za-z]:[/\\]Users[/\\]/i.test(agentsContent), false);

  const agentsFile = path.join(tmp, 'AGENTS.md');
  const initMd = runCli(['init-plugin', '--format', 'agents-md', '--out', agentsFile]);
  assert.equal(initMd.status, 0);
  assert.ok(fs.existsSync(agentsFile));

  // 3. scaffold -> gate -> sync -> brief -> list -> inspect -> doctor via CLI (--catalog vs --out)
  const skillsDir = path.join(tmp, 'skills');
  const catalogOut = path.join(tmp, 'catalog.json');
  const common = ['--skills-dir', skillsDir, '--no-mcp', '--catalog', catalogOut];

  const scaf = runCli([
    'scaffold',
    '--name', 'lockfile-cve-check',
    '--domain', 'sec',
    '--summary', 'Audit lockfiles for known CVE advisories.',
    '--use-when', 'scanning package-lock.json or uv.lock for CVEs',
    '--not-for', 'checking .env config drift (use env-diff-audit)',
    '--out-dir', skillsDir,
    '--skills-dir', skillsDir,
    '--no-mcp',
  ]);
  assert.equal(scaf.status, 0, scaf.stderr);

  const gate = runCli([
    'gate',
    path.join(skillsDir, 'lockfile-cve-check'),
    '--skills-dir', skillsDir,
    '--no-mcp',
    '--no-sync',
  ]);
  assert.equal(gate.status, 0, gate.stdout + gate.stderr);

  const syncReport = path.join(tmp, 'sync-report.json');
  const sync = runCli(['sync', ...common, '--out', syncReport]);
  assert.equal(sync.status, 0, sync.stderr);
  assert.equal(JSON.parse(sync.stdout).skills, 1);
  assert.equal(JSON.parse(fs.readFileSync(syncReport, 'utf8')).skills, 1);
  assert.ok(Array.isArray(JSON.parse(fs.readFileSync(catalogOut, 'utf8'))));

  const brief = runCli(['brief', ...common]);
  assert.equal(brief.status, 0);
  assert.equal(JSON.parse(brief.stdout).total_entries, 1);

  const list = runCli(['list', 'sec', ...common]);
  assert.equal(list.status, 0);
  assert.equal(JSON.parse(list.stdout).items[0].id, 'sec/lockfile-cve-check');

  const inspectReport = path.join(tmp, 'inspect-report.json');
  const inspect = runCli(['inspect', 'scan lockfile-cve-check for CVEs', ...common, '--out', inspectReport]);
  assert.equal(inspect.status, 0);
  assert.equal(JSON.parse(inspect.stdout).predicted, 'sec/lockfile-cve-check');
  assert.equal(JSON.parse(fs.readFileSync(inspectReport, 'utf8')).predicted, 'sec/lockfile-cve-check');
  assert.ok(Array.isArray(JSON.parse(fs.readFileSync(catalogOut, 'utf8'))), '--out on inspect must not overwrite --catalog');

  const doc = runCli(['doctor', '--skills-dir', skillsDir, '--no-mcp', '--json']);
  assert.equal(doc.status, 0, doc.stdout);
  assert.equal(JSON.parse(doc.stdout).summary.findings_count, 0);

  // 4. sync exits 2 when override_warnings exist even if missing_not_for_count === 0
  const warnOvr = path.join(tmp, 'warn-overrides.json');
  fs.writeFileSync(warnOvr, JSON.stringify({
    overrides: {
      'lockfile-cve-check': { domain: 'sec', not_for: 'non-array string warning' },
    },
  }, null, 2));
  const warnSync = runCli(['sync', '--skills-dir', skillsDir, '--no-mcp', '--overrides', warnOvr, '--catalog', catalogOut]);
  assert.equal(warnSync.status, 2);
  assert.ok(JSON.parse(warnSync.stdout).override_warnings.length >= 1);

  // 5. Invalid positive integer options, --out -h, --flag=, extra positionals, and gate --mode bogus exit 1
  assert.equal(runCli(['doctor', '--max-lines', '0', '--skills-dir', skillsDir, '--no-mcp']).status, 1);
  assert.equal(runCli(['inspect', 'scan CVEs', '--limit', 'abc', ...common]).status, 1);
  assert.equal(runCli(['doctor', '--out', '-h', '--skills-dir', skillsDir, '--no-mcp']).status, 1);
  assert.equal(runCli(['doctor', '--mcp-cfg=', '--skills-dir', skillsDir]).status, 1);
  assert.equal(runCli(['doctor', 'extra-arg', '--skills-dir', skillsDir, '--no-mcp']).status, 1);
  assert.equal(runCli(['gate', path.join(skillsDir, 'lockfile-cve-check'), '--mode', 'bogus']).status, 1);

  // 6. scaffold --out <dir> and --flag=val work as documented
  const scafOutFlagDir = path.join(tmp, 'skills-via-out');
  const scafOutRes = runCli([
    'scaffold',
    '--name=out-flag-skill',
    '--domain=repo',
    '--summary=Verify --out works as scaffold output directory.',
    `--out=${scafOutFlagDir}`,
    '--skills-dir', skillsDir,
    '--no-mcp',
  ]);
  assert.equal(scafOutRes.status, 0, scafOutRes.stderr);
  assert.ok(fs.existsSync(path.join(scafOutFlagDir, 'out-flag-skill', 'SKILL.md')));

  // 7. Reject space-separated empty values ("") and fail cleanly with exit 1 JSON on --out <existing_dir> (no EISDIR crash)
  const emptySkillsArg = runCli(['doctor', '--skills-dir', '', '--no-mcp', '--json']);
  assert.equal(emptySkillsArg.status, 1);
  assert.equal(JSON.parse(emptySkillsArg.stderr).exit_code, 1);

  const emptyCatArg = runCli(['sync', '--skills-dir', skillsDir, '--no-mcp', '--catalog', '']);
  assert.equal(emptyCatArg.status, 1);
  assert.equal(JSON.parse(emptyCatArg.stderr).exit_code, 1);

  const existingDir = path.join(tmp, 'existing-dir');
  fs.mkdirSync(existingDir, { recursive: true });
  const docEisdir = runCli(['doctor', '--skills-dir', skillsDir, '--no-mcp', '--out', existingDir]);
  assert.equal(docEisdir.status, 1);
  assert.match(JSON.parse(docEisdir.stderr).error, /Failed to write --out/);

  const gateEisdir = runCli(['gate', path.join(skillsDir, 'lockfile-cve-check'), '--skills-dir', skillsDir, '--no-mcp', '--no-sync', '--skip-verify', '--out', existingDir]);
  assert.equal(gateEisdir.status, 1);
  assert.match(JSON.parse(gateEisdir.stderr).error, /Failed to write --out/);

  // 8. Doctor-only flags must be rejected by non-doctor subcommands
  const badStatsFlag = runCli(['stats', '--mcp-schema-dir', existingDir]);
  assert.equal(badStatsFlag.status, 1);
  assert.match(JSON.parse(badStatsFlag.stderr).error, /Unsupported flag\(s\) for "stats"/);

  const badGateFlag = runCli(['gate', path.join(skillsDir, 'lockfile-cve-check'), '--max-mcp-tools', '20']);
  assert.equal(badGateFlag.status, 1);
  assert.match(JSON.parse(badGateFlag.stderr).error, /Unsupported flag\(s\) for "gate"/);

  // 9. Stats-only cache flags must be rejected by non-stats subcommands
  const badDoctorCacheFlag = runCli(['doctor', '--cache', '--skills-dir', skillsDir, '--no-mcp']);
  assert.equal(badDoctorCacheFlag.status, 1);
  assert.match(JSON.parse(badDoctorCacheFlag.stderr).error, /Unsupported flag\(s\) for "doctor"/);

  const badBriefTopMisses = runCli(['brief', '--top-misses', '5', ...common]);
  assert.equal(badBriefTopMisses.status, 1);
  assert.match(JSON.parse(badBriefTopMisses.stderr).error, /Unsupported flag\(s\) for "brief"/);

  // 10. Cold-index CLI roundtrip, custom --cold-skills-dir discoverability, init-plugin --include-cold-index, & flag guards
  const cliColdDir = path.join(tmp, 'cli-cold-skills');
  fs.mkdirSync(path.join(cliColdDir, 'cold-pdf-tool'), { recursive: true });
  fs.writeFileSync(
    path.join(cliColdDir, 'cold-pdf-tool', 'SKILL.md'),
    '---\nname: cold-pdf-tool\nx-domain: docs_io\ndescription: "Convert complex PDF reports to Markdown. Use when converting PDF invoices to Markdown. Not for git."\n---\n# Cold PDF\n'
  );
  const coldCatalog = path.join(tmp, 'cold-cli-catalog.json');
  const coldIdxMdOut = path.join(tmp, 'cold-index.md');
  const coldIdxCli = runCli([
    'brief', '--cold-index',
    '--skills-dir', skillsDir,
    '--cold-skills-dir', cliColdDir,
    '--no-mcp',
    '--catalog', coldCatalog,
    '--out', coldIdxMdOut,
  ]);
  assert.equal(coldIdxCli.status, 0, coldIdxCli.stderr);
  assert.match(coldIdxCli.stdout, /<!-- SKILL_PLUMB_COLD_INDEX_START -->/);
  assert.match(coldIdxCli.stdout, /cold-pdf-tool/);
  assert.equal(fs.readFileSync(coldIdxMdOut, 'utf8'), coldIdxCli.stdout);

  // Roundtrip: custom --cold-skills-dir included in generated command actually routes to cold skill and returns readable SKILL.md
  const coldIdxJson = runCli([
    'brief', '--cold-index', '--json',
    '--skills-dir', skillsDir,
    '--cold-skills-dir', cliColdDir,
    '--no-mcp',
    '--catalog', coldCatalog,
  ]);
  assert.equal(coldIdxJson.status, 0, coldIdxJson.stderr);
  const coldIdxObj = JSON.parse(coldIdxJson.stdout);
  assert.equal(coldIdxObj.cold_skills_count, 1);
  assert.match(coldIdxObj.inspect_command, /--cold-skills-dir/);
  const coldInspectCli = runCli([
    'inspect', 'convert PDF invoices to Markdown',
    '--skills-dir', skillsDir,
    '--cold-skills-dir', cliColdDir,
    '--no-mcp',
    '--catalog', coldCatalog,
  ]);
  assert.equal(coldInspectCli.status, 0, coldInspectCli.stderr);
  const coldInspectObj = JSON.parse(coldInspectCli.stdout);
  assert.equal(coldInspectObj.predicted, 'docs_io/cold-pdf-tool');
  assert.equal(coldInspectObj.predicted_tier, 'cold');
  assert.equal(coldInspectObj.load_hint, 'cold_skill_read_md');
  assert.ok(fs.existsSync(coldInspectObj.predicted_skill_md));

  // init-plugin --include-cold-index embeds cold index block; default init-plugin stays unchanged
  const coldPluginDir = path.join(tmp, 'cold-plugin');
  const initColdRes = runCli([
    'init-plugin',
    '--out', coldPluginDir,
    '--include-cold-index',
    '--skills-dir', skillsDir,
    '--cold-skills-dir', cliColdDir,
  ]);
  assert.equal(initColdRes.status, 0, initColdRes.stderr);
  assert.equal(JSON.parse(initColdRes.stdout).cold_index_embedded, true);
  const coldAgentsContent = fs.readFileSync(path.join(coldPluginDir, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(coldAgentsContent, /<!-- SKILL_PLUMB_COLD_INDEX_START -->/);
  assert.match(coldAgentsContent, /cold-pdf-tool/);
  assert.equal(agentsContent.includes('SKILL_PLUMB_COLD_INDEX_START'), false, 'default init-plugin must stay unchanged');

  // init-plugin --cold-skills-dir WITHOUT --include-cold-index must NOT silently embed cold index
  const noEmbedPluginDir = path.join(tmp, 'no-embed-cold-plugin');
  const initColdNoOptIn = runCli([
    'init-plugin',
    '--out', noEmbedPluginDir,
    '--skills-dir', skillsDir,
    '--cold-skills-dir', cliColdDir,
  ]);
  assert.equal(initColdNoOptIn.status, 0, initColdNoOptIn.stderr);
  assert.equal(JSON.parse(initColdNoOptIn.stdout).cold_index_embedded, false);
  const noEmbedAgents = fs.readFileSync(path.join(noEmbedPluginDir, 'rules', 'AGENTS.md'), 'utf8');
  assert.equal(noEmbedAgents.includes('SKILL_PLUMB_COLD_INDEX_START'), false, '--cold-skills-dir alone must not embed cold index');

  // init-plugin --cold-skills-dir <missing> must exit 1
  assert.equal(runCli(['init-plugin', '--dry-run', '--cold-skills-dir', path.join(tmp, 'no-such-cold')]).status, 1);

  // gate & scaffold forward --cold-skills-dir to catalog (valid cold dir affects neighbors/routing; missing cold dir exits 1)
  const gateWithCold = runCli([
    'gate',
    path.join(skillsDir, 'lockfile-cve-check'),
    '--skills-dir', skillsDir,
    '--cold-skills-dir', cliColdDir,
    '--no-mcp',
    '--no-sync',
    '--skip-verify',
  ]);
  assert.equal(gateWithCold.status, 0, gateWithCold.stdout + gateWithCold.stderr);

  const gateMissingCold = runCli([
    'gate',
    path.join(skillsDir, 'lockfile-cve-check'),
    '--skills-dir', skillsDir,
    '--cold-skills-dir', path.join(tmp, 'no-such-cold'),
    '--no-mcp',
    '--no-sync',
    '--skip-verify',
  ]);
  assert.equal(gateMissingCold.status, 1, 'gate must surface missing --cold-skills-dir as exit 1');

  const scafWithCold = runCli([
    'scaffold',
    '--name', 'pdf-table-extract',
    '--domain', 'docs_io',
    '--summary', 'Extract tables from PDF invoices into Markdown.',
    '--skills-dir', skillsDir,
    '--cold-skills-dir', cliColdDir,
    '--no-mcp',
    '--dry-run',
  ]);
  assert.equal(scafWithCold.status, 0, scafWithCold.stderr);
  const scafColdObj = JSON.parse(scafWithCold.stdout);
  assert.equal(scafColdObj.domain_neighbors_count, 1, 'scaffold must see cold-tier domain neighbor');
  assert.ok(scafColdObj.nearest_neighbors.some((n) => n.id === 'docs_io/cold-pdf-tool'));

  // Subcommand-only flag guards
  assert.equal(runCli(['doctor', '--cold-index', '--skills-dir', skillsDir, '--no-mcp']).status, 1);
  assert.equal(runCli(['brief', '--include-cold-index', ...common]).status, 1);

  // 11. Host-budget CLI flag guards + fake-HOME decoy isolation across doctor and stats --cache
  assert.equal(runCli(['brief', '--plugins-dir', tmp, ...common]).status, 1);
  assert.equal(runCli(['gate', path.join(skillsDir, 'lockfile-cve-check'), '--no-host-budget']).status, 1);
  assert.equal(runCli(['stats', '--plugins-dir', tmp]).status, 1, 'stats --plugins-dir requires --cache');
  assert.equal(runCli(['stats', '--no-host-budget']).status, 1, 'stats --no-host-budget requires --cache');
  assert.equal(runCli(['stats', '--cache', '--mcp-schema-dir', tmp]).status, 1, 'stats CLI keeps rejecting --mcp-schema-dir');

  // Fake HOME with decoy skills, decoy logs, decoy mcp_config.json, decoy plugins, decoy rules, and decoy MCP schema cache
  const fakeHome = path.join(tmp, 'fake-home');
  const fakeEnv = { HOME: fakeHome, USERPROFILE: fakeHome };
  fs.mkdirSync(path.join(fakeHome, '.agents', 'skills', 'home-skill'), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, '.agents', 'skills', 'home-skill', 'SKILL.md'),
    '---\nname: home-skill\nx-domain: repo\ndescription: "Home skill. Use when testing home. Not for db."\n---\n'
  );
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'config', 'plugins', 'decoy-plug', 'skills', 'dsk'), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, '.gemini', 'config', 'plugins', 'decoy-plug', 'skills', 'dsk', 'SKILL.md'),
    '---\nname: dsk\ndescription: "Decoy plugin skill."\n---\n'
  );
  fs.writeFileSync(
    path.join(fakeHome, '.gemini', 'config', 'plugins', 'decoy-plug', 'mcp_config.json'),
    JSON.stringify({ mcpServers: { srv: {} } })
  );
  fs.writeFileSync(
    path.join(fakeHome, '.gemini', 'config', 'mcp_config.json'),
    JSON.stringify({ mcpServers: { decoy_standalone: {} } })
  );
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity', 'mcp', 'decoy-plug_srv'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.gemini', 'antigravity', 'mcp', 'decoy-plug_srv', 'decoy_tool.json'), 'z'.repeat(600));
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity', 'mcp', 'decoy_standalone'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.gemini', 'antigravity', 'mcp', 'decoy_standalone', 'st_tool.json'), 's'.repeat(600));
  const decoyLogDir = path.join(fakeHome, '.gemini', 'antigravity', 'brain', 'decoy-conv', '.system_generated', 'logs');
  fs.mkdirSync(decoyLogDir, { recursive: true });
  fs.writeFileSync(
    path.join(decoyLogDir, 'transcript.jsonl'),
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date().toISOString(), content: '<USER_REQUEST>Decoy</USER_REQUEST>' }) + '\n'
  );
  fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.codex', 'AGENTS.md'), 'Decoy codex global rule.\n'.repeat(20));

  // Isolated fixture plugin dir (separate from fakeHome)
  const isoPlugins = path.join(tmp, 'iso-plugins');
  fs.mkdirSync(path.join(isoPlugins, 'iso-plug', 'skills', 'isk'), { recursive: true });
  fs.writeFileSync(path.join(isoPlugins, 'iso-plug', 'skills', 'isk', 'SKILL.md'), '---\nname: isk\ndescription: "Isolated plugin."\n---\n');
  fs.writeFileSync(path.join(isoPlugins, 'iso-plug', 'mcp_config.json'), JSON.stringify({ mcpServers: { srv: {} } }));

  const isoLogs = path.join(tmp, 'iso-logs');
  fs.mkdirSync(isoLogs, { recursive: true });

  // Single-source isolated doctor (`--plugins-dir` ONLY, no `--skills-dir`, no `--no-mcp`) MUST NOT leak decoy skills, decoy mcp_config, decoy schema cache, or decoy rules
  const singleIsoDoc = runCli(['doctor', '--plugins-dir', isoPlugins, '--json'], tmp, fakeEnv);
  assert.equal(singleIsoDoc.status, 0, singleIsoDoc.stdout + singleIsoDoc.stderr);
  const singleIsoDocJson = JSON.parse(singleIsoDoc.stdout);
  assert.equal(singleIsoDocJson.summary.skills_scanned, 0, 'single-source --plugins-dir doctor must not probe host skills');
  assert.equal(singleIsoDocJson.summary.mcps_scanned, 0, 'single-source --plugins-dir doctor must not probe host mcp_config.json');
  assert.equal(singleIsoDocJson.mcp_schemas.length, 0, 'single-source --plugins-dir doctor must not probe host schema cache');
  assert.deepEqual(singleIsoDocJson.host_context_budget.plugins.map((p) => p.plugin), ['iso-plug']);
  assert.equal(singleIsoDocJson.host_context_budget.schema_cache_status, 'schema_unavailable');

  // `--no-host-budget` with `--skills-dir` (and WITHOUT `--no-mcp`) MUST keep isolated=true and NEVER leak host schema cache or host mcp_config
  const noHbIsoDoc = runCli(['doctor', '--skills-dir', skillsDir, '--no-host-budget', '--json'], tmp, fakeEnv);
  assert.equal(noHbIsoDoc.status, 0, noHbIsoDoc.stdout + noHbIsoDoc.stderr);
  const noHbIsoJson = JSON.parse(noHbIsoDoc.stdout);
  assert.equal(noHbIsoJson.host_context_budget, null);
  assert.equal(noHbIsoJson.mcp_schemas.length, 0, '--no-host-budget must preserve isolation and never leak live MCP schema cache');
  assert.equal(noHbIsoJson.summary.mcps_scanned, 0, '--no-host-budget must never leak live mcp_config.json');

  // Standalone `--plugins-config` without `--plugins-dir` exits 1 cleanly on both doctor and stats --cache
  const dummyPlugCfg = path.join(tmp, 'dummy-plug-cfg.json');
  fs.writeFileSync(dummyPlugCfg, JSON.stringify({ plugins: {} }));
  assert.equal(runCli(['doctor', '--plugins-config', dummyPlugCfg], tmp, fakeEnv).status, 1);
  assert.equal(runCli(['stats', '--cache', '--plugins-config', dummyPlugCfg], tmp, fakeEnv).status, 1);

  // Single-source isolated stats --cache (`--plugins-dir` ONLY) MUST NOT leak decoy skills, decoy logs, decoy mcp_config, or decoy schema cache
  const singleIsoStats = runCli(['stats', '--cache', '--days', '14', '--plugins-dir', isoPlugins, '--json'], tmp, fakeEnv);
  assert.equal(singleIsoStats.status, 0, singleIsoStats.stdout + singleIsoStats.stderr);
  const singleIsoStatsJson = JSON.parse(singleIsoStats.stdout);
  assert.equal(singleIsoStatsJson.summary.files_scanned, 0, 'single-source --plugins-dir stats must not probe live logs');
  assert.equal(singleIsoStatsJson.summary.known_skills_count, 0, 'single-source --plugins-dir stats must not probe live skills');
  assert.equal(singleIsoStatsJson.summary.known_mcps_count, 0, 'single-source --plugins-dir stats must not probe live mcp_config.json');
  assert.deepEqual(singleIsoStatsJson.cache_telemetry.host_context_budget.plugins.map((p) => p.plugin), ['iso-plug']);
  assert.equal(singleIsoStatsJson.cache_telemetry.host_context_budget.schema_cache_status, 'schema_unavailable');

  // Default non-isolated doctor under fakeHome DOES auto-discover decoy-plug, schema cache, and ~/.codex/AGENTS.md
  const homeDoc = runCli(['doctor', '--json'], tmp, fakeEnv);
  assert.equal(homeDoc.status, 0, homeDoc.stdout + homeDoc.stderr);
  const homeDocJson = JSON.parse(homeDoc.stdout);
  assert.deepEqual(homeDocJson.host_context_budget.plugins.map((p) => p.plugin), ['decoy-plug']);
  assert.equal(homeDocJson.host_context_budget.schema_cache_status, 'available');
  assert.ok(homeDocJson.host_context_budget.by_host.codex?.breakdown?.user_rules > 0);

  console.log('test_cli.mjs PASSED (11/11)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
