/**
 * Codex session rollout-*.jsonl read-only adapter for `skill-plumb stats`.
 * Schema-tolerant: ignores system-prompt skill listings and counts malformed lines.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKILL_PATH_GLOBAL_RE = /(?:(?:\.agents|\.claude|\.codex|\.gemini\/config)\/skills)\/([a-zA-Z0-9_-]+)\/([^\s"'`;|&]+)/gi;
const READ_CMD_RE = /^(?:cat|type|head|tail|less|more|sed|awk|grep|rg|findstr|get-content|gc|select-string|nl)\b/i;
const NON_EXEC_CMD_RE = /^(?:cp|copy|copy-item|mv|move|move-item|rm|del|remove-item|ls|dir|get-childitem|git|chmod|attrib|icacls|stat|test-path)\b/i;
const EXEC_RUNNER_RE = /\b(?:node|node\.exe|python|python3|py|bash|sh|pwsh|powershell|npx|bun|deno)\b/i;

function extractShellSegment(text, matchIdx) {
  const before = text.slice(0, matchIdx);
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

function collectNormalizedStrings(val, out = []) {
  if (typeof val === 'string') {
    out.push(val.replace(/\\\\/g, '/').replace(/\\/g, '/'));
  } else if (Array.isArray(val)) {
    for (const item of val) collectNormalizedStrings(item, out);
  } else if (val && typeof val === 'object') {
    for (const v of Object.values(val)) collectNormalizedStrings(v, out);
  }
  return out;
}

function collectCodexFilesRecursive(dir, cutoffMs, files, skipped, depth = 0) {
  if (depth > 6) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    skipped.push({ scope: 'codex_logs', path: dir, reason: err.code || err.message });
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectCodexFilesRecursive(full, cutoffMs, files, skipped, depth + 1);
    } else if (ent.isFile() && ent.name.endsWith('.jsonl') && ent.name !== 'transcript.jsonl') {
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs >= cutoffMs) files.push(full);
      } catch (err) {
        skipped.push({ scope: 'codex_logs', path: full, reason: err.code || err.message });
      }
    }
  }
}

export const codexAdapter = {
  name: 'codex',

  discover({ logsDirs = [], cutoffMs = 0 } = {}) {
    const files = [];
    const skipped = [];

    if (logsDirs.length > 0) {
      for (const dir of logsDirs) {
        collectCodexFilesRecursive(dir, cutoffMs, files, skipped, 0);
      }
      return { files, skipped };
    }

    const sessionsDir = path.join(os.homedir(), '.codex', 'sessions');
    if (!fs.existsSync(sessionsDir)) return { files, skipped };
    collectCodexFilesRecursive(sessionsDir, cutoffMs, files, skipped, 0);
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
    let unparsedLines = 0;
    let firstTsMs = NaN;

    const skillsRead = new Set();
    const refReadSkills = new Set();
    const scriptSourceReadSkills = new Set();
    const probeCalls = [];
    const callOutputs = new Map();
    const pendingCalls = [];
    let inspectCalls = 0;
    let hasDevSignal = false;

    for (const line of rawLines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        unparsedLines++;
        continue;
      }

      if (!Number.isFinite(firstTsMs) && obj?.timestamp) {
        const parsed = Date.parse(String(obj.timestamp));
        if (Number.isFinite(parsed)) firstTsMs = parsed;
      }

      const payload = obj?.payload && typeof obj.payload === 'object' ? obj.payload : obj;
      const pType = payload?.type || obj?.type || '';

      if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
        const cid = payload?.call_id || obj?.call_id;
        if (cid) callOutputs.set(cid, String(payload?.output || obj?.output || ''));
        continue;
      }

      const isToolCall =
        pType === 'function_call' ||
        pType === 'custom_tool_call' ||
        pType === 'tool_call';
      if (!isToolCall) continue;

      const fnName = String(payload?.name || obj?.name || '').toLowerCase();
      const rawArg = payload?.arguments ?? payload?.input ?? obj?.arguments ?? '';
      let argStrings;
      if (typeof rawArg === 'string') {
        const trimmed = rawArg.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            argStrings = collectNormalizedStrings(JSON.parse(trimmed));
          } catch {
            argStrings = [rawArg.replace(/\\\\/g, '/').replace(/\\/g, '/')];
          }
        } else {
          argStrings = [rawArg.replace(/\\\\/g, '/').replace(/\\/g, '/')];
        }
      } else {
        argStrings = collectNormalizedStrings(rawArg);
      }

      for (const normalizedText of argStrings) {
        if (/<skills>|Available skills:/i.test(normalizedText)) continue;

        if (/skill-plumb(?:\.mjs)?\s+inspect\b/i.test(normalizedText)) {
          inspectCalls++;
        } else if (/skill-plumb(?:\.mjs)?\s+(?:gate|scaffold|doctor)\b/i.test(normalizedText)) {
          hasDevSignal = true;
        }

        SKILL_PATH_GLOBAL_RE.lastIndex = 0;
        for (const m of normalizedText.matchAll(SKILL_PATH_GLOBAL_RE)) {
          const sk = m[1];
          const rel = m[2];
          if (/^SKILL\.md$/i.test(rel)) {
            if (/edit|write|patch/i.test(fnName)) hasDevSignal = true;
            else skillsRead.add(sk);
          } else if (/^references\//i.test(rel)) {
            refReadSkills.add(sk);
          } else if (/^(?:scripts\/|verify_)/i.test(rel)) {
            if (/exec|shell|bash|run|command/i.test(fnName)) {
              const seg = extractShellSegment(normalizedText, m.index);
              if (READ_CMD_RE.test(seg)) {
                scriptSourceReadSkills.add(sk);
              } else if (NON_EXEC_CMD_RE.test(seg)) {
                continue;
              } else if (!/^verify_/i.test(rel) && EXEC_RUNNER_RE.test(seg)) {
                pendingCalls.push({ skill: sk, callId: payload?.call_id || obj?.call_id || null });
              }
            } else if (/read|view|cat|open/i.test(fnName)) {
              scriptSourceReadSkills.add(sk);
            }
          }
        }
      }
    }

    if (Number.isFinite(firstTsMs) && firstTsMs < cutoffMs) {
      return { session: null, outOfWindow: true, totalLines: 0, unparsedLines: 0 };
    }

    for (const pc of pendingCalls) {
      const out = pc.callId ? (callOutputs.get(pc.callId) || '') : '';
      const jm = out.match(/"exit_code"\s*:\s*(\d+)/);
      const em = out.match(/exit(?:ed)?(?:\s+with)?\s+code\s+(\d+)/i);
      const exitCode = jm ? Number(jm[1]) : (em ? Number(em[1]) : null);
      probeCalls.push({ skill: pc.skill, exitCode });
    }

    return {
      session: {
        sessionId: path.basename(filePath, '.jsonl'),
        adapter: 'codex',
        isDevSession: hasDevSignal,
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
