import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatStatsReport, runStats } from '../src/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'skill-plumb.mjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-stats-test-with spaces-'));
try {
  const skillsDir = path.join(tmp, 'skills');
  for (const sk of ['colab-operator', 'pre-publish-audit', 'claude-only', 'unused-skill']) {
    fs.mkdirSync(path.join(skillsDir, sk), { recursive: true });
    fs.writeFileSync(
      path.join(skillsDir, sk, 'SKILL.md'),
      `---\nname: ${sk}\nx-domain: repo\ndescription: "Test ${sk}. Use when testing. Not for db."\n---\n`
    );
  }

  const logsDir = path.join(tmp, 'logs');
  const agyConv1 = path.join(logsDir, 'agy-real', '.system_generated', 'logs');
  const agyConv2 = path.join(logsDir, 'agy-dev', '.system_generated', 'logs');
  const agyOld = path.join(logsDir, 'agy-old', '.system_generated', 'logs');
  const codexDir = path.join(logsDir, 'codex');
  fs.mkdirSync(agyConv1, { recursive: true });
  fs.mkdirSync(agyConv2, { recursive: true });
  fs.mkdirSync(agyOld, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 40 * 86400 * 1000).toISOString();

  // 1. Antigravity real session: reads SKILL.md + ref, copies probe (must NOT count as probe_runs),
  //    runs probe whose shell exited 1 (PS 5.1 collapse) with interleaved SYSTEM_MESSAGE before GENERIC
  const agyRealLines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Run colab GPU training</USER_REQUEST>' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'node D:/dev/skill-plumb/bin/skill-plumb.mjs inspect "colab gpu"' } },
        { name: 'read_file', args: { Path: '/home/dev/.agents/skills/colab-operator/SKILL.md' } },
        { name: 'read_file', args: { Path: '/home/dev/.agents/skills/colab-operator/references/guide.md' } },
        { name: 'run_command', args: { CommandLine: 'Copy-Item /home/dev/.agents/skills/colab-operator/scripts/probe_colab.mjs /tmp/probe_colab.mjs' } },
        { name: 'run_command', args: { CommandLine: 'node /home/dev/.agents/skills/colab-operator/scripts/probe_colab.mjs' } },
      ],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'Command exited with code 0.\n{"predicted":"deploy/colab-operator"}' }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'Showing lines 1-30' }),
    JSON.stringify({ step_index: 4, type: 'GENERIC', content: 'Showing lines 1-20' }),
    JSON.stringify({ step_index: 5, type: 'GENERIC', content: 'Copied 1 file.' }),
    JSON.stringify({ step_index: 6, type: 'SYSTEM_MESSAGE', content: '[notify] background check' }),
    JSON.stringify({ step_index: 7, type: 'GENERIC', content: 'Command exited with code 1.\n{\n  "exit_code": 2,\n  "exit_meaning": "needs_login"\n}' }),
  ];
  fs.writeFileSync(path.join(agyConv1, 'transcript.jsonl'), agyRealLines.join('\n') + '\n', 'utf8');

  // 2. Antigravity dev/refactor session (edits SKILL.md) -> excluded by default, included with --include-dev
  const agyDevLines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Refactor skill</USER_REQUEST>' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'read_file', args: { Path: '/home/dev/.agents/skills/pre-publish-audit/SKILL.md' } },
        { name: 'edit_file', args: { Path: '/home/dev/.agents/skills/pre-publish-audit/SKILL.md' } },
      ],
    }),
  ];
  fs.writeFileSync(path.join(agyConv2, 'transcript.jsonl'), agyDevLines.join('\n') + '\n', 'utf8');

  // 3. Old sessions outside 14-day window (ignored even with recent mtime and corrupt trailing lines)
  fs.writeFileSync(
    path.join(agyOld, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: oldIso, content: '<USER_REQUEST>Old</USER_REQUEST>' }),
      '{old-corrupt-line-must-not-leak-into-14d-window',
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(codexDir, 'rollout-old.jsonl'),
    [
      JSON.stringify({ timestamp: oldIso, type: 'response_item', payload: { type: 'message', role: 'user', content: 'old' } }),
      '{old-codex-corrupt-line-must-not-leak',
    ].join('\n') + '\n',
    'utf8'
  );

  // 4. Codex rollout session: ignores <skills> listing, counts .claude/skills read, counts `cat` shell read as distrust tax (not probe_runs)
  const codexLines = [
    JSON.stringify({ timestamp: nowIso, type: 'response_item', payload: { type: 'message', role: 'user', content: '<skills>unused-skill/SKILL.md</skills>' } }),
    JSON.stringify({
      timestamp: nowIso,
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'call_1',
        name: 'read_file',
        arguments: JSON.stringify({ path: 'C:\\Users\\alice\\.agents\\skills\\pre-publish-audit\\SKILL.md' }),
      },
    }),
    JSON.stringify({
      timestamp: nowIso,
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'call_2',
        name: 'read_file',
        arguments: JSON.stringify({ path: 'C:\\Users\\alice\\.claude\\skills\\claude-only\\SKILL.md' }),
      },
    }),
    JSON.stringify({
      timestamp: nowIso,
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'call_3',
        name: 'shell_command',
        arguments: JSON.stringify({ cmd: 'cat /home/dev/.claude/skills/pre-publish-audit/scripts/audit_all.mjs' }),
      },
    }),
  ];
  fs.writeFileSync(path.join(codexDir, 'rollout-test.jsonl'), codexLines.join('\n') + '\n', 'utf8');

  // Test 1: runStats aggregates both adapters, recovers exit_code: 2, excludes dev session, ignores <skills> block
  const res = runStats({ days: 14, logsDirs: [logsDir], skillsDirs: [skillsDir] });
  assert.equal(res.exitCode, 0);
  assert.equal(Object.keys(res.result)[0], 'exit_code');
  assert.equal(res.result.summary.real_sessions, 2);
  assert.equal(res.result.summary.dev_sessions_excluded, 1);
  assert.equal(res.result.summary.inspect_calls, 1);
  assert.equal(res.result.summary.unparsed_lines, 0);

  const colab = res.result.per_skill.find((x) => x.skill === 'colab-operator');
  assert.ok(colab);
  assert.equal(colab.sessions_read, 1);
  assert.equal(colab.ref_read_sessions, 1);
  assert.equal(colab.probe_runs, 1);
  assert.equal(colab.probe_exit_2, 1, 'must recover JSON exit_code 2 despite shell exit 1');
  assert.equal(colab.probe_exit_1, 0);

  const ppa = res.result.per_skill.find((x) => x.skill === 'pre-publish-audit');
  assert.ok(ppa);
  assert.equal(ppa.sessions_read, 1);
  assert.equal(ppa.probe_runs, 0, 'shell `cat` of script source must NOT count as probe_runs');
  assert.equal(ppa.script_source_read_sessions, 1, 'shell `cat` of scripts/audit_all.mjs tracked as distrust-tax signal');

  const claudeOnly = res.result.per_skill.find((x) => x.skill === 'claude-only');
  assert.ok(claudeOnly, '.claude/skills usage must be tracked');
  assert.equal(claudeOnly.sessions_read, 1);

  assert.deepEqual(res.result.unused_skills, ['unused-skill'], '<skills> system prompt listing must not count as usage');

  const mdReport = formatStatsReport(res.result);
  assert.match(mdReport, /SkillPlumb Stats/);
  assert.match(mdReport, /colab-operator/);
  assert.match(mdReport, /unused-skill/);

  // Test 2: --include-dev includes dev session; --adapter antigravity isolates adapter
  const devInc = runStats({ days: 14, adapter: 'antigravity', includeDev: true, logsDirs: [logsDir], skillsDirs: [skillsDir] });
  assert.equal(devInc.result.summary.real_sessions, 2);
  assert.equal(devInc.result.summary.dev_sessions_excluded, 0);
  assert.deepEqual(devInc.result.adapters_used, ['antigravity']);

  // Test 3: CLI stats --json --out & error paths (missing --logs-dir, invalid --days, invalid --adapter)
  const outFile = path.join(tmp, 'stats-out.json');
  const cliJson = execFileSync('node', [BIN, 'stats', '--days', '14', '--logs-dir', logsDir, '--skills-dir', skillsDir, '--json', '--out', outFile], { encoding: 'utf8' });
  assert.equal(JSON.parse(cliJson).summary.real_sessions, 2);
  assert.equal(JSON.parse(fs.readFileSync(outFile, 'utf8')).summary.real_sessions, 2);

  for (const badArgs of [
    ['stats', '--logs-dir', path.join(tmp, 'missing-logs')],
    ['stats', '--days', '0'],
    ['stats', '--adapter', 'bogus'],
    ['stats', 'unexpected-pos'],
  ]) {
    let code = 0;
    try {
      execFileSync('node', [BIN, ...badArgs], { encoding: 'utf8', stdio: 'pipe' });
    } catch (e) {
      code = e.status ?? 1;
    }
    assert.equal(code, 1, `Expected exit 1 for ${badArgs.join(' ')}`);
  }

  // Test 4: Partial JSONL corruption (unparsed_lines > 0) upgrades to exit 2 (incomplete_coverage)
  const corruptDir = path.join(tmp, 'corrupt-logs');
  const corruptConv = path.join(corruptDir, 'agy-corrupt', '.system_generated', 'logs');
  fs.mkdirSync(corruptConv, { recursive: true });
  fs.writeFileSync(
    path.join(corruptConv, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Run colab</USER_REQUEST>' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'read_file', args: { Path: '/home/dev/.agents/skills/colab-operator/SKILL.md' } }],
      }),
      '{broken-json-line-to-test-incomplete-coverage',
    ].join('\n') + '\n',
    'utf8'
  );

  const partial = runStats({ days: 14, logsDirs: [corruptDir], skillsDirs: [skillsDir] });
  assert.equal(partial.exitCode, 2);
  assert.equal(partial.result.exit_code, 2);
  assert.equal(partial.result.exit_meaning, 'incomplete_coverage');
  assert.equal(partial.result.summary.unparsed_lines, 1);
  assert.equal(partial.result.summary.real_sessions, 1);
  assert.match(formatStatsReport(partial.result), /Unparsed JSONL lines \(1\)/);

  const corruptOutFile = path.join(tmp, 'corrupt-stats-out.json');
  let corruptCliExit = 0;
  let corruptStdout = '';
  try {
    corruptStdout = execFileSync('node', [BIN, 'stats', '--days', '14', '--logs-dir', corruptDir, '--skills-dir', skillsDir, '--json', '--out', corruptOutFile], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (e) {
    corruptCliExit = e.status ?? 1;
    corruptStdout = e.stdout || '';
  }
  assert.equal(corruptCliExit, 2, 'CLI stats must exit 2 when unparsed_lines > 0');
  assert.equal(JSON.parse(corruptStdout).exit_code, 2);
  assert.equal(JSON.parse(fs.readFileSync(corruptOutFile, 'utf8')).exit_code, 2);

  console.log('test_stats.mjs PASSED (5/5)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
