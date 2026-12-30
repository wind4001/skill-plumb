/**
 * Codex session rollout-*.jsonl read-only adapter for `skill-plumb stats`.
 * Schema-tolerant: ignores system-prompt skill listings and counts malformed lines.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractShellSkillScripts, SKILL_ROOTS_PATTERN } from './shell_probe.mjs';

const SKILL_PATH_GLOBAL_RE = new RegExp(`(?:${SKILL_ROOTS_PATTERN})\\/([a-zA-Z0-9_-]+)\\/([^\\s"'\`;|&]+)`, 'gi');
const MCP_ERROR_RE = /Encountered error in step execution|###\s*Error\b|Tool execution failed|MCP error\b|"isError"\s*:\s*true|^\s*Error:/im;

function classifyMcpStatus(hasOutput, outContent) {
  if (!hasOutput || !outContent || !outContent.trim()) return 'unknown';
  if (MCP_ERROR_RE.test(outContent)) return 'error';
  return 'ok';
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

function buildCodexTotalUsageSig(model, totalUsage) {
  if (!totalUsage || typeof totalUsage !== 'object') return null;
  const fields = [
    totalUsage.input_tokens,
    totalUsage.cached_input_tokens,
    totalUsage.output_tokens,
    totalUsage.total_tokens,
  ];
  if (!fields.some((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  return `${model || ''}|${fields.map((v) => (Number.isFinite(Number(v)) ? Number(v) : '')).join('|')}`;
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

  parseFile(filePath, cutoffMs = 0, _parseOpts = {}) {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      return { error: err.code || err.message };
    }

    const rawLines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    let unparsedLines = 0;
    let maxTsMs = NaN;
    let currentTsMs = NaN;

    const skillsRead = new Set();
    const refReadSkills = new Set();
    const scriptSourceReadSkills = new Set();
    const probeCalls = [];
    const mcpCalls = [];
    const callOutputQueues = new Map();
    const pendingProbes = [];
    const pendingMcps = [];
    const pendingSkillReads = [];
    const pendingRefReads = [];
    const pendingSrcReads = [];
    const pendingInspects = [];
    const pendingDevSignals = [];
    const rawLlmTurns = [];
    const rawCheckpointTs = [];
    let currentModel = '';
    let pendingCheckpoint = false;
    let lastTotalUsageSig = null;
    let hasSessionMeta = false;
    let isSubagent = false;
    let isResumed = false;

    for (const line of rawLines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        unparsedLines++;
        continue;
      }

      const rawTs = obj?.timestamp || obj?.created_at || '';
      if (rawTs) {
        const parsedTs = Date.parse(String(rawTs));
        if (Number.isFinite(parsedTs)) {
          currentTsMs = parsedTs;
          if (!Number.isFinite(maxTsMs) || parsedTs > maxTsMs) maxTsMs = parsedTs;
        }
      }

      const topType = obj?.type || '';
      const payload = obj?.payload && typeof obj.payload === 'object' ? obj.payload : obj;
      const pType = payload?.type || topType || '';

      if (topType === 'session_meta') {
        hasSessionMeta = true;
        const metaSource = payload?.source;
        if (metaSource && typeof metaSource === 'object' && metaSource.subagent) {
          isSubagent = true;
        }
        if (payload?.forked_from_id || payload?.history_base) {
          isResumed = true;
        }
        continue;
      }

      if (topType === 'turn_context' || topType === 'token_usage_record') {
        const nextModel = typeof payload?.model === 'string' ? payload.model.trim() : '';
        if (nextModel) {
          if (currentModel && nextModel !== currentModel) {
            lastTotalUsageSig = null;
          }
          currentModel = nextModel;
        }
      }

      if (topType === 'compacted' || pType === 'compaction') {
        pendingCheckpoint = true;
        lastTotalUsageSig = null;
        rawCheckpointTs.push(currentTsMs);
        continue;
      }

      if (pType === 'token_count') {
        const info = payload?.info && typeof payload.info === 'object' ? payload.info : null;
        const lastUsage = info?.last_token_usage && typeof info.last_token_usage === 'object'
          ? info.last_token_usage
          : null;
        if (lastUsage) {
          const totalSig = buildCodexTotalUsageSig(currentModel, info?.total_token_usage);
          if (totalSig !== null && totalSig === lastTotalUsageSig) {
            continue;
          }
          const rawIn = Number(lastUsage.input_tokens ?? 0);
          const rawCached = Number(lastUsage.cached_input_tokens ?? 0);
          const rawOut = Number(lastUsage.output_tokens ?? 0);
          const totalPromptTokens = Number.isFinite(rawIn) ? Math.max(0, rawIn) : 0;
          if (totalPromptTokens > 0) {
            const cachedTokens = Math.min(
              totalPromptTokens,
              Number.isFinite(rawCached) ? Math.max(0, rawCached) : 0
            );
            const uncachedTokens = Math.max(0, totalPromptTokens - cachedTokens);
            rawLlmTurns.push({
              tsMs: currentTsMs,
              ts: rawTs || (Number.isFinite(currentTsMs) ? new Date(currentTsMs).toISOString() : null),
              model: currentModel,
              uncachedTokens,
              cachedTokens,
              totalPromptTokens,
              outputTokens: Number.isFinite(rawOut) ? Math.max(0, rawOut) : 0,
              afterCheckpoint: pendingCheckpoint,
            });
            pendingCheckpoint = false;
            lastTotalUsageSig = totalSig;
          }
        }
        continue;
      }

      if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
        const cid = payload?.call_id || obj?.call_id;
        if (cid) {
          let q = callOutputQueues.get(cid);
          if (!q) {
            q = [];
            callOutputQueues.set(cid, q);
          }
          q.push(String(payload?.output ?? obj?.output ?? ''));
        }
        continue;
      }

      const isToolCall =
        pType === 'function_call' ||
        pType === 'custom_tool_call' ||
        pType === 'tool_call';
      if (!isToolCall) continue;

      const callTsMs = currentTsMs;
      const callId = payload?.call_id || obj?.call_id || null;
      const rawName = String(payload?.name || obj?.name || '');
      const fnName = rawName.toLowerCase();

      if (fnName.startsWith('mcp__')) {
        const parts = rawName.split('__');
        const server = parts[1] || 'unknown';
        const tool = parts.slice(2).join('__') || rawName;
        pendingMcps.push({ server, tool, callId, callTsMs });
        continue;
      }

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
          pendingInspects.push(callTsMs);
        } else if (/skill-plumb(?:\.mjs)?\s+(?:gate|scaffold|doctor)\b/i.test(normalizedText)) {
          pendingDevSignals.push(callTsMs);
        }

        const isShellCall = /exec|shell|bash|run|command/i.test(fnName);
        SKILL_PATH_GLOBAL_RE.lastIndex = 0;
        for (const m of normalizedText.matchAll(SKILL_PATH_GLOBAL_RE)) {
          const sk = m[1];
          const rel = m[2];
          if (/^SKILL\.md$/i.test(rel)) {
            if (/edit|write|patch/i.test(fnName)) pendingDevSignals.push(callTsMs);
            else pendingSkillReads.push({ skill: sk, callTsMs });
          } else if (/^references\//i.test(rel)) {
            pendingRefReads.push({ skill: sk, callTsMs });
          } else if (!isShellCall && /^(?:scripts\/|verify_)/i.test(rel) && /read|view|cat|open/i.test(fnName)) {
            pendingSrcReads.push({ skill: sk, callTsMs });
          }
        }
        if (isShellCall) {
          const { execMatches, srcReadSkills } = extractShellSkillScripts(normalizedText);
          for (const sk of srcReadSkills) {
            pendingSrcReads.push({ skill: sk, callTsMs });
          }
          if (execMatches.length === 1) {
            pendingProbes.push({ skill: execMatches[0], callId, callTsMs, ambiguousMulti: false });
          } else if (execMatches.length > 1) {
            for (const sk of execMatches) {
              pendingProbes.push({ skill: sk, callId: null, callTsMs, ambiguousMulti: true });
            }
          }
        }
      }
    }

    if (Number.isFinite(maxTsMs) && maxTsMs < cutoffMs) {
      return { session: null, outOfWindow: true, totalLines: 0, unparsedLines: 0 };
    }

    const inWindow = (ts) => !Number.isFinite(ts) || ts >= cutoffMs;
    const consumeOutput = (cid) => {
      if (!cid) return { hasOutput: false, output: '' };
      const q = callOutputQueues.get(cid);
      if (!q || q.length === 0) return { hasOutput: false, output: '' };
      return { hasOutput: true, output: q.shift() };
    };

    let inspectCalls = 0;
    for (const ts of pendingInspects) if (inWindow(ts)) inspectCalls++;
    const hasDevSignal = pendingDevSignals.some((ts) => inWindow(ts));
    for (const r of pendingSkillReads) if (inWindow(r.callTsMs)) skillsRead.add(r.skill);
    for (const r of pendingRefReads) if (inWindow(r.callTsMs)) refReadSkills.add(r.skill);
    for (const r of pendingSrcReads) if (inWindow(r.callTsMs)) scriptSourceReadSkills.add(r.skill);

    // Associate outputs FIRST, then apply window filter by call start time
    for (const pc of pendingProbes) {
      const { output } = consumeOutput(pc.callId);
      if (!inWindow(pc.callTsMs)) continue;
      if (pc.ambiguousMulti) {
        probeCalls.push({ skill: pc.skill, exitCode: null });
        continue;
      }
      const jm = output.match(/"exit_code"\s*:\s*(\d+)/);
      const em = output.match(/exit(?:ed)?(?:\s+with)?\s+code\s+(\d+)/i);
      const exitCode = jm ? Number(jm[1]) : (em ? Number(em[1]) : null);
      probeCalls.push({ skill: pc.skill, exitCode });
    }

    for (const mc of pendingMcps) {
      const { hasOutput, output } = consumeOutput(mc.callId);
      if (!inWindow(mc.callTsMs)) continue;
      mcpCalls.push({
        server: mc.server,
        tool: mc.tool,
        status: classifyMcpStatus(hasOutput, output),
      });
    }

    let checkpointCount = 0;
    for (const ts of rawCheckpointTs) if (inWindow(ts)) checkpointCount++;
    const llmTurns = rawLlmTurns.map((t) => ({
      ...t,
      inWindow: inWindow(t.tsMs),
    }));

    return {
      session: {
        sessionId: path.basename(filePath, '.jsonl'),
        adapter: 'codex',
        isDevSession: hasDevSignal,
        isSubagent,
        isResumed: hasSessionMeta ? isResumed : null,
        skillsRead: [...skillsRead],
        pluginSkillsRead: [],
        refReadSkills: [...refReadSkills],
        scriptSourceReadSkills: [...scriptSourceReadSkills],
        inspectCalls,
        probeCalls,
        mcpCalls,
        mcpSchemaReads: [],
        checkpointCount,
        llmTurns,
      },
      totalLines: rawLines.length,
      unparsedLines,
    };
  },
};
