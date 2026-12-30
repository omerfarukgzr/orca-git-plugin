// Which worktree the agent in front works in. An agent started in the main folder often moves into a worktree of the
// same repository, which Orca does not know: its workspace stays the main folder. A Claude conversation says it in its
// transcript: the folder of its shell, and, when that shell stays in the main folder, the paths its last tools named
// (a review whose worktree lies outside the project never moves the shell). Only folders `git worktree list` names count.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseWorktreeList } from '../../core/read/worktrees.js';

const TAIL_BYTES = 2 * 1024 * 1024;
const LAST_TOOLS = 40;
const MIN_NAMED = 3;
const GIT_MS = 5000;

const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };

/** The repository's worktree folders that are on disk, the main one first; [] when git does not answer. */
function worktreeRoots(folder) {
  return new Promise((resolve) => {
    execFile('git', ['--no-optional-locks', '-C', folder, 'worktree', 'list', '--porcelain', '-z'], { timeout: GIT_MS, maxBuffer: 4 * 1024 * 1024 },
      (error, out) => resolve(error ? [] : parseWorktreeList(out).filter((w) => !w.bare).map((w) => real(w.path)).filter(Boolean)));
  });
}

/** The conversation's transcript: the path the agent reported, else the file of that id under Claude's projects. */
function transcriptOf(agent) {
  const given = agent.transcriptPath;
  if (typeof given === 'string' && path.isAbsolute(given) && given.endsWith('.jsonl') && fs.existsSync(given)) return given;
  if (typeof agent.id !== 'string' || !/^[\w-]{8,80}$/.test(agent.id)) return null;
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  try {
    return fs.readdirSync(projects).map((dir) => path.join(projects, dir, agent.id + '.jsonl')).find((file) => fs.existsSync(file)) || null;
  } catch { return null; }
}

/** The last records of a transcript, helper agents' left out. */
async function lastRecords(file) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    if (start > 0) lines.shift();                       // cut in the middle
    const records = [];
    for (const line of lines) {
      try { const r = JSON.parse(line); if (r && !r.isSidechain) records.push(r); } catch { /* being written */ }
    }
    return records;
  } finally { await handle.close(); }
}

/** The innermost of `roots` that holds `folder`: a worktree may lie inside the main folder. */
export function rootOf(folder, roots) {
  return roots.filter((root) => folder === root || folder.startsWith(root + '/')).sort((a, b) => b.length - a.length)[0] || null;
}

const spellings = (root) => {
  const home = os.homedir();
  return root.startsWith(home + '/') ? [root, '~' + root.slice(home.length), '$HOME' + root.slice(home.length)] : [root];
};

/** The innermost of `roots` that `text` names as a whole path. */
function rootNamedIn(text, roots) {
  const named = roots.filter((root) => spellings(root).some((spelling) => {
    for (let at = text.indexOf(spelling); at !== -1; at = text.indexOf(spelling, at + 1)) {
      if (!/[\w.-]/.test(text[at + spelling.length] || '')) return true;
    }
    return false;
  }));
  return named.sort((a, b) => b.length - a.length)[0] || null;
}

const EDITS = /^(Edit|MultiEdit|Write|NotebookEdit)$/;
const toolCalls = (record) => {
  const content = record.type === 'assistant' && record.message && Array.isArray(record.message.content) ? record.message.content : [];
  return content.filter((c) => c && c.type === 'tool_use')
    .map((c) => ({ edits: EDITS.test(c.name), text: Object.values(c.input || {}).filter((v) => typeof v === 'string').join('\n') }));
};

/** The linked worktree these records work in, or null for the main folder. `roots`: the main folder first. */
export function worktreeOfRecords(records, roots) {
  const [main] = roots;
  const cwd = records.findLast((r) => typeof r.cwd === 'string');
  const here = cwd ? rootOf(real(cwd.cwd) || cwd.cwd, roots) : null;
  if (here && here !== main) return here;
  // Reading the main folder says nothing (its scripts, `git fetch`); editing there does.
  const named = records.flatMap(toolCalls).slice(-LAST_TOOLS).map((call) => ({ ...call, root: rootNamedIn(call.text, roots) }))
    .filter((call) => call.root && (call.root !== main || call.edits));
  const votes = new Map();
  for (const { root } of named) votes.set(root, (votes.get(root) || 0) + 1);
  const [top] = Array.from(votes).sort((a, b) => b[1] - a[1]);
  return top && top[0] !== main && top[1] >= MIN_NAMED && top[1] * 2 > named.length ? top[0] : null;
}

/** `agent`: { id, transcriptPath?, cwd? } as Orca has it. The worktree of `folder`'s repository it works in, or null. */
export async function agentWorktree(folder, agent) {
  if (!agent || typeof agent !== 'object') return null;
  const roots = await worktreeRoots(folder);
  if (roots.length < 2) return null;
  const file = transcriptOf(agent);
  const records = file ? await lastRecords(file).catch(() => []) : [];
  if (!records.length && typeof agent.cwd === 'string') records.push({ cwd: agent.cwd });
  // the panel may itself stand in a linked worktree: that is its home, not another one
  const found = worktreeOfRecords(records, roots);
  const home = rootOf(real(folder) || folder, roots);
  return home === roots[0] && found !== home ? found : null;
}
