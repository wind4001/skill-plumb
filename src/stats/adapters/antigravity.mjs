/**
 * Antigravity transcript.jsonl read-only adapter for `skill-plumb stats`.
 * Schema-tolerant: counts malformed lines instead of throwing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKILL_ROOTS = '(?:\\.agents|\\.claude|\\.codex|\\.gemini\\/config)\\/skills(?:-cold)?';
const SKILL_FILE_RE = new RegExp(`${SKILL_ROOTS}\\/([a-zA-Z0-9_-]+)\\/(.+)$`, 'i');
const SKILL_SCRIPT_GLOBAL_RE = new RegExp(`${SKILL_ROOTS}\\/([a-zA-Z0-9_-]+)\\/((?:scripts\\/)?[^\\s"'\`;|&]+\\.(?:mjs|js|py|sh|ps1))`, 'gi');
const MCP_SCHEMA_FILE_RE = /\.gemini\/antigravity\/mcp\/([a-zA-Z0-9_-]+)\/(.+)$/i;
const MCP_ERROR_RE = /Encountered error in step execution|###\s*Error\b|Tool execution failed|MCP error\b|"isError"\s*:\s*true|^\s*Error:/im;
const DEV_EDIT_RE = new RegExp(`${SKILL_ROOTS}\\/|(?:^|\\/)skill-plumb\\/`, 'i');
const READ_CMD_RE = /^(?:cat|type|head|tail|less|more|sed|awk|grep|rg|findstr|get-content|gc|select-string|nl)\b/i;
const NON_EXEC_CMD_RE = /^(?:cp|copy|copy-item|mv|move|move-item|rm|del|remove-item|ls|dir|get-childitem|git|chmod|attrib|icacls|stat|test-path|sha256sum|get-filehash)\b/i;
const EXEC_RUNNER_RE = /\b(?:node|node\.exe|python|python3|py|bash|sh|pwsh|powershell|npx|bun|deno)\b/i;

function classifyMcpStatus(outContent) {
  if (!outContent || !outContent.trim()) return 'unknown';
  if (MCP_ERROR_RE.test(outContent)) return 'error';
  return 'ok';
}

function parseLineTimestampMs(obj) {
  const iso = obj?.created_at || obj?.timestamp || '';
  if (!iso) return NaN;
  const ms = Date.parse(String(iso));
  return Number.isFinite(ms) ? ms : NaN;
}

function extractShellSegment(cmd, matchIdx) {
  const before = cmd.slice(0, matchIdx);
  const sepIdx = Math.max(
    before.lastIndexOf(';'),
    before.lastIndexOf('&&'),
    before.lastIndexOf('||'),
    before.lastIndexOf('|'),
    before.lastIndexOf('\n')
  );
  const start = sepIdx >= 0
    ? sepIdx + (before.slice(sepIdx, sepIdx + 2) === '&&' || before.slice(sepIdx, sepIdx + 2) === '||' ? 2 : 1)
    : 0;
  return before.slice(start).trim();
}

function unquoteArg(val) {
  if (typeof val !== 'string') return '';
  try {
    const p = JSON.parse(val);
    if (typeof p === 'string') return p;
  } catch { /* ignore */ }
  return val;
}

function extractProbeExitCode(outContent) {
  const jsonCode = outContent.match(/"exit_code"\s*:\s*(\d+)/);
  if (jsonCode) return Number(jsonCode[1]);
  const shellCode = outContent.match(/Command exited with code (\d+)/);
  if (shellCode) return Number(shellCode[1]);
  return null;
}

function collectTranscriptFilesRecursive(dir, cutoffMs, files, skipped, depth = 0) {
  if (depth > 5) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    skipped.push({ scope: 'antigravity_logs', path: dir, reason: err.code || err.message });
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectTranscriptFilesRecursive(full, cutoffMs, files, skipped, depth + 1);
    } else if (ent.isFile() && ent.name === 'transcript.jsonl') {
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs >= cutoffMs) files.push(full);
      } catch (err) {
        skipped.push({ scope: 'antigravity_logs', path: full, reason: err.code || err.message });
      }
    }
  }
}

export const antigravityAdapter = {
  name: 'antigravity',

  discover({ logsDirs = [], cutoffMs = 0 } = {}) {
    const files = [];
    const skipped = [];

    if (logsDirs.length > 0) {
      for (const dir of logsDirs) {
        collectTranscriptFilesRecursive(dir, cutoffMs, files, skipped, 0);
      }
      return { files, skipped };
    }

    const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
    if (!fs.existsSync(brainDir)) return { files, skipped };

    let convDirs;
    try {
      convDirs = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch (err) {
      skipped.push({ scope: 'antigravity_brain', path: brainDir, reason: err.code || err.message });
      return { files, skipped };
    }

    for (const d of convDirs) {
      if (!d.isDirectory()) continue;
      const t = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        if (!fs.existsSync(t)) continue;
        const st = fs.statSync(t);
        if (st.mtimeMs >= cutoffMs) files.push(t);
      } catch (err) {
        skipped.push({ scope: 'antigravity_transcript', path: t, reason: err.code || err.message });
      }
    }
    return { files, skipped };
  },

  parseFile(filePath, cutoffMs = 0) {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      return { error: err.code || err.message };
    }

    const rawLines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const parsedLines = [];
    let unparsedLines = 0;

    for (const line of rawLines) {
      try {
        parsedLines.push(JSON.parse(line));
      } catch {
        unparsedLines++;
      }
    }

    if (parsedLines.length === 0) {
      return {
        session: null,
        totalLines: rawLines.length,
        unparsedLines,
      };
    }

    let maxTsMs = NaN;
    for (const obj of parsedLines) {
      const ts = parseLineTimestampMs(obj);
      if (Number.isFinite(ts) && (!Number.isFinite(maxTsMs) || ts > maxTsMs)) {
        maxTsMs = ts;
      }
    }
    if (Number.isFinite(maxTsMs) && maxTsMs < cutoffMs) {
      return { session: null, outOfWindow: true, totalLines: 0, unparsedLines: 0 };
    }

    let firstUser = '';
    let hasUserInput = false;
    const skillsRead = new Set();
    const refReadSkills = new Set();
    const scriptSourceReadSkills = new Set();
    let hasSkillEdit = false;
    let hasGateOrScaffold = false;
    let inspectCalls = 0;
    const probeCalls = [];
    const mcpCalls = [];
    const mcpSchemaReads = [];
    const llmTurns = [];
    let checkpointCount = 0;
    let pendingCheckpoint = false;
    let currentTsMs = NaN;

    for (let i = 0; i < parsedLines.length; i++) {
      const obj = parsedLines[i];
      const lineTs = parseLineTimestampMs(obj);
      if (Number.isFinite(lineTs)) currentTsMs = lineTs;
      const stepInWindow = !Number.isFinite(currentTsMs) || currentTsMs >= cutoffMs;

      if (obj?.type === 'USER_INPUT') {
        hasUserInput = true;
        if (!firstUser) {
          const c = String(obj.content || '');
          const m = c.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
          firstUser = (m ? m[1] : c).replace(/\s+/g, ' ').trim().slice(0, 140);
        }
      }

      if (obj?.type === 'CHECKPOINT') {
        pendingCheckpoint = true;
        if (stepInWindow) checkpointCount++;
        continue;
      }

      if (obj?.type === 'PLANNER_RESPONSE') {
        const hasTokenFields =
          obj.input_tokens !== undefined || obj.cache_read_tokens !== undefined;
        if (hasTokenFields) {
          const rawIn = Number(obj.input_tokens ?? 0);
          const rawCache = Number(obj.cache_read_tokens ?? 0);
          const rawOut = Number(obj.output_tokens ?? 0);
          const uncachedTokens = Number.isFinite(rawIn) ? Math.max(0, rawIn) : 0;
          const cachedTokens = Number.isFinite(rawCache) ? Math.max(0, rawCache) : 0;
          const totalPromptTokens = uncachedTokens + cachedTokens;
          if (totalPromptTokens > 0) {
            const turnTsMs = Number.isFinite(lineTs) ? lineTs : currentTsMs;
            const turnInWindow = !Number.isFinite(turnTsMs) || turnTsMs >= cutoffMs;
            llmTurns.push({
              tsMs: turnTsMs,
              ts: obj.created_at || obj.timestamp || (Number.isFinite(turnTsMs) ? new Date(turnTsMs).toISOString() : null),
              model: typeof obj.model === 'string' ? obj.model.trim() : '',
              uncachedTokens,
              cachedTokens,
              totalPromptTokens,
              outputTokens: Number.isFinite(rawOut) ? Math.max(0, rawOut) : 0,
              afterCheckpoint: pendingCheckpoint,
              inWindow: turnInWindow,
            });
            pendingCheckpoint = false;
          }
        }
      }

      if (!Array.isArray(obj?.tool_calls)) continue;
      // Associate outputs BEFORE applying per-step window filtering
      const genericOutputs = [];
      for (let j = i + 1; j < parsedLines.length && genericOutputs.length < obj.tool_calls.length; j++) {
        const nextObj = parsedLines[j];
        if (nextObj?.type === 'PLANNER_RESPONSE' || nextObj?.type === 'USER_INPUT') break;
        if (nextObj?.type === 'GENERIC') {
          genericOutputs.push(String(nextObj.content || ''));
        }
      }

      const inWindow = !Number.isFinite(currentTsMs) || currentTsMs >= cutoffMs;

      obj.tool_calls.forEach((tc, idx) => {
        if (!inWindow) return;
        const name = tc?.name || '';
        const args = tc?.args || {};
        const outContent = genericOutputs[idx] || '';

        if (name === 'edit_file' || name === 'write_file' || name === 'replace_file_content') {
          const p = unquoteArg(args.Path || args.TargetFile).replace(/\\/g, '/');
          if (DEV_EDIT_RE.test(p)) hasSkillEdit = true;
          return;
        }
        if (name === 'run_command') {
          const cmd = unquoteArg(args.CommandLine);
          const normCmd = cmd.replace(/\\/g, '/');
          if (/skill-plumb(?:\.mjs)?\s+(?:gate|scaffold|doctor)\b/i.test(normCmd)) {
            hasGateOrScaffold = true;
          }
          if (/skill-plumb(?:\.mjs)?\s+inspect\b/i.test(normCmd)) {
            inspectCalls++;
          }
          SKILL_SCRIPT_GLOBAL_RE.lastIndex = 0;
          const execMatches = [];
          for (const sm of normCmd.matchAll(SKILL_SCRIPT_GLOBAL_RE)) {
            const sk = sm[1];
            const rel = sm[2];
            if (/^verify_/i.test(rel)) continue;
            const seg = extractShellSegment(normCmd, sm.index);
            if (READ_CMD_RE.test(seg)) {
              scriptSourceReadSkills.add(sk);
            } else if (NON_EXEC_CMD_RE.test(seg)) {
              continue;
            } else if (EXEC_RUNNER_RE.test(seg)) {
              execMatches.push(sk);
            }
          }
          if (execMatches.length === 1) {
            probeCalls.push({
              skill: execMatches[0],
              exitCode: extractProbeExitCode(outContent),
            });
          } else if (execMatches.length > 1) {
            // Multiple probes in one chained shell command cannot be reliably attributed by position
            for (const sk of execMatches) {
              probeCalls.push({ skill: sk, exitCode: null });
            }
          }
          return;
        }

        if (!inWindow) return;

        if (name === 'read_file' || name === 'view_file') {
          const p = unquoteArg(args.Path || args.AbsolutePath).replace(/\\/g, '/');
          const m = p.match(SKILL_FILE_RE);
          if (m) {
            const [, sk, rel] = m;
            if (/^SKILL\.md$/i.test(rel)) skillsRead.add(sk);
            else if (/^references\//i.test(rel)) refReadSkills.add(sk);
            else if (/^scripts\//i.test(rel) || /^verify_/i.test(rel)) scriptSourceReadSkills.add(sk);
            return;
          }
          const mm = p.match(MCP_SCHEMA_FILE_RE);
          if (mm) {
            mcpSchemaReads.push({ server: mm[1] });
          }
        } else if (name === 'call_mcp_tool' || name === 'list_resources' || name === 'read_resource') {
          const server = unquoteArg(args.ServerName) || 'unknown';
          const tool = name === 'call_mcp_tool' ? (unquoteArg(args.ToolName) || 'unknown') : name;
          mcpCalls.push({
            server,
            tool,
            status: classifyMcpStatus(outContent),
          });
        }
      });
    }

    const isDevSession =
      hasSkillEdit ||
      hasGateOrScaffold ||
      /skill-plumb|Plan-D|改造.*skill|梳理.*skill/i.test(firstUser);

    return {
      session: {
        sessionId: path.basename(path.dirname(path.dirname(path.dirname(filePath)))),
        adapter: 'antigravity',
        isDevSession,
        isSubagent: !hasUserInput,
        isResumed: null,
        skillsRead: [...skillsRead],
        refReadSkills: [...refReadSkills],
        scriptSourceReadSkills: [...scriptSourceReadSkills],
        inspectCalls,
        probeCalls,
        mcpCalls,
        mcpSchemaReads,
        checkpointCount,
        llmTurns,
      },
      totalLines: rawLines.length,
      unparsedLines,
    };
  },
};
