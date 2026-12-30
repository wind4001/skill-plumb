import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatStatsReport, runDoctor, runStats } from '../src/index.mjs';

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

  // Test 5: MCP telemetry (ok/error/unknown tri-state + schema reads + unobserved configured MCPs + --no-mcp)
  //         & precision fixes (chained multi-probe exitCode=null, long-lived session spanning cutoffMs, duplicate call_id)
  const mcpLogsDir = path.join(tmp, 'mcp-logs');
  const agyMcpConv = path.join(mcpLogsDir, 'agy-mcp-span', '.system_generated', 'logs');
  const codexMcpDir = path.join(mcpLogsDir, 'codex-mcp');
  fs.mkdirSync(agyMcpConv, { recursive: true });
  fs.mkdirSync(codexMcpDir, { recursive: true });

  const agyMcpLines = [
    // Old turn (40d ago) in a long-lived session: stale skill read + stale dev edit/gate MUST NOT leak or exclude in-window session
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: oldIso, content: '<USER_REQUEST>Old turn</USER_REQUEST>' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: oldIso,
      tool_calls: [
        { name: 'read_file', args: { Path: '/home/dev/.agents/skills/unused-skill/SKILL.md' } },
        { name: 'edit_file', args: { Path: '/home/dev/.agents/skills/unused-skill/SKILL.md' } },
        { name: 'run_command', args: { CommandLine: 'node D:/dev/skill-plumb/bin/skill-plumb.mjs gate /home/dev/.agents/skills/unused-skill' } },
      ],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'Old SKILL.md content' }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'Edited' }),
    JSON.stringify({ step_index: 4, type: 'GENERIC', content: '{"gate_passed":true}' }),
    // Recent turn (now): MCP ok + MCP error + MCP missing output (unknown) + schema read + chained 2-probe command
    JSON.stringify({ step_index: 5, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Check codegraph callers</USER_REQUEST>' }),
    JSON.stringify({
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      tool_calls: [
        { name: 'read_file', args: { Path: 'C:/Users/alice/.gemini/antigravity/mcp/codegraph/codegraph_callers.json' } },
        { name: 'call_mcp_tool', args: { ServerName: 'codegraph', ToolName: 'codegraph_status', Arguments: '{}' } },
        { name: 'call_mcp_tool', args: { ServerName: 'codegraph', ToolName: 'codegraph_search', Arguments: '{"query":"foo"}' } },
        { name: 'run_command', args: { CommandLine: 'node /home/dev/.agents/skills/colab-operator/scripts/probe_colab.mjs; node /home/dev/.agents/skills/pre-publish-audit/scripts/audit_all.mjs' } },
        { name: 'call_mcp_tool', args: { ServerName: 'codegraph', ToolName: 'codegraph_impact', Arguments: '{"symbol":"foo"}' } },
      ],
    }),
    JSON.stringify({ step_index: 7, type: 'GENERIC', content: '{"name":"codegraph_callers"}' }),
    JSON.stringify({ step_index: 8, type: 'GENERIC', content: 'Encountered error in step execution: Error: Tool execution failed: No CodeGraph project loaded' }),
    JSON.stringify({ step_index: 9, type: 'GENERIC', content: '{"nodes":[{"name":"foo","errorHandler":true}]}' }),
    JSON.stringify({ step_index: 10, type: 'GENERIC', content: 'Command exited with code 1.\n{"exit_code": 0}' }),
    // Intentionally omit 5th GENERIC output to test missing-output -> status: 'unknown'
  ];
  fs.writeFileSync(path.join(agyMcpConv, 'transcript.jsonl'), agyMcpLines.join('\n') + '\n', 'utf8');

  const codexMcpLines = [
    // Stale 40d-old dev gate command must NOT mark in-window Codex session as dev
    JSON.stringify({ timestamp: oldIso, type: 'response_item', payload: { type: 'function_call', call_id: 'old_dev', name: 'shell_command', arguments: JSON.stringify({ cmd: 'skill-plumb gate /tmp/x' }) } }),
    // Duplicate call_id paired FIFO + missing output -> unknown
    JSON.stringify({ timestamp: nowIso, type: 'response_item', payload: { type: 'function_call', call_id: 'dup_1', name: 'mcp__codegraph__codegraph_callers', arguments: '{}' } }),
    JSON.stringify({ timestamp: nowIso, type: 'response_item', payload: { type: 'function_call_output', call_id: 'dup_1', output: 'Callers found: 3' } }),
    JSON.stringify({ timestamp: nowIso, type: 'response_item', payload: { type: 'function_call', call_id: 'dup_1', name: 'mcp__playwright__browser_navigate', arguments: '{}' } }),
    JSON.stringify({ timestamp: nowIso, type: 'response_item', payload: { type: 'function_call_output', call_id: 'dup_1', output: '### Error\nFailed to launch chromium' } }),
    JSON.stringify({ timestamp: nowIso, type: 'response_item', payload: { type: 'function_call', call_id: 'missing_out', name: 'mcp__playwright__browser_snapshot', arguments: '{}' } }),
  ];
  fs.writeFileSync(path.join(codexMcpDir, 'rollout-mcp.jsonl'), codexMcpLines.join('\n') + '\n', 'utf8');

  const statsMcpCfg = path.join(tmp, 'stats-mcp.json');
  fs.writeFileSync(statsMcpCfg, JSON.stringify({
    mcpServers: {
      codegraph: {},
      playwright: {},
      context7: {},
      disabled_srv: { disabled: true },
    },
  }, null, 2));

  const mcpRes = runStats({ days: 14, logsDirs: [mcpLogsDir], skillsDirs: [skillsDir], mcpCfgPath: statsMcpCfg });
  assert.equal(mcpRes.exitCode, 0);
  assert.equal(mcpRes.result.summary.real_sessions, 2);
  assert.ok(!mcpRes.result.per_skill.some((x) => x.skill === 'unused-skill'), '40d-old turn in spanning session must not leak into 14d window');

  // Chained 2-probe run_command must NOT misattribute exit_code 0 to either probe
  const chainedColab = mcpRes.result.per_skill.find((x) => x.skill === 'colab-operator');
  const chainedPpa = mcpRes.result.per_skill.find((x) => x.skill === 'pre-publish-audit');
  assert.equal(chainedColab.probe_exit_0, 0);
  assert.equal(chainedColab.probe_exit_other, 1);
  assert.equal(chainedPpa.probe_exit_0, 0);
  assert.equal(chainedPpa.probe_exit_other, 1);

  const cg = mcpRes.result.per_mcp.find((x) => x.server === 'codegraph');
  assert.ok(cg);
  assert.equal(cg.sessions_called, 2);
  assert.equal(cg.calls, 4);
  assert.equal(cg.ok, 2, 'normal JSON containing "errorHandler" must count as ok');
  assert.equal(cg.errors, 1);
  assert.equal(cg.unknown, 1, 'missing GENERIC output must count as unknown, not ok');
  assert.equal(cg.schema_reads, 1);
  assert.equal(cg.schema_read_sessions, 1);

  const pw = mcpRes.result.per_mcp.find((x) => x.server === 'playwright');
  assert.ok(pw);
  assert.equal(pw.calls, 2);
  assert.equal(pw.errors, 1);
  assert.equal(pw.unknown, 1);

  assert.deepEqual(mcpRes.result.unused_mcps, ['context7'], 'disabled_srv ignored, context7 reported unobserved');
  const mcpMd = formatStatsReport(mcpRes.result);
  assert.match(mcpMd, /MCP Usage/);
  assert.match(mcpMd, /\| codegraph \| 2 \| 4 \(2\/1\/1\)/);
  assert.match(mcpMd, /Configured MCPs unobserved in scanned window \(1\): context7/);

  // --no-mcp suppresses mcp_config lookup and unused_mcps
  const noMcpStats = runStats({ days: 14, logsDirs: [mcpLogsDir], skillsDirs: [skillsDir], noMcp: true });
  assert.equal(noMcpStats.exitCode, 0);
  assert.equal(noMcpStats.result.mcp_config, null);
  assert.deepEqual(noMcpStats.result.unused_mcps, []);

  // Backward compatibility: omitting --cache must NOT add cache_telemetry key
  assert.equal('cache_telemetry' in res.result, false, 'default stats JSON must not include cache_telemetry');
  assert.equal(/Cache Telemetry/.test(mdReport), false, 'default stats text report must remain unchanged');

  // Test 6: --cache telemetry (AGY vs Codex token formulas, subagent split, Codex dedup + compaction + model tracking,
  //         6 idle decay buckets, prev_retention === 0.5 boundary, 4 miss causes, top_large_payloads, spanning window,
  //         cold_start_skills_footprint + demote_candidates + tier_coverage_note)
  const cacheSkillsDir = path.join(tmp, 'cache-skills');
  const cacheSkillSpecs = [
    { name: 'used-skill', desc: 'Short used skill. Use when working. Not for idle.' },
    { name: 'fat-cn-unused', desc: '这是一个中文描述非常长的未使用技能，用来测试中英混合估算 token 和热转冷候选举报以及冷启动底盘体积计算是否准确无误。Use when testing CJK footprint. Not for active coding.' },
    { name: 'slim-unused', desc: 'Tiny unused skill.' },
  ];
  for (const sp of cacheSkillSpecs) {
    fs.mkdirSync(path.join(cacheSkillsDir, sp.name), { recursive: true });
    fs.writeFileSync(
      path.join(cacheSkillsDir, sp.name, 'SKILL.md'),
      `---\nname: ${sp.name}\nx-domain: repo\ndescription: "${sp.desc}"\n---\n# ${sp.name}\n`,
      'utf8'
    );
  }

  const cacheLogsDir = path.join(tmp, 'cache-logs');
  const agyMainDir = path.join(cacheLogsDir, '11111111-2222-3333-4444-555555555555', '.system_generated', 'logs');
  const agyDevCacheDir = path.join(cacheLogsDir, '22222222-3333-4444-5555-666666666666', '.system_generated', 'logs');
  const agySubDir = path.join(cacheLogsDir, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', '.system_generated', 'logs');
  const agySpanDir = path.join(cacheLogsDir, '99999999-8888-7777-6666-555555555555', '.system_generated', 'logs');
  const codexCacheDir = path.join(cacheLogsDir, 'codex-cache');
  fs.mkdirSync(agyMainDir, { recursive: true });
  fs.mkdirSync(agyDevCacheDir, { recursive: true });
  fs.mkdirSync(agySubDir, { recursive: true });
  fs.mkdirSync(agySpanDir, { recursive: true });
  fs.mkdirSync(codexCacheDir, { recursive: true });

  const baseMs = Date.now() - 4 * 3600 * 1000;
  const isoAt = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();

  // AGY main session (no skill read until turn 1; includes all 6 idle buckets + 4 miss causes + exact 0.5 boundary + CHECKPOINT)
  // Notice: AGY input_tokens = uncached, cache_read_tokens = cached, total = input + cache_read
  const agyMainLines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: isoAt(0), content: '<USER_REQUEST>Main cache test</USER_REQUEST>' }),
    // Turn 0 (first turn): total = 25000 (uncached=25000, cached=0); reads used-skill
    JSON.stringify({
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: isoAt(0), model: 'gemini-4',
      input_tokens: 25000, cache_read_tokens: 0, output_tokens: 500,
      tool_calls: [{ name: 'read_file', args: { Path: '/home/dev/.agents/skills/used-skill/SKILL.md' } }],
    }),
    // Turn 1 (+60s -> 0-3m hit): prev=25000, cached=24000 (96% >= 50%), uncached=3000 -> total=27000
    JSON.stringify({
      step_index: 2, type: 'PLANNER_RESPONSE', created_at: isoAt(60), model: 'gemini-4',
      input_tokens: 3000, cache_read_tokens: 24000, output_tokens: 300,
    }),
    // Turn 2 (+200s from 60 => 260 -> 3-5m hit): prev=27000, cached=26000, uncached=93000 -> total=119000 (large payload, retained=96.3%)
    JSON.stringify({
      step_index: 3, type: 'PLANNER_RESPONSE', created_at: isoAt(260), model: 'gemini-4',
      input_tokens: 93000, cache_read_tokens: 26000, output_tokens: 200,
    }),
    // Turn 3 (+400s from 260 => 660 -> 5-10m miss): prev=119000, cached=0, uncached=120000 -> idle_timeout (gap=400s >= 300s)
    JSON.stringify({
      step_index: 4, type: 'PLANNER_RESPONSE', created_at: isoAt(660), model: 'gemini-4',
      input_tokens: 120000, cache_read_tokens: 0, output_tokens: 200,
    }),
    // Turn 4 (+700s from 660 => 1360 -> 10-20m EXACT 0.5 boundary with small delta=10k < 60k):
    // prev=120000, cached=60000 (0.5000 >= 0.5!), uncached=70000 -> total=130000 (delta=10000 < 60000)
    // Must count as HIT in idle_decay_buckets AND be classified as partial_suffix_eviction in top_heavy_misses
    JSON.stringify({
      step_index: 5, type: 'PLANNER_RESPONSE', created_at: isoAt(1360), model: 'gemini-4',
      input_tokens: 70000, cache_read_tokens: 60000, output_tokens: 200,
    }),
    // Turn 5 (+1500s from 1360 => 2860 -> 20-60m hit, EXACT 0.5 boundary with TRUE large payload delta=75k >= 60k):
    // prev=130000, cached=65000 (0.5000 >= 0.5), uncached=140000 -> total=205000 (delta=75000 >= 60000) -> top_large_payloads
    JSON.stringify({
      step_index: 6, type: 'PLANNER_RESPONSE', created_at: isoAt(2860), model: 'gemini-4',
      input_tokens: 140000, cache_read_tokens: 65000, output_tokens: 200,
    }),
    // Turn 6 (+4000s from 2860 => 6860 -> >60m miss): prev=205000, cached=10000 (4.9% < 50%), uncached=125000 -> idle_timeout
    JSON.stringify({
      step_index: 7, type: 'PLANNER_RESPONSE', created_at: isoAt(6860), model: 'gemini-4',
      input_tokens: 125000, cache_read_tokens: 10000, output_tokens: 200,
    }),
    // Turn 7 (+20s from 6860 => 6880 -> 0-3m miss, short_gap_eviction): prev=135000, cached=0, uncached=136000
    JSON.stringify({
      step_index: 8, type: 'PLANNER_RESPONSE', created_at: isoAt(6880), model: 'gemini-4',
      input_tokens: 136000, cache_read_tokens: 0, output_tokens: 200,
    }),
    // CHECKPOINT must NOT be added to turns, must increment checkpoint_count, and mark next valid PLANNER_RESPONSE afterCheckpoint=true
    JSON.stringify({
      step_index: 9, type: 'CHECKPOINT', created_at: isoAt(6900), input_tokens: 500000, cache_read_tokens: 0, output_tokens: 3000,
    }),
    // Empty PLANNER_RESPONSE without token fields must NOT consume pendingCheckpoint
    JSON.stringify({
      step_index: 10, type: 'PLANNER_RESPONSE', created_at: isoAt(6905), model: 'gemini-4',
    }),
    // Turn 8 (+30s from 6880 => 6910): prev=136000, cached=0, uncached=75000 -> checkpoint_compaction
    JSON.stringify({
      step_index: 11, type: 'PLANNER_RESPONSE', created_at: isoAt(6910), model: 'gemini-4',
      input_tokens: 75000, cache_read_tokens: 0, output_tokens: 200,
    }),
    // Turn 9 (+10s from 6910 => 6920, model switch): prev=75000 (gemini-4) -> gemini-4-pro, cached=0, uncached=80000 -> model_switch (excluded from idle_decay_buckets)
    JSON.stringify({
      step_index: 12, type: 'PLANNER_RESPONSE', created_at: isoAt(6920), model: 'gemini-4-pro',
      input_tokens: 80000, cache_read_tokens: 0, output_tokens: 200,
    }),
  ];
  fs.writeFileSync(path.join(agyMainDir, 'transcript.jsonl'), agyMainLines.join('\n') + '\n', 'utf8');

  // AGY dev session (edits SKILL.md -> excluded from summary.real_sessions when includeDev=false,
  // MUST still be included in cache_telemetry to lock accumulation order before dev/activity filters)
  const agyDevCacheLines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: isoAt(50), content: '<USER_REQUEST>Edit skill</USER_REQUEST>' }),
    JSON.stringify({
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: isoAt(50), model: 'gemini-4',
      input_tokens: 15000, cache_read_tokens: 0, output_tokens: 100,
      tool_calls: [
        { name: 'read_file', args: { Path: '/home/dev/.agents/skills/slim-unused/SKILL.md' } },
        { name: 'edit_file', args: { Path: '/home/dev/.agents/skills/slim-unused/SKILL.md' } },
      ],
    }),
  ];
  fs.writeFileSync(path.join(agyDevCacheDir, 'transcript.jsonl'), agyDevCacheLines.join('\n') + '\n', 'utf8');

  // AGY subagent session (NO USER_INPUT, NO skill/MCP activity -> excluded from summary.real_sessions, included in cache_telemetry subagent stats)
  const agySubLines = [
    JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', created_at: isoAt(100), content: 'Subagent start' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: isoAt(100), model: 'gemini-4-flash', input_tokens: 3600, cache_read_tokens: 0, output_tokens: 100 }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: isoAt(110), model: 'gemini-4-flash', input_tokens: 1400, cache_read_tokens: 3000, output_tokens: 80 }),
  ];
  fs.writeFileSync(path.join(agySubDir, 'transcript.jsonl'), agySubLines.join('\n') + '\n', 'utf8');

  // AGY spanning-window session: turn 0 is 40 days ago (outside 14d), turn 1 is today (inside 14d)
  // Must NOT treat turn 1 as first-turn cold start, and must use turn 0 as prev_prompt_tokens (50000) -> idle_timeout
  const agySpanLines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: oldIso, content: '<USER_REQUEST>Old start</USER_REQUEST>' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: oldIso, model: 'gemini-4', input_tokens: 50000, cache_read_tokens: 0, output_tokens: 100 }),
    JSON.stringify({ step_index: 2, type: 'USER_INPUT', created_at: isoAt(200), content: '<USER_REQUEST>Resume</USER_REQUEST>' }),
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', created_at: isoAt(200), model: 'gemini-4', input_tokens: 65000, cache_read_tokens: 0, output_tokens: 100 }),
  ];
  fs.writeFileSync(path.join(agySpanDir, 'transcript.jsonl'), agySpanLines.join('\n') + '\n', 'utf8');

  // Codex session: input_tokens INCLUDES cached_input_tokens; tests consecutive total_token_usage dedup,
  // missing total_token_usage non-dedup, compaction boundary reset + after_checkpoint, and model tracking via turn_context + token_usage_record
  const codexCacheLines = [
    JSON.stringify({ timestamp: isoAt(0), type: 'turn_context', payload: { model: 'gpt-6.2-astra' } }),
    // Turn 0: total=20000, cached=12000 -> uncached=8000
    JSON.stringify({
      timestamp: isoAt(10), type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 20000, cached_input_tokens: 12000, output_tokens: 100 },
          total_token_usage: { input_tokens: 20000, cached_input_tokens: 12000, output_tokens: 100, total_tokens: 20100 },
        },
      },
    }),
    // Duplicate consecutive token_count with identical total_token_usage -> MUST be deduplicated
    JSON.stringify({
      timestamp: isoAt(11), type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 20000, cached_input_tokens: 12000, output_tokens: 100 },
          total_token_usage: { input_tokens: 20000, cached_input_tokens: 12000, output_tokens: 100, total_tokens: 20100 },
        },
      },
    }),
    // Null info token_count -> ignored cleanly
    JSON.stringify({ timestamp: isoAt(12), type: 'event_msg', payload: { type: 'token_count', info: null } }),
    // Turn 1 (missing total_token_usage -> MUST NOT be deduplicated): total=30000, cached=20000 -> uncached=10000
    JSON.stringify({
      timestamp: isoAt(40), type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 30000, cached_input_tokens: 20000, output_tokens: 120 },
        },
      },
    }),
    // Compaction event resets dedup & sets pendingCheckpoint
    JSON.stringify({ timestamp: isoAt(50), type: 'response_item', payload: { type: 'compaction', id: 'cmp_1' } }),
    // Null info after compaction must NOT consume pendingCheckpoint
    JSON.stringify({ timestamp: isoAt(51), type: 'event_msg', payload: { type: 'token_count', info: null } }),
    // Turn 2 after compaction: total=70000, cached=5000 (prev=30000 -> retention=16.7% < 50%, uncached=65000 >= 60000 -> checkpoint_compaction)
    JSON.stringify({
      timestamp: isoAt(55), type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 70000, cached_input_tokens: 5000, output_tokens: 150 },
          total_token_usage: { input_tokens: 120000, cached_input_tokens: 37000, output_tokens: 370, total_tokens: 120370 },
        },
      },
    }),
    // Model switch via token_usage_record + identical total_token_usage snapshot must NOT be dropped because model changed
    JSON.stringify({ timestamp: isoAt(65), type: 'token_usage_record', payload: { model: 'gpt-6.2-mini' } }),
    // Turn 3 after model switch: total=72000, cached=0 -> uncached=72000 -> model_switch
    JSON.stringify({
      timestamp: isoAt(70), type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 72000, cached_input_tokens: 0, output_tokens: 90 },
          total_token_usage: { input_tokens: 120000, cached_input_tokens: 37000, output_tokens: 370, total_tokens: 120370 },
        },
      },
    }),
  ];
  fs.writeFileSync(
    path.join(codexCacheDir, 'rollout-2026-12-10T01-00-00-deadbeef-1111-2222-3333-444444444444.jsonl'),
    codexCacheLines.join('\n') + '\n',
    'utf8'
  );

  const cacheRes = runStats({
    days: 14,
    cache: true,
    heavyMissTokens: 60000,
    topMisses: 10,
    logsDirs: [cacheLogsDir],
    skillsDirs: [cacheSkillsDir],
    noMcp: true,
  });
  assert.equal(cacheRes.exitCode, 0);
  // Existing summary.real_sessions & dev_sessions_excluded must remain unaffected by --cache
  assert.equal(cacheRes.result.summary.real_sessions, 1);
  assert.equal(cacheRes.result.summary.dev_sessions_excluded, 1, 'dev session must remain excluded from real_sessions when includeDev=false');

  const ct = cacheRes.result.cache_telemetry;
  assert.ok(ct);
  assert.equal(ct.includes_dev_sessions, true);

  // AGY adapter totals:
  // Main session: 10 turns (CHECKPOINT excluded from turns), checkpoint_count=1
  //   total_prompt = 25k + 27k + 119k + 120k + 130k + 205k + 135k + 136k + 75k + 80k = 1,052,000
  //   cached       = 0 + 24k + 26k + 0 + 60k + 65k + 10k + 0 + 0 + 0 = 185,000
  //   uncached     = 867,000
  // Dev session (included in cache_telemetry despite includeDev=false): 1 turn, total=15000, cached=0, uncached=15000
  // Subagent session: 2 turns, total=3600+4400=8000, cached=3000, uncached=5000
  // Spanning session: 1 in-window turn (NOT first turn!), total=65000, cached=0, uncached=65000
  const agyStats = ct.by_adapter.antigravity;
  assert.equal(agyStats.sessions, 4);
  assert.equal(agyStats.main_sessions, 3);
  assert.equal(agyStats.subagent_sessions, 1);
  assert.equal(agyStats.cold_main_sessions, 2);
  assert.equal(agyStats.resumed_main_sessions, 0);
  assert.equal(agyStats.turns, 14);
  assert.equal(agyStats.checkpoint_count, 1);
  assert.equal(agyStats.total_prompt_tokens, 1140000);
  assert.equal(agyStats.cached_tokens, 188000);
  assert.equal(agyStats.uncached_tokens, 952000);
  assert.equal(agyStats.avg_first_turn_prompt_tokens, 20000, 'avg of in-window main first turns (25000 + 15000) / 2; neither subagent nor spanning turn 1 dilutes it');
  assert.equal(agyStats.avg_cold_first_turn_main, 20000);
  assert.equal(agyStats.avg_resumed_first_turn_main, null);
  assert.equal(agyStats.subagent_avg_first_turn_prompt_tokens, 3600);

  // Codex adapter totals (4 turns after dedup; 1 compaction checkpoint; no session_meta so cached=12k > 0 falls back to resumed):
  //   total_prompt = 20000 + 30000 + 70000 + 72000 = 192,000
  //   cached       = 12000 + 20000 + 5000 + 0 = 37,000
  //   uncached     = 8000 + 10000 + 65000 + 72000 = 155,000
  const codexStats = ct.by_adapter.codex;
  assert.equal(codexStats.sessions, 1);
  assert.equal(codexStats.turns, 4);
  assert.equal(codexStats.checkpoint_count, 1);
  assert.equal(codexStats.total_prompt_tokens, 192000);
  assert.equal(codexStats.cached_tokens, 37000);
  assert.equal(codexStats.uncached_tokens, 155000);
  assert.equal(codexStats.avg_first_turn_prompt_tokens, 20000);
  assert.equal(codexStats.resumed_main_sessions, 1, 'without session_meta, first_turn cached > 0 falls back to resumed');
  assert.equal(codexStats.cold_main_sessions, 0);

  // Idle decay buckets check (all 6 buckets exercised + exact 0.5 boundary in 10-20m & 20-60m counted as HIT)
  const bucketMap = new Map(ct.idle_decay_buckets.map((b) => [b.bucket, b]));
  assert.equal(ct.idle_decay_buckets.length, 6);
  // 0-3m: AGY turn1 (hit) + AGY turn7 (miss) + AGY turn8 (miss) + Codex turn1 (hit) + Codex turn2 (miss) -> 2 hits, 3 misses
  assert.equal(bucketMap.get('0-3m').hits, 2);
  assert.equal(bucketMap.get('0-3m').misses, 3);
  // 3-5m: AGY turn2 (hit, gap=200s=3.3m)
  assert.equal(bucketMap.get('3-5m').hits, 1);
  assert.equal(bucketMap.get('3-5m').misses, 0);
  assert.equal(bucketMap.get('3-5m').max_hit_gap_min, 3.3);
  // 5-10m: AGY turn3 (miss, gap=400s)
  assert.equal(bucketMap.get('5-10m').hits, 0);
  assert.equal(bucketMap.get('5-10m').misses, 1);
  // 10-20m: AGY turn4 (EXACT 0.5 prev_retention -> HIT in idle decay, partial_suffix_eviction in heavy misses)
  assert.equal(bucketMap.get('10-20m').hits, 1);
  assert.equal(bucketMap.get('10-20m').misses, 0);
  // 20-60m: AGY turn5 (EXACT 0.5 prev_retention + delta=75k >= 60k -> HIT in idle decay & TRUE large payload)
  assert.equal(bucketMap.get('20-60m').hits, 1);
  assert.equal(bucketMap.get('20-60m').misses, 0);
  // >60m: AGY turn6 (miss) + AGY spanning turn1 (miss) -> 0 hits, 2 misses
  assert.equal(bucketMap.get('>60m').hits, 0);
  assert.equal(bucketMap.get('>60m').misses, 2);

  // Top heavy misses: 9 total (previous 8 + AGY turn4 70k partial_suffix_eviction with delta=10k < 60k)
  assert.equal(ct.heavy_misses_total, 9);
  assert.equal(ct.top_heavy_misses.length, 9);
  assert.equal(ct.top_heavy_misses[0].uncached_tokens, 136000);
  assert.equal(ct.top_heavy_misses[0].cause, 'short_gap_eviction');
  assert.equal(ct.top_heavy_misses[0].session_id, '11111111');
  const causesObserved = new Set(ct.top_heavy_misses.map((m) => m.cause));
  assert.deepEqual(
    [...causesObserved].sort(),
    ['checkpoint_compaction', 'idle_timeout', 'model_switch', 'partial_suffix_eviction', 'short_gap_eviction']
  );
  const partialEvict = ct.top_heavy_misses.find((m) => m.cause === 'partial_suffix_eviction');
  assert.ok(partialEvict);
  assert.equal(partialEvict.uncached_tokens, 70000);
  assert.equal(partialEvict.delta_prompt_tokens, 10000);
  assert.equal(partialEvict.prev_retention, 0.5);
  const codexCompactionMiss = ct.top_heavy_misses.find((m) => m.adapter === 'codex' && m.cause === 'checkpoint_compaction');
  assert.ok(codexCompactionMiss);
  assert.equal(codexCompactionMiss.session_id, 'deadbeef');
  assert.equal(codexCompactionMiss.uncached_tokens, 65000);
  const spanningMiss = ct.top_heavy_misses.find((m) => m.session_id === '99999999');
  assert.ok(spanningMiss, 'spanning-window non-first turn must appear in top_heavy_misses');
  assert.equal(spanningMiss.prev_prompt_tokens, 50000);
  assert.equal(spanningMiss.cause, 'idle_timeout');

  // Top large payloads: AGY turn5 (140k, delta=75k, exact 0.5 boundary) and AGY turn2 (93k, delta=92k, retained=96.3%) -> 2 TRUE large payloads
  assert.equal(ct.large_payloads_total, 2);
  assert.equal(ct.top_large_payloads[0].uncached_tokens, 140000);
  assert.equal(ct.top_large_payloads[0].delta_prompt_tokens, 75000);
  assert.equal(ct.top_large_payloads[0].prev_retention, 0.5);
  assert.equal(ct.top_large_payloads[1].uncached_tokens, 93000);
  assert.equal(ct.top_large_payloads[1].delta_prompt_tokens, 92000);

  // Cold-start skills footprint & demote_candidates (no absolute paths leaked in skill entries)
  const fp = ct.cold_start_skills_footprint;
  assert.equal(fp.total_skills, 3);
  assert.equal(fp.top_heaviest_skills[0].skill, 'fat-cn-unused', 'CJK-heavy unused skill must rank heaviest');
  assert.equal(fp.demote_candidates_count, 2);
  assert.deepEqual(fp.demote_candidates.map((d) => d.skill).sort(), ['fat-cn-unused', 'slim-unused']);
  assert.equal(
    fp.estimated_savings_tokens,
    fp.demote_candidates.reduce((sum, d) => sum + d.est_tokens, 0)
  );
  assert.equal(JSON.stringify(fp.top_heaviest_skills).includes(cacheSkillsDir), false, 'must not leak host paths in skill footprint entries');

  // Single-adapter coverage note & --top-misses truncation
  const singleAdapterRes = runStats({
    days: 14,
    adapter: 'antigravity',
    cache: true,
    topMisses: 2,
    logsDirs: [cacheLogsDir],
    skillsDirs: [cacheSkillsDir],
    noMcp: true,
  });
  assert.equal(singleAdapterRes.exitCode, 0);
  assert.equal(singleAdapterRes.result.cache_telemetry.top_heavy_misses.length, 2);
  assert.match(singleAdapterRes.result.cache_telemetry.cold_start_skills_footprint.tier_coverage_note, /single adapter \(antigravity\)/i);

  // Direct API validation for --cache companion options
  assert.equal(runStats({ heavyMissTokens: 50000 }).exitCode, 1);
  assert.equal(runStats({ topMisses: 5 }).exitCode, 1);
  assert.equal(runStats({ cache: true, heavyMissTokens: 0 }).exitCode, 1);
  assert.equal(runStats({ cache: true, topMisses: -1 }).exitCode, 1);

  // Incomplete coverage (unparsed_lines > 0) with --cache must preserve exit 2 and emit incomplete tier_coverage_note
  const corruptCacheRes = runStats({ days: 14, cache: true, logsDirs: [corruptDir], skillsDirs: [cacheSkillsDir], noMcp: true });
  assert.equal(corruptCacheRes.exitCode, 2);
  assert.match(corruptCacheRes.result.cache_telemetry.cold_start_skills_footprint.tier_coverage_note, /Coverage incomplete/i);

  // Format report includes all cache telemetry tables
  const cacheReport = formatStatsReport(cacheRes.result);
  assert.match(cacheReport, /Cache Telemetry/);
  assert.match(cacheReport, /Idle Decay Curve/);
  assert.match(cacheReport, /Top Heavy Cache Misses/);
  assert.match(cacheReport, /Top Large Turn Payloads/);
  assert.match(cacheReport, /Cold-Start Skills Footprint/);
  assert.match(cacheReport, /fat-cn-unused/);

  // Test 7: Regression test for discoverSkillDirs({ cwd }) fix in runStats (isolated HOME/USERPROFILE, never touches live home)
  const cwdRegDir = path.join(tmp, 'cwd-reg-workspace');
  const isolatedHome = path.join(tmp, 'isolated-home');
  const cwdSkillDir = path.join(cwdRegDir, '.agents', 'skills', 'cwd-only-regression-skill');
  const emptyLogsDir = path.join(tmp, 'empty-logs');
  fs.mkdirSync(cwdSkillDir, { recursive: true });
  fs.mkdirSync(isolatedHome, { recursive: true });
  fs.mkdirSync(emptyLogsDir, { recursive: true });
  fs.writeFileSync(
    path.join(cwdSkillDir, 'SKILL.md'),
    '---\nname: cwd-only-regression-skill\nx-domain: repo\ndescription: "CWD discovery regression check."\n---\n',
    'utf8'
  );
  const cwdRegStdout = execFileSync(
    'node',
    [
      '-e',
      `import { runStats } from ${JSON.stringify(new URL('../src/index.mjs', import.meta.url).href)}; console.log(JSON.stringify(runStats({ days: 14, cwd: process.argv[1], logsDirs: [process.argv[2]], noMcp: true })));`,
      cwdRegDir,
      emptyLogsDir,
    ],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, HOME: isolatedHome, USERPROFILE: isolatedHome },
    }
  );
  const cwdRegRes = JSON.parse(cwdRegStdout);
  assert.equal(cwdRegRes.exitCode, 0);
  assert.deepEqual(
    cwdRegRes.result.unused_skills,
    ['cwd-only-regression-skill'],
    'runStats({ cwd }) must pass { cwd } object to discoverSkillDirs so project-local .agents/skills is discovered even when process.cwd() differs'
  );

  // Test 8: CLI --cache flags validation & --out UTF-8 output
  const cacheOutFile = path.join(tmp, 'cache-stats-out.json');
  const cacheCliStdout = execFileSync(
    'node',
    [BIN, 'stats', '--cache', '--heavy-miss-tokens', '60000', '--top-misses', '3', '--days', '14', '--logs-dir', cacheLogsDir, '--skills-dir', cacheSkillsDir, '--no-mcp', '--out', cacheOutFile],
    { encoding: 'utf8' }
  );
  assert.match(cacheCliStdout, /Cache Telemetry/);
  const cacheOutParsed = JSON.parse(fs.readFileSync(cacheOutFile, 'utf8'));
  assert.equal(cacheOutParsed.cache_telemetry.top_heavy_misses.length, 3);

  for (const badCacheArgs of [
    ['stats', '--heavy-miss-tokens', '50000', '--logs-dir', emptyLogsDir, '--skills-dir', cacheSkillsDir],
    ['stats', '--top-misses', '5', '--logs-dir', emptyLogsDir, '--skills-dir', cacheSkillsDir],
    ['stats', '--cache', '--heavy-miss-tokens', '0', '--logs-dir', emptyLogsDir, '--skills-dir', cacheSkillsDir],
    ['stats', '--cache', '--top-misses', 'abc', '--logs-dir', emptyLogsDir, '--skills-dir', cacheSkillsDir],
    ['stats', '--cache', '--unknown-cache-flag'],
  ]) {
    let code = 0;
    try {
      execFileSync('node', [BIN, ...badCacheArgs], { encoding: 'utf8', stdio: 'pipe' });
    } catch (e) {
      code = e.status ?? 1;
    }
    assert.equal(code, 1, `Expected exit 1 for ${badCacheArgs.join(' ')}`);
  }

  // Test 9: Codex native session_meta (fresh cold main with shared 15k prefix cache vs history_base resumed vs source.subagent fork)
  //         + AGY resumed first turn (cached > 0) vs fresh cold first turn (cached === 0)
  const splitLogsDir = path.join(tmp, 'split-first-turn-logs');
  const splitAgyCold = path.join(splitLogsDir, 'agy-cold-1', '.system_generated', 'logs');
  const splitAgyResumed = path.join(splitLogsDir, 'agy-resumed-1', '.system_generated', 'logs');
  const splitCodexDir = path.join(splitLogsDir, 'codex-split');
  fs.mkdirSync(splitAgyCold, { recursive: true });
  fs.mkdirSync(splitAgyResumed, { recursive: true });
  fs.mkdirSync(splitCodexDir, { recursive: true });

  fs.writeFileSync(
    path.join(splitAgyCold, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: isoAt(0), content: '<USER_REQUEST>Fresh</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: isoAt(0), model: 'gemini-4', input_tokens: 24000, cache_read_tokens: 0 }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(
    path.join(splitAgyResumed, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: isoAt(10), content: '<USER_REQUEST>Resumed</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: isoAt(10), model: 'gemini-4', input_tokens: 4000, cache_read_tokens: 96000 }),
    ].join('\n') + '\n'
  );
  // Fresh Codex main session (shared OpenAI system prefix cache 15k, NO forked_from_id / history_base -> cold_main_sessions)
  fs.writeFileSync(
    path.join(splitCodexDir, 'rollout-fresh.jsonl'),
    [
      JSON.stringify({ timestamp: isoAt(0), type: 'session_meta', payload: { id: 'codex-1', source: 'vscode' } }),
      JSON.stringify({ timestamp: isoAt(1), type: 'turn_context', payload: { model: 'gpt-6.2-astra' } }),
      JSON.stringify({ timestamp: isoAt(2), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 25500, cached_input_tokens: 15100 } } } }),
    ].join('\n') + '\n'
  );
  // Resumed Codex main session (has history_base -> resumed_main_sessions)
  fs.writeFileSync(
    path.join(splitCodexDir, 'rollout-resumed.jsonl'),
    [
      JSON.stringify({ timestamp: isoAt(10), type: 'session_meta', payload: { id: 'codex-1', source: 'vscode', history_base: 'prev-rollout' } }),
      JSON.stringify({ timestamp: isoAt(11), type: 'turn_context', payload: { model: 'gpt-6.2-astra' } }),
      JSON.stringify({ timestamp: isoAt(12), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 80000, cached_input_tokens: 15200 } } } }),
    ].join('\n') + '\n'
  );
  // Forked Codex subagent session (source.subagent + forked_from_id -> subagent_sessions)
  fs.writeFileSync(
    path.join(splitCodexDir, 'rollout-subagent.jsonl'),
    [
      JSON.stringify({ timestamp: isoAt(20), type: 'session_meta', payload: { id: 'codex-sub', source: { subagent: { thread_spawn: { depth: 1 } } }, forked_from_id: 'codex-1' } }),
      JSON.stringify({ timestamp: isoAt(21), type: 'turn_context', payload: { model: 'gpt-6.2-astra' } }),
      JSON.stringify({ timestamp: isoAt(22), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 260000, cached_input_tokens: 255000 } } } }),
    ].join('\n') + '\n'
  );

  const splitRes = runStats({ days: 14, cache: true, logsDirs: [splitLogsDir], skillsDirs: [cacheSkillsDir], noMcp: true });
  assert.equal(splitRes.exitCode, 0);
  const splitAgy = splitRes.result.cache_telemetry.by_adapter.antigravity;
  assert.equal(splitAgy.cold_main_sessions, 1);
  assert.equal(splitAgy.resumed_main_sessions, 1);
  assert.equal(splitAgy.avg_cold_first_turn_main, 24000);
  assert.equal(splitAgy.avg_resumed_first_turn_main, 100000);
  const splitCodex = splitRes.result.cache_telemetry.by_adapter.codex;
  assert.equal(splitCodex.main_sessions, 2);
  assert.equal(splitCodex.subagent_sessions, 1);
  assert.equal(splitCodex.cold_main_sessions, 1);
  assert.equal(splitCodex.resumed_main_sessions, 1);
  assert.equal(splitCodex.avg_cold_first_turn_main, 25500, 'fresh Codex session with 15k shared prefix cache must stay in avg_cold_first_turn_main');
  assert.equal(splitCodex.avg_resumed_first_turn_main, 80000);
  assert.equal(splitCodex.subagent_avg_first_turn_prompt_tokens, 260000);

  // Test 10: Cold-tier telemetry regex (skills-cold), promote_candidates (incl. migrated hot+cold reads >= 3),
  //          shadowed hot/cold duplicate NOT counted in cold_saved_* or promote_candidates, & ghost/uninstalled skill isolation
  const tierStatsHot = path.join(tmp, 'tier-stats-hot');
  const tierStatsCold = path.join(tmp, 'tier-stats-cold');
  fs.mkdirSync(path.join(tierStatsHot, 'hot-unused'), { recursive: true });
  fs.mkdirSync(path.join(tierStatsHot, 'dup-shadowed'), { recursive: true });
  fs.mkdirSync(path.join(tierStatsCold, 'dup-shadowed'), { recursive: true });
  fs.mkdirSync(path.join(tierStatsCold, 'cold-active-promote'), { recursive: true });
  fs.mkdirSync(path.join(tierStatsCold, 'cold-quiet'), { recursive: true });
  fs.writeFileSync(path.join(tierStatsHot, 'hot-unused', 'SKILL.md'), '---\nname: hot-unused\ndescription: "Hot unused skill."\n---\n');
  fs.writeFileSync(path.join(tierStatsHot, 'dup-shadowed', 'SKILL.md'), '---\nname: dup-shadowed\ndescription: "Hot authoritative copy."\n---\n');
  fs.writeFileSync(path.join(tierStatsCold, 'dup-shadowed', 'SKILL.md'), '---\nname: dup-shadowed\ndescription: "Shadowed cold copy MUST NOT count in cold savings or promote."\n---\n');
  fs.writeFileSync(path.join(tierStatsCold, 'cold-active-promote', 'SKILL.md'), '---\nname: cold-active-promote\ndescription: "Frequently read cold skill."\n---\n');
  fs.writeFileSync(path.join(tierStatsCold, 'cold-quiet', 'SKILL.md'), '---\nname: cold-quiet\ndescription: "Rarely used cold skill."\n---\n');

  const tierLogsDir = path.join(tmp, 'tier-stats-logs');
  const tAgy1 = path.join(tierLogsDir, 't-agy-1', '.system_generated', 'logs');
  const tAgy2 = path.join(tierLogsDir, 't-agy-2', '.system_generated', 'logs');
  const tAgy3 = path.join(tierLogsDir, 't-agy-3', '.system_generated', 'logs');
  const tCodex = path.join(tierLogsDir, 't-codex');
  fs.mkdirSync(tAgy1, { recursive: true });
  fs.mkdirSync(tAgy2, { recursive: true });
  fs.mkdirSync(tAgy3, { recursive: true });
  fs.mkdirSync(tCodex, { recursive: true });

  // Session 1 (AGY): reads cold-active-promote from skills-cold, dup-shadowed from hot skills, and ghost-uninstalled
  fs.writeFileSync(path.join(tAgy1, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Use cold skill 1</USER_REQUEST>' }),
    JSON.stringify({
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: nowIso, model: 'gemini-4', input_tokens: 12000, cache_read_tokens: 0,
      tool_calls: [
        { name: 'read_file', args: { Path: '/home/dev/.agents/skills-cold/cold-active-promote/SKILL.md' } },
        { name: 'read_file', args: { Path: '/home/dev/.agents/skills/dup-shadowed/SKILL.md' } },
        { name: 'read_file', args: { Path: '/home/dev/.agents/skills/ghost-uninstalled/SKILL.md' } },
      ],
    }),
  ].join('\n') + '\n');
  // Session 2 (AGY): historical pre-migration read of cold-active-promote under hot skills/ + dup-shadowed read
  fs.writeFileSync(path.join(tAgy2, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Use migrated skill 2</USER_REQUEST>' }),
    JSON.stringify({
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: nowIso, model: 'gemini-4', input_tokens: 12000, cache_read_tokens: 0,
      tool_calls: [
        { name: 'read_file', args: { Path: '/home/dev/.agents/skills/cold-active-promote/SKILL.md' } },
        { name: 'read_file', args: { Path: '/home/dev/.agents/skills/dup-shadowed/SKILL.md' } },
      ],
    }),
  ].join('\n') + '\n');
  // Session 3 (AGY): 3rd read of dup-shadowed (must NEVER promote shadowed cold copy!)
  fs.writeFileSync(path.join(tAgy3, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Use dup 3</USER_REQUEST>' }),
    JSON.stringify({
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: nowIso, model: 'gemini-4', input_tokens: 12000, cache_read_tokens: 0,
      tool_calls: [{ name: 'read_file', args: { Path: '/home/dev/.agents/skills/dup-shadowed/SKILL.md' } }],
    }),
  ].join('\n') + '\n');
  // Session 4 (Codex): 3rd read of cold-active-promote via skills-cold path -> reaches sessions_read === 3
  fs.writeFileSync(path.join(tCodex, 'rollout-cold.jsonl'), [
    JSON.stringify({ timestamp: nowIso, type: 'session_meta', payload: { id: 'c-cold', source: 'vscode' } }),
    JSON.stringify({
      timestamp: nowIso, type: 'response_item',
      payload: { type: 'function_call', call_id: 'c1', name: 'read_file', arguments: JSON.stringify({ path: '/home/dev/.agents/skills-cold/cold-active-promote/SKILL.md' }) },
    }),
  ].join('\n') + '\n');

  const tierStatsRes = runStats({
    days: 14,
    cache: true,
    logsDirs: [tierLogsDir],
    skillsDirs: [tierStatsHot],
    coldSkillsDirs: [tierStatsCold],
    noMcp: true,
  });
  assert.equal(tierStatsRes.exitCode, 0);
  const tfp = tierStatsRes.result.cache_telemetry.cold_start_skills_footprint;
  assert.equal(tfp.total_skills, 2, 'only hot skills count toward host cold-start footprint');
  assert.equal(tfp.cold_skills_count, 2, 'shadowed dup-shadowed cold copy must NOT count toward cold_skills_count');
  assert.equal(tfp.duplicate_hot_cold_count, 1);
  assert.ok(tfp.cold_saved_chars > 0 && tfp.cold_saved_est_tokens > 0);
  assert.deepEqual(tfp.demote_candidates.map((d) => d.skill), ['hot-unused'], 'demote_candidates must only consider hot skills');
  assert.equal(tfp.promote_candidates_count, 1);
  assert.equal(tfp.promote_candidates[0].skill, 'cold-active-promote');
  assert.equal(tfp.promote_candidates[0].sessions_read, 3);
  assert.equal(tfp.promote_candidates.some((p) => p.skill === 'dup-shadowed'), false, 'shadowed cold copy must never appear in promote_candidates');
  assert.equal(tfp.top_heaviest_skills.some((s) => s.skill === 'ghost-uninstalled'), false, 'ghost/uninstalled skill must not leak into footprint');
  const tierStatsMd = formatStatsReport(tierStatsRes.result);
  assert.match(tierStatsMd, /Cold-tier skills \(2\)/);
  assert.match(tierStatsMd, /Promote candidates \(1/);
  assert.match(tierStatsMd, /cold-active-promote\(3 sess/);

  // Explicit missing --cold-skills-dir returns exit 1
  assert.equal(runStats({ days: 14, cache: true, logsDirs: [tierLogsDir], skillsDirs: [tierStatsHot], coldSkillsDirs: [path.join(tmp, 'missing-cold')] }).exitCode, 1);

  // Test 11: Relative probe attribution after Push-Location / Set-Location / cd <skill_dir>, Pop-Location reset,
  //          and cd + cat distrust-tax / Copy-Item non-exec classification across both Antigravity and Codex
  const chdirSkills = path.join(tmp, 'chdir-skills');
  fs.mkdirSync(path.join(chdirSkills, 'oss-eval'), { recursive: true });
  fs.writeFileSync(
    path.join(chdirSkills, 'oss-eval', 'SKILL.md'),
    '---\nname: oss-eval\nx-domain: eval\ndescription: "Eval OSS repos. Use when vetting repos. Not for db."\n---\n'
  );
  const chdirLogs = path.join(tmp, 'chdir-logs');
  const chdirAgy = path.join(chdirLogs, 'agy-chdir', '.system_generated', 'logs');
  const chdirCodex = path.join(chdirLogs, 'codex-chdir');
  fs.mkdirSync(chdirAgy, { recursive: true });
  fs.mkdirSync(chdirCodex, { recursive: true });

  fs.writeFileSync(path.join(chdirAgy, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Evaluate repo</USER_REQUEST>' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'read_file', args: { Path: 'C:\\Users\\alice\\.agents\\skills\\oss-eval\\SKILL.md' } },
        { name: 'run_command', args: { CommandLine: "$s = 'a;b'; Push-Location 'C:\\Users\\alice\\.agents\\skills\\oss-eval'; node scripts/eval_all.mjs https://example.com/repo --out out.json" } },
        { name: 'run_command', args: { CommandLine: "Push-Location 'C:\\Users\\alice\\.agents\\skills\\oss-eval'; Pop-Location; node scripts/unrelated.mjs" } },
        { name: 'run_command', args: { CommandLine: "Set-Location -LiteralPath 'C:\\Users\\alice\\.agents\\skills\\oss-eval\\scripts'; Copy-Item eval_all.mjs /tmp/eval_all.mjs" } },
      ],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'Showing lines 1-30' }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'Command exited with code 0.\n{"exit_code": 2, "scan_completed": true}' }),
    JSON.stringify({ step_index: 4, type: 'GENERIC', content: 'Command exited with code 0.' }),
    JSON.stringify({ step_index: 5, type: 'GENERIC', content: 'Copied 1 file.' }),
  ].join('\n') + '\n');

  fs.writeFileSync(path.join(chdirCodex, 'rollout-chdir.jsonl'), [
    JSON.stringify({ timestamp: nowIso, type: 'session_meta', payload: { id: 'c-chdir', source: 'vscode' } }),
    JSON.stringify({
      timestamp: nowIso,
      type: 'response_item',
      payload: { type: 'function_call', call_id: 'cd_1', name: 'shell_command', arguments: JSON.stringify({ cmd: 'cd /home/dev/.agents/skills/oss-eval && node ./scripts/eval_all.mjs .' }) },
    }),
    JSON.stringify({
      timestamp: nowIso,
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'cd_1', output: 'exit code 0\n{"exit_code": 0}' },
    }),
    JSON.stringify({
      timestamp: nowIso,
      type: 'response_item',
      payload: { type: 'function_call', call_id: 'cd_2', name: 'shell_command', arguments: JSON.stringify({ cmd: 'cd /home/dev/.agents/skills/oss-eval && cat scripts/eval_all.mjs' }) },
    }),
    JSON.stringify({
      timestamp: nowIso,
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'cd_2', output: '// source code' },
    }),
  ].join('\n') + '\n');

  const chdirRes = runStats({ days: 14, logsDirs: [chdirLogs], skillsDirs: [chdirSkills], noMcp: true });
  assert.equal(chdirRes.exitCode, 0);
  const ossRow = chdirRes.result.per_skill.find((x) => x.skill === 'oss-eval');
  assert.ok(ossRow, 'oss-eval relative probes after Push-Location/cd must be attributed');
  assert.equal(ossRow.probe_runs, 2, 'Pop-Location + Copy-Item + cat must not inflate probe_runs');
  assert.equal(ossRow.probe_exit_2, 1, 'Antigravity Push-Location relative probe recovers exit_code 2');
  assert.equal(ossRow.probe_exit_0, 1, 'Codex cd && relative probe recovers exit_code 0');
  assert.equal(ossRow.script_source_read_sessions, 1, 'Codex cd && cat scripts/... tracked as distrust-tax');

  // Test 12: Eager `mcp_<server>_<tool>` attribution, pre-filter plugin observability (observed / unobserved /
  //          no_explicit_tool_usage / unobservable / disabled), zero legacy stats pollution, signed delta
  //          reconciliation (including overestimated), and exact doctor <-> stats parity
  const hbSkillsDir = path.join(tmp, 'stats-hb-skills');
  const hbPluginsDir = path.join(tmp, 'stats-hb-plugins');
  const hbPluginsCfg = path.join(tmp, 'stats-hb-config.json');
  const hbSchemaDir = path.join(tmp, 'stats-hb-schema');
  const hbLogsDir = path.join(tmp, 'stats-hb-logs');
  fs.mkdirSync(path.join(hbSkillsDir, 'hot-a'), { recursive: true });
  fs.writeFileSync(
    path.join(hbSkillsDir, 'hot-a', 'SKILL.md'),
    '---\nname: hot-a\nx-domain: repo\ndescription: "Hot A skill. Use when testing. Not for db."\n---\n'
  );

  // Plugin 1: eager MCP plugin (used via direct `mcp_gem-api_docs_search_docs`)
  fs.mkdirSync(path.join(hbPluginsDir, 'gem-api', 'skills', 'gem-dev'), { recursive: true });
  fs.writeFileSync(path.join(hbPluginsDir, 'gem-api', 'skills', 'gem-dev', 'SKILL.md'), '---\nname: gem-dev\ndescription: "Gem dev skill."\n---\n');
  fs.writeFileSync(path.join(hbPluginsDir, 'gem-api', 'mcp_config.json'), JSON.stringify({
    mcpServers: { docs: { tools: { search_docs: { eager: true } } } },
  }));
  fs.mkdirSync(path.join(hbSchemaDir, 'gem-api_docs'), { recursive: true });
  fs.writeFileSync(path.join(hbSchemaDir, 'gem-api_docs', 'search_docs.json'), 'x'.repeat(800));

  // Plugin 2: skill-only plugin read ONLY in a session with zero personal skill reads (and another dev-only plugin!)
  fs.mkdirSync(path.join(hbPluginsDir, 'skill-only-plug', 'skills', 'sk1'), { recursive: true });
  fs.writeFileSync(path.join(hbPluginsDir, 'skill-only-plug', 'skills', 'sk1', 'SKILL.md'), '---\nname: sk1\ndescription: "Skill only plugin."\n---\n');
  fs.mkdirSync(path.join(hbPluginsDir, 'dev-only-plug', 'skills', 'dsk'), { recursive: true });
  fs.writeFileSync(path.join(hbPluginsDir, 'dev-only-plug', 'skills', 'dsk', 'SKILL.md'), '---\nname: dsk\ndescription: "Dev only plugin."\n---\n');

  // Plugin 3: rules-only plugin -> MUST be `unobservable` (never in unobserved_plugins)
  fs.mkdirSync(path.join(hbPluginsDir, 'rules-only-plug', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(hbPluginsDir, 'rules-only-plug', 'rules', 'AGENTS.md'), 'Always-on governance rule.\n'.repeat(30));

  // Plugin 4: tool+rules plugin with 0 calls -> MUST be `no_explicit_tool_usage` (separate from unobserved_plugins)
  fs.mkdirSync(path.join(hbPluginsDir, 'tool-plus-rules', 'skills', 'tr1'), { recursive: true });
  fs.mkdirSync(path.join(hbPluginsDir, 'tool-plus-rules', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(hbPluginsDir, 'tool-plus-rules', 'skills', 'tr1', 'SKILL.md'), '---\nname: tr1\ndescription: "Tool plus rules."\n---\n');
  fs.writeFileSync(path.join(hbPluginsDir, 'tool-plus-rules', 'rules', 'AGENTS.md'), 'Companion rule.\n'.repeat(30));

  // Plugin 5: pure skill plugin with 0 calls -> MUST be `unobserved`
  fs.mkdirSync(path.join(hbPluginsDir, 'idle-plug', 'skills', 'isk'), { recursive: true });
  fs.writeFileSync(path.join(hbPluginsDir, 'idle-plug', 'skills', 'isk', 'SKILL.md'), '---\nname: isk\ndescription: "Idle plugin skill."\n---\n');

  // Plugin 6: disabled plugin -> MUST be `disabled`
  fs.mkdirSync(path.join(hbPluginsDir, 'disabled-plug', 'skills', 'off'), { recursive: true });
  fs.writeFileSync(path.join(hbPluginsDir, 'disabled-plug', 'skills', 'off', 'SKILL.md'), '---\nname: off\ndescription: "Off plugin."\n---\n');
  fs.writeFileSync(hbPluginsCfg, JSON.stringify({ plugins: { 'disabled-plug': { enabled: false } } }));

  // Logs:
  // Session A: ONLY reads plugin skill `skill-only-plug/skills/sk1/SKILL.md` (NO personal skills, NO MCP) -> tests legacy non-pollution!
  const hbAgyA = path.join(hbLogsDir, 'hb-agy-a', '.system_generated', 'logs');
  const hbAgyB = path.join(hbLogsDir, 'hb-agy-b', '.system_generated', 'logs');
  const hbAgyDev = path.join(hbLogsDir, 'hb-agy-dev', '.system_generated', 'logs');
  fs.mkdirSync(hbAgyA, { recursive: true });
  fs.mkdirSync(hbAgyB, { recursive: true });
  fs.mkdirSync(hbAgyDev, { recursive: true });

  fs.writeFileSync(path.join(hbAgyA, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Use plugin skill only</USER_REQUEST>' }),
    JSON.stringify({
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: nowIso, model: 'gemini-4', input_tokens: 15000, cache_read_tokens: 0,
      tool_calls: [{ name: 'read_file', args: { Path: path.join(hbPluginsDir, 'skill-only-plug', 'skills', 'sk1', 'SKILL.md') } }],
    }),
  ].join('\n') + '\n');

  // Session B: calls eager MCP tool `mcp_gem-api_docs_search_docs`
  fs.writeFileSync(path.join(hbAgyB, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Search Gemini docs</USER_REQUEST>' }),
    JSON.stringify({
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: nowIso, model: 'gemini-4', input_tokens: 15000, cache_read_tokens: 0,
      tool_calls: [{ name: 'mcp_gem-api_docs_search_docs', args: { query: 'live api' } }],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', content: '{"results":["doc1"]}' }),
  ].join('\n') + '\n');

  // Session Dev: edits personal SKILL.md (isDevSession=true) AND reads `dev-only-plug` skill -> still observed under --cache!
  fs.writeFileSync(path.join(hbAgyDev, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Refactor skill</USER_REQUEST>' }),
    JSON.stringify({
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: nowIso, model: 'gemini-4', input_tokens: 15000, cache_read_tokens: 0,
      tool_calls: [
        { name: 'edit_file', args: { Path: '/home/dev/.agents/skills/hot-a/SKILL.md' } },
        { name: 'read_file', args: { Path: path.join(hbPluginsDir, 'dev-only-plug', 'skills', 'dsk', 'SKILL.md') } },
      ],
    }),
  ].join('\n') + '\n');

  // Legacy stats WITHOUT --cache: Session A (plugin-skill-only) must NOT inflate real_sessions (only Session B's MCP call counts)
  const legacyNoCache = runStats({ days: 14, logsDirs: [hbLogsDir], skillsDirs: [hbSkillsDir], noMcp: true });
  assert.equal(legacyNoCache.exitCode, 0);
  assert.equal(legacyNoCache.result.summary.real_sessions, 1, 'plugin-skill-only session must not pollute legacy real_sessions');
  assert.equal(legacyNoCache.result.summary.dev_sessions_excluded, 0);
  assert.equal(legacyNoCache.result.cache_telemetry, undefined);

  // Full stats --cache with explicit isolated plugin/schema dirs
  const hbStats = runStats({
    days: 14,
    cache: true,
    logsDirs: [hbLogsDir],
    skillsDirs: [hbSkillsDir],
    pluginsDir: hbPluginsDir,
    pluginsConfigPath: hbPluginsCfg,
    mcpSchemaDir: hbSchemaDir,
  });
  assert.equal(hbStats.exitCode, 0);
  const gemMcpRow = hbStats.result.per_mcp.find((m) => m.server === 'gem-api_docs');
  assert.ok(gemMcpRow, 'eager mcp_<server>_<tool> call must be attributed cleanly');
  assert.equal(gemMcpRow.calls, 1);
  assert.equal(gemMcpRow.ok, 1);
  assert.equal(gemMcpRow.top_tools[0].tool, 'search_docs');

  const shb = hbStats.result.cache_telemetry.host_context_budget;
  assert.ok(shb);
  assert.equal(shb.plugins.find((p) => p.plugin === 'gem-api').usage_state, 'observed');
  assert.equal(shb.plugins.find((p) => p.plugin === 'gem-api').observed_mcp_calls, 1);
  assert.equal(shb.plugins.find((p) => p.plugin === 'skill-only-plug').usage_state, 'observed');
  assert.equal(shb.plugins.find((p) => p.plugin === 'skill-only-plug').observed_skill_sessions, 1);
  assert.equal(shb.plugins.find((p) => p.plugin === 'dev-only-plug').usage_state, 'observed', 'dev-session plugin read must be observed under includes_dev_sessions=true');
  assert.equal(shb.plugins.find((p) => p.plugin === 'rules-only-plug').usage_state, 'unobservable');
  assert.equal(shb.plugins.find((p) => p.plugin === 'rules-only-plug').unobservable_reason, 'rules_or_hooks_only');
  assert.equal(shb.plugins.find((p) => p.plugin === 'tool-plus-rules').usage_state, 'no_explicit_tool_usage');
  assert.equal(shb.plugins.find((p) => p.plugin === 'idle-plug').usage_state, 'unobserved');
  assert.equal(shb.plugins.find((p) => p.plugin === 'disabled-plug').usage_state, 'disabled');
  assert.deepEqual(shb.unobserved_plugins.map((x) => x.plugin), ['idle-plug']);
  assert.deepEqual(shb.no_explicit_tool_usage_plugins.map((x) => x.plugin), ['tool-plus-rules']);

  // Signed reconciliation: AGY observed 15,000 > static (~1000) -> positive partial_static_snapshot; Codex 0 samples -> null
  assert.equal(shb.reconciliation_by_adapter.antigravity.status, 'partial_static_snapshot');
  assert.ok(shb.reconciliation_by_adapter.antigravity.signed_delta_tokens > 0);
  assert.equal(shb.reconciliation_by_adapter.codex.signed_delta_tokens, null);
  assert.equal(shb.reconciliation_by_adapter.codex.status, 'no_cold_main_samples');
  assert.match(formatStatsReport(hbStats.result), /Installed Plugins Footprint & Observability/);
  assert.match(formatStatsReport(hbStats.result), /Cold-Start Reconciliation/);

  // Parity: runDoctor and runStats(--cache) compute IDENTICAL plugin Turn-1 budget on the exact same fixture
  const emptyOvrStats = path.join(tmp, 'empty-ovr-stats.json');
  fs.writeFileSync(emptyOvrStats, JSON.stringify({ overrides: {} }));
  const hbDocParity = runDoctor({
    skillsDirs: [hbSkillsDir],
    pluginsDir: hbPluginsDir,
    pluginsConfigPath: hbPluginsCfg,
    mcpSchemaDir: hbSchemaDir,
    overridesPath: emptyOvrStats,
  });
  for (const dp of hbDocParity.result.host_context_budget.plugins) {
    const sp = shb.plugins.find((x) => x.plugin === dp.plugin);
    assert.equal(sp.turn1_known_est_tokens, dp.turn1_known_est_tokens, `doctor/stats Turn-1 parity mismatch for ${dp.plugin}`);
    assert.equal(sp.static_eager_est_tokens, dp.static_eager_est_tokens, `doctor/stats eager MCP parity mismatch for ${dp.plugin}`);
  }

  // Overestimated reconciliation: when observed cold 1st turn < static known tokens, signed_delta_tokens MUST be negative & status='overestimated'
  const overLogsDir = path.join(tmp, 'overest-logs');
  const overAgy = path.join(overLogsDir, 'over-agy', '.system_generated', 'logs');
  fs.mkdirSync(overAgy, { recursive: true });
  fs.writeFileSync(path.join(overAgy, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Tiny turn</USER_REQUEST>' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: nowIso, model: 'gemini-4', input_tokens: 100, cache_read_tokens: 0 }),
  ].join('\n') + '\n');
  const overRes = runStats({
    days: 14,
    cache: true,
    logsDirs: [overLogsDir],
    skillsDirs: [hbSkillsDir],
    pluginsDir: hbPluginsDir,
    pluginsConfigPath: hbPluginsCfg,
    mcpSchemaDir: hbSchemaDir,
  });
  const overRec = overRes.result.cache_telemetry.host_context_budget.reconciliation_by_adapter.antigravity;
  assert.equal(overRec.status, 'overestimated');
  assert.ok(overRec.signed_delta_tokens < 0, 'overestimated delta must remain signed negative, never clamped to 0');

  // Host budget flags without --cache rejected with exit 1
  assert.equal(runStats({ days: 14, logsDirs: [hbLogsDir], skillsDirs: [hbSkillsDir], pluginsDir: hbPluginsDir }).exitCode, 1);

  // Test 13: Closure regressions — outer shell wrappers (`bash -lc` / `pwsh -Command`), chained `cd <skill>; cd scripts`,
  //          Codex extensionless & `.ts` scripts, `--no-mcp` plugin observability (`mcp_disabled` vs observed),
  //          shared-only host (`codex`) reconciliation, and prefixed MCP key collision non-attribution
  const wrapSkills = path.join(tmp, 'wrap-skills');
  fs.mkdirSync(path.join(wrapSkills, 'oss-eval'), { recursive: true });
  fs.writeFileSync(
    path.join(wrapSkills, 'oss-eval', 'SKILL.md'),
    '---\nname: oss-eval\nx-domain: eval\ndescription: "Eval OSS. Use when vetting. Not for db."\n---\n'
  );
  const wrapLogs = path.join(tmp, 'wrap-logs');
  const wrapAgy = path.join(wrapLogs, 'wrap-agy', '.system_generated', 'logs');
  const wrapCodex = path.join(wrapLogs, 'wrap-codex');
  fs.mkdirSync(wrapAgy, { recursive: true });
  fs.mkdirSync(wrapCodex, { recursive: true });

  fs.writeFileSync(path.join(wrapAgy, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Wrapped commands</USER_REQUEST>' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      model: 'gemini-4',
      input_tokens: 18000,
      cache_read_tokens: 0,
      tool_calls: [
        // Inner `cat` wrapped in `bash -lc` MUST count as script_source_read (NOT probe_run!)
        { name: 'run_command', args: { CommandLine: 'bash -lc "cd /tmp && cat /home/dev/.agents/skills/oss-eval/scripts/eval_all.mjs"' } },
        // Inner `Copy-Item` wrapped in `pwsh -Command` MUST be ignored (NOT probe_run!)
        { name: 'run_command', args: { CommandLine: 'pwsh -NoProfile -Command "Copy-Item C:/Users/alice/.agents/skills/oss-eval/scripts/eval_all.mjs /tmp/"' } },
        // Wrapped `pwsh -Command` with `Push-Location` + relative probe MUST count as probe_run
        { name: 'run_command', args: { CommandLine: "pwsh -NoProfile -Command \"Push-Location 'C:/Users/alice/.agents/skills/oss-eval'; node scripts/eval_all.mjs .\"" } },
        // Chained `cd <skill>; cd scripts; node probe.mjs` MUST count as probe_run
        { name: 'run_command', args: { CommandLine: 'cd /home/dev/.agents/skills/oss-eval && cd scripts && node eval_all.mjs .' } },
      ],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', content: '// source' }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'Copied 1 file.' }),
    JSON.stringify({ step_index: 4, type: 'GENERIC', content: 'Command exited with code 0.\n{"exit_code": 2}' }),
    JSON.stringify({ step_index: 5, type: 'GENERIC', content: 'Command exited with code 0.\n{"exit_code": 0}' }),
  ].join('\n') + '\n');

  // Codex session: cold-start main turn (shared-only host reconciliation!) + extensionless probe + `.ts` cat + wrapped bash -lc
  fs.writeFileSync(path.join(wrapCodex, 'rollout-wrap.jsonl'), [
    JSON.stringify({ timestamp: nowIso, type: 'session_meta', payload: { id: 'c-wrap', source: 'vscode' } }),
    JSON.stringify({ timestamp: nowIso, type: 'turn_context', payload: { model: 'gpt-6.2-astra' } }),
    JSON.stringify({ timestamp: nowIso, type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 22000, cached_input_tokens: 15000 } } } }),
    JSON.stringify({
      timestamp: nowIso,
      type: 'response_item',
      payload: { type: 'function_call', call_id: 'w1', name: 'shell_command', arguments: JSON.stringify({ cmd: 'bash /home/dev/.agents/skills/oss-eval/scripts/run_probe' }) },
    }),
    JSON.stringify({ timestamp: nowIso, type: 'response_item', payload: { type: 'function_call_output', call_id: 'w1', output: 'exit code 0\n{"exit_code": 0}' } }),
    JSON.stringify({
      timestamp: nowIso,
      type: 'response_item',
      payload: { type: 'function_call', call_id: 'w2', name: 'shell_command', arguments: JSON.stringify({ cmd: 'bash -lc "cat /home/dev/.agents/skills/oss-eval/scripts/helper.ts"' }) },
    }),
    JSON.stringify({ timestamp: nowIso, type: 'response_item', payload: { type: 'function_call_output', call_id: 'w2', output: 'export const x = 1;' } }),
  ].join('\n') + '\n');

  const wrapRes = runStats({
    days: 14,
    cache: true,
    logsDirs: [wrapLogs],
    skillsDirs: [wrapSkills],
    pluginsDir: hbPluginsDir,
    pluginsConfigPath: hbPluginsCfg,
    noMcp: true,
  });
  assert.equal(wrapRes.exitCode, 0);
  const wrapOss = wrapRes.result.per_skill.find((x) => x.skill === 'oss-eval');
  assert.ok(wrapOss);
  assert.equal(wrapOss.probe_runs, 3, 'pwsh Push-Location + chained cd scripts + codex extensionless probe = 3 (wrapped cat/Copy-Item excluded)');
  assert.equal(wrapOss.probe_exit_2, 1);
  assert.equal(wrapOss.probe_exit_0, 2);
  assert.equal(wrapOss.script_source_read_sessions, 2, 'wrapped bash -lc cat counted in both AGY and Codex');

  // Shared-only Codex reconciliation: Codex has NO ~/.codex/AGENTS.md or ~/.codex/skills, ONLY shared skills -> must reconcile cleanly!
  const wrapBudget = wrapRes.result.cache_telemetry.host_context_budget;
  assert.ok(wrapBudget.by_host.codex, 'shared-only codex host must appear in by_host');
  assert.ok(wrapBudget.by_host.codex.shared_skills_always_on_tokens > 0);
  assert.equal(wrapBudget.reconciliation_by_adapter.codex.status, 'partial_static_snapshot');
  assert.ok(wrapBudget.reconciliation_by_adapter.codex.signed_delta_tokens > 0);

  // `--no-mcp` observability: gem-api (skill + MCP, 0 calls in wrapLogs) MUST be `unobservable` with reason `mcp_disabled`, NOT `unobserved`!
  const gemUnderNoMcp = wrapBudget.plugins.find((p) => p.plugin === 'gem-api');
  assert.equal(gemUnderNoMcp.mcp_status, 'mcp_disabled');
  assert.equal(gemUnderNoMcp.usage_state, 'unobservable');
  assert.equal(gemUnderNoMcp.unobservable_reason, 'mcp_disabled');
  assert.equal(wrapBudget.unobserved_plugins.some((p) => p.plugin === 'gem-api'), false);

  // `--no-mcp` when MCP call IS present in log (hbLogsDir): gem-api still shows `observed`, while pure-MCP plugin with 0 calls shows `unobservable (mcp_disabled)`
  const pureMcpPlugDir = path.join(tmp, 'pure-mcp-plugs');
  fs.mkdirSync(path.join(pureMcpPlugDir, 'gem-api'), { recursive: true });
  fs.writeFileSync(path.join(pureMcpPlugDir, 'gem-api', 'mcp_config.json'), JSON.stringify({ mcpServers: { docs: {} } }));
  fs.mkdirSync(path.join(pureMcpPlugDir, 'pure-idle-mcp'), { recursive: true });
  fs.writeFileSync(path.join(pureMcpPlugDir, 'pure-idle-mcp', 'mcp_config.json'), JSON.stringify({ mcpServers: { idle: {} } }));
  const noMcpWithLog = runStats({
    days: 14,
    cache: true,
    logsDirs: [hbLogsDir],
    skillsDirs: [hbSkillsDir],
    pluginsDir: pureMcpPlugDir,
    noMcp: true,
  });
  const nmBudget = noMcpWithLog.result.cache_telemetry.host_context_budget;
  assert.equal(nmBudget.plugins.find((p) => p.plugin === 'gem-api').usage_state, 'observed');
  assert.equal(nmBudget.plugins.find((p) => p.plugin === 'pure-idle-mcp').usage_state, 'unobservable');
  assert.equal(nmBudget.plugins.find((p) => p.plugin === 'pure-idle-mcp').unobservable_reason, 'mcp_disabled');

  console.log('test_stats.mjs PASSED (14/14)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
