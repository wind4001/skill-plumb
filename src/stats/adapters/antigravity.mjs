/**
 * Antigravity transcript.jsonl read-only adapter for `skill-plumb stats`.
 * Schema-tolerant: counts malformed lines instead of throwing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKILL_ROOTS = '(?:\\.agents|\\.claude|\\.codex|\\.gemini\\/config)\\/skills';
const SKILL_FILE_RE = new RegExp(`${SKILL_ROOTS}\\/([a-zA-Z0-9_-]+)\\/(.+)$`, 'i');
const SKILL_SCRIPT_GLOBAL_RE = new RegExp(`${SKILL_ROOTS}\\/([a-zA-Z0-9_-]+)\\/((?:scripts\\/)?[^\\s"'\`;|&]+\\.(?:mjs|js|py|sh|ps1))`, 'gi');
const DEV_EDIT_RE = new RegExp(`${SKILL_ROOTS}\\/|(?:^|\\/)skill-plumb\\/`, 'i');
const READ_CMD_RE = /^(?:cat|type|head|tail|less|more|sed|awk|grep|rg|findstr|get-content|gc|select-string|nl)\b/i;
const NON_EXEC_CMD_RE = /^(?:cp|copy|copy-item|mv|move|move-item|rm|del|remove-item|ls|dir|get-childitem|git|chmod|attrib|icacls|stat|test-path|sha256sum|get-filehash)\b/i;
const EXEC_RUNNER_RE = /\b(?:node|node\.exe|python|python3|py|bash|sh|pwsh|powershell|npx|bun|deno)\b/i;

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

    const createdIso = String(parsedLines[0]?.created_at || '');
    const createdMs = createdIso ? Date.parse(createdIso) : NaN;
    if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
      return { session: null, outOfWindow: true, totalLines: 0, unparsedLines: 0 };
    }

    let firstUser = '';
    const skillsRead = new Set();
    const refReadSkills = new Set();
    const scriptSourceReadSkills = new Set();
    let hasSkillEdit = false;
    let hasGateOrScaffold = false;
    let inspectCalls = 0;
    const probeCalls = [];

    for (let i = 0; i < parsedLines.length; i++) {
      const obj = parsedLines[i];
      if (!firstUser && obj?.type === 'USER_INPUT') {
        const c = String(obj.content || '');
        const m = c.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
        firstUser = (m ? m[1] : c).replace(/\s+/g, ' ').trim().slice(0, 140);
      }

      if (!Array.isArray(obj?.tool_calls)) continue;
      const genericOutputs = [];
      for (let j = i + 1; j < parsedLines.length && genericOutputs.length < obj.tool_calls.length; j++) {
        const nextObj = parsedLines[j];
        if (nextObj?.type === 'PLANNER_RESPONSE' || nextObj?.type === 'USER_INPUT') break;
        if (nextObj?.type === 'GENERIC') {
          genericOutputs.push(String(nextObj.content || ''));
        }
      }
      obj.tool_calls.forEach((tc, idx) => {
        const name = tc?.name || '';
        const args = tc?.args || {};
        const outContent = genericOutputs[idx] || '';

        if (name === 'read_file' || name === 'view_file') {
          const p = unquoteArg(args.Path || args.AbsolutePath).replace(/\\/g, '/');
          const m = p.match(SKILL_FILE_RE);
          if (m) {
            const [, sk, rel] = m;
            if (/^SKILL\.md$/i.test(rel)) skillsRead.add(sk);
            else if (/^references\//i.test(rel)) refReadSkills.add(sk);
            else if (/^scripts\//i.test(rel) || /^verify_/i.test(rel)) scriptSourceReadSkills.add(sk);
          }
        } else if (name === 'edit_file' || name === 'write_file' || name === 'replace_file_content') {
          const p = unquoteArg(args.Path || args.TargetFile).replace(/\\/g, '/');
          if (DEV_EDIT_RE.test(p)) hasSkillEdit = true;
        } else if (name === 'run_command') {
          const cmd = unquoteArg(args.CommandLine);
          const normCmd = cmd.replace(/\\/g, '/');
          if (/skill-plumb(?:\.mjs)?\s+inspect\b/i.test(normCmd)) {
            inspectCalls++;
          } else if (/skill-plumb(?:\.mjs)?\s+(?:gate|scaffold|doctor)\b/i.test(normCmd)) {
            hasGateOrScaffold = true;
          }
          SKILL_SCRIPT_GLOBAL_RE.lastIndex = 0;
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
              probeCalls.push({
                skill: sk,
                exitCode: extractProbeExitCode(outContent),
              });
            }
          }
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
        skillsRead: [...skillsRead],
        refReadSkills: [...refReadSkills],
        scriptSourceReadSkills: [...scriptSourceReadSkills],
        inspectCalls,
        probeCalls,
      },
      totalLines: rawLines.length,
      unparsedLines,
    };
  },
};
