/**
 * Shared shell command parser for skill probe execution and distrust-tax source-read detection.
 * Supports:
 * - Full-path invocations (`node ~/.agents/skills/<skill>/scripts/...`, including `.ts` & extensionless scripts)
 * - Working-directory transitions (`cd` / `Set-Location` / `Push-Location` / `Pop-Location`), including chained `cd <skill>; cd scripts`
 * - Outer shell wrappers (`bash -lc "..."`, `sh -c '...'`, `wsl ... -- bash -lc '...'`, `pwsh/powershell -Command "..."`)
 */

export const SKILL_ROOTS_PATTERN = '(?:\\.agents|\\.claude|\\.codex|\\.gemini\\/config)\\/skills(?:-cold)?';

const SKILL_SCRIPT_GLOBAL_RE = new RegExp(
  `${SKILL_ROOTS_PATTERN}\\/([a-zA-Z0-9_-]+)\\/((?:scripts\\/|verify_)[^\\s"'\`;|&]+|[^\\s"'\`;|&/]+\\.(?:mjs|js|ts|py|sh|ps1))`,
  'gi'
);
const SKILL_DIR_TARGET_RE = new RegExp(
  `${SKILL_ROOTS_PATTERN}\\/([a-zA-Z0-9_-]+)(?:\\/(scripts))?(?:\\/)?$`,
  'i'
);
const CHDIR_CMD_RE = /^(?:cd|chdir|set-location|sl|push-location|pushd)\b(.*)$/i;
const PUSH_CHDIR_RE = /^(?:push-location|pushd)\b/i;
const POP_CHDIR_RE = /^(?:pop-location|popd)\b/i;

const READ_CMD_RE = /^(?:cat|type|head|tail|less|more|sed|awk|grep|rg|findstr|get-content|gc|select-string|nl)\b/i;
const NON_EXEC_CMD_RE = /^(?:cp|copy|copy-item|mv|move|move-item|rm|del|remove-item|ls|dir|get-childitem|git|chmod|attrib|icacls|stat|test-path|sha256sum|get-filehash)\b/i;
const EXEC_RUNNER_RE = /\b(?:node|node\.exe|python|python3|py|bash|sh|zsh|pwsh|powershell|npx|bun|deno|tsx|ts-node)\b/i;
const NON_EXEC_DATA_EXT_RE = /\.(?:json|jsonl|txt|md|log|csv|yml|yaml|toml|lock|png|jpe?g|webp|svg|html?|pdf)$/i;

const REL_SCRIPTS_RE = /(?:^|[\s"'=])((?:\.\/)?scripts\/[^\s"'\`;|&]+)/gi;
const REL_VERIFY_RE = /(?:^|[\s"'=])((?:\.\/)?verify_[^\s"'\`;|&]+)/gi;

const POSIX_WRAPPER_RE = /^(?:wsl(?:\.exe)?(?:\s+-[a-zA-Z]+(?:\s+[^\s"']+)?)*\s+(?:--\s+)?)?(?:(?:\/[^\s"']*\/)?(?:bash|sh|zsh|dash)(?:\.exe)?)\s+(?:-[a-zA-Z]*c|--command)\s+/i;
const PWSH_WRAPPER_RE = /^(?:(?:\/[^\s"']*\/)?(?:pwsh|powershell)(?:\.exe)?)\s+(?:(?:-(?:noprofile|noninteractive|nologo|nop|noni|windowstyle\s+\S+|executionpolicy\s+\S+))\s+)*(?:-c|-command)\s+/i;

const MAX_WRAPPER_DEPTH = 3;

/**
 * Quote-aware shell command splitter on `;`, `&&`, `||`, `|`, and newlines.
 */
export function splitShellSegments(cmd) {
  const s = String(cmd || '');
  const segments = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      let bs = 0;
      for (let k = i - 1; k >= 0 && s[k] === '\\'; k--) bs++;
      if (bs % 2 === 0) inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === '\r' || ch === '\n' || ch === ';') {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        continue;
      }
      if ((ch === '&' && s[i + 1] === '&') || (ch === '|' && s[i + 1] === '|')) {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        i++;
        continue;
      }
      if (ch === '|') {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/**
 * Extracts quoted inner command payload from `bash -lc "..."` / `pwsh -Command "..."` wrappers.
 */
function unwrapShellWrapperPayload(seg) {
  const trimmed = String(seg || '').trim();
  const m = trimmed.match(POSIX_WRAPPER_RE) || trimmed.match(PWSH_WRAPPER_RE);
  if (!m) return null;
  const rest = trimmed.slice(m[0].length).trimStart();
  if (!rest) return null;
  const q = rest[0];
  if (q !== '"' && q !== "'") return null;

  let payload = '';
  for (let i = 1; i < rest.length; i++) {
    const ch = rest[i];
    if (q === '"' && ch === '\\' && i + 1 < rest.length && (rest[i + 1] === '"' || rest[i + 1] === '\\')) {
      payload += rest[i + 1];
      i++;
      continue;
    }
    if (ch === q) {
      return payload;
    }
    payload += ch;
  }
  return payload || null;
}

function extractChdirTarget(rest) {
  const trimmed = String(rest || '').trim();
  if (!trimmed) return '';
  let s = trimmed;
  while (true) {
    const m = s.match(/^(?:-(?:literalpath|path|p|l)|\/d|--)\s+/i);
    if (!m) break;
    s = s.slice(m[0].length).trimStart();
  }
  if (!s) return '';
  if (s[0] === "'" || s[0] === '"') {
    const q = s[0];
    const end = s.indexOf(q, 1);
    return (end > 1 ? s.slice(1, end) : s.slice(1)).trim();
  }
  return s.split(/\s+/)[0].trim();
}

function stripOuterQuotes(tok) {
  const s = String(tok || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function tokenizeSimpleSegment(seg) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (!quote && (ch === "'" || ch === '"')) {
      quote = ch;
      continue;
    }
    if (quote && ch === quote) {
      quote = null;
      continue;
    }
    if (!quote && /\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function isRelativeLocalFilename(tok) {
  if (!tok || tok.startsWith('-') || tok.startsWith('/') || /^[a-zA-Z]:/.test(tok) || tok.startsWith('..') || tok.includes('://')) {
    return false;
  }
  if (tok.endsWith('/')) return false;
  const clean = tok.replace(/^\.\//, '');
  return Boolean(clean) && !clean.includes('/');
}

/**
 * Extracts skill probe executions and script source reads from a normalized (forward-slash) shell command.
 * @param {string} normCmd
 * @param {number} [depth]
 * @returns {{ execMatches: string[], srcReadSkills: string[] }}
 */
export function extractShellSkillScripts(normCmd, depth = 0) {
  const segments = splitShellSegments(normCmd);
  const execMatches = [];
  const srcReadSkills = new Set();
  const cwdStack = [];
  let cwdSkill = null;

  for (const seg of segments) {
    // 0. Unwrap `bash -lc "..."` / `pwsh -Command "..."` so inner `cat`/`cp`/`cd` classify accurately
    if (depth < MAX_WRAPPER_DEPTH) {
      const unwrapped = unwrapShellWrapperPayload(seg);
      if (unwrapped !== null) {
        const inner = extractShellSkillScripts(unwrapped, depth + 1);
        execMatches.push(...inner.execMatches);
        for (const sk of inner.srcReadSkills) srcReadSkills.add(sk);
        continue;
      }
    }

    if (POP_CHDIR_RE.test(seg)) {
      cwdSkill = cwdStack.length > 0 ? cwdStack.pop() : null;
      continue;
    }
    const cdMatch = seg.match(CHDIR_CMD_RE);
    if (cdMatch) {
      const target = extractChdirTarget(cdMatch[1]).replace(/\/+$/, '');
      const skMatch = target ? target.match(SKILL_DIR_TARGET_RE) : null;
      let nextCtx = null;
      if (skMatch) {
        nextCtx = { skill: skMatch[1], inScripts: Boolean(skMatch[2]) };
      } else if (cwdSkill && target) {
        const relNorm = target.replace(/^\.\//, '').replace(/\/+$/, '');
        if (relNorm === '.') {
          nextCtx = { ...cwdSkill };
        } else if (!cwdSkill.inScripts && relNorm.toLowerCase() === 'scripts') {
          nextCtx = { skill: cwdSkill.skill, inScripts: true };
        } else if (cwdSkill.inScripts && relNorm === '..') {
          nextCtx = { skill: cwdSkill.skill, inScripts: false };
        }
      }
      if (PUSH_CHDIR_RE.test(seg)) {
        cwdStack.push(cwdSkill);
      }
      cwdSkill = nextCtx;
      continue;
    }

    // 1. Explicit full/root-qualified skill script paths in this segment
    SKILL_SCRIPT_GLOBAL_RE.lastIndex = 0;
    let foundExplicit = false;
    for (const sm of seg.matchAll(SKILL_SCRIPT_GLOBAL_RE)) {
      const sk = sm[1];
      const rel = sm[2].replace(/["']+$/, '');
      if (rel.endsWith('/')) continue;
      foundExplicit = true;
      const before = seg.slice(0, sm.index).trim();
      const baseName = rel.replace(/^scripts\//i, '');
      if (READ_CMD_RE.test(before)) {
        srcReadSkills.add(sk);
      } else if (NON_EXEC_CMD_RE.test(before)) {
        continue;
      } else if (!/^verify_/i.test(baseName) && !NON_EXEC_DATA_EXT_RE.test(baseName) && EXEC_RUNNER_RE.test(before)) {
        execMatches.push(sk);
      }
    }

    // 2. Relative script invocations when cwd is currently inside a skill directory
    if (!foundExplicit && cwdSkill) {
      if (cwdSkill.inScripts) {
        const tokens = tokenizeSimpleSegment(seg);
        if (tokens.length === 0) continue;
        const head = stripOuterQuotes(tokens[0]);
        if (READ_CMD_RE.test(head)) {
          if (tokens.slice(1).some((t) => isRelativeLocalFilename(stripOuterQuotes(t)))) {
            srcReadSkills.add(cwdSkill.skill);
          }
        } else if (NON_EXEC_CMD_RE.test(head)) {
          continue;
        } else if (EXEC_RUNNER_RE.test(head)) {
          const scriptTok = tokens.slice(1).map(stripOuterQuotes).find((t) => isRelativeLocalFilename(t));
          if (scriptTok) {
            const base = scriptTok.replace(/^\.\//, '');
            if (!/^verify_/i.test(base) && !NON_EXEC_DATA_EXT_RE.test(base)) {
              execMatches.push(cwdSkill.skill);
            }
          }
        } else if (head.startsWith('./') && isRelativeLocalFilename(head)) {
          const base = head.replace(/^\.\//, '');
          if (!/^verify_/i.test(base) && !NON_EXEC_DATA_EXT_RE.test(base)) {
            execMatches.push(cwdSkill.skill);
          }
        }
      } else {
        const seenIndices = new Set();
        for (const re of [REL_SCRIPTS_RE, REL_VERIFY_RE]) {
          re.lastIndex = 0;
          for (const rm of seg.matchAll(re)) {
            const matchText = rm[1].replace(/["']+$/, '');
            if (matchText.endsWith('/')) continue;
            const scriptIdx = rm.index + rm[0].lastIndexOf(rm[1]);
            if (seenIndices.has(scriptIdx)) continue;
            seenIndices.add(scriptIdx);
            const before = seg.slice(0, scriptIdx).trim();
            const baseName = matchText.replace(/^(?:\.\/)?(?:scripts\/)?/i, '');
            if (READ_CMD_RE.test(before)) {
              srcReadSkills.add(cwdSkill.skill);
            } else if (NON_EXEC_CMD_RE.test(before)) {
              continue;
            } else if (!/^verify_/i.test(baseName) && !NON_EXEC_DATA_EXT_RE.test(baseName) && EXEC_RUNNER_RE.test(before)) {
              execMatches.push(cwdSkill.skill);
            }
          }
        }
      }
    }
  }

  return {
    execMatches,
    srcReadSkills: [...srcReadSkills],
  };
}
