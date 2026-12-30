// changes.sinceBranch: every file that differs between the commit where HEAD left `base` and the work tree, with its
// added and deleted lines, for the Commit view's Branch Changes: the branch's commits, the changes not committed yet and
// the unversioned files in one list. Comparing from the merge base keeps out what `base` got since.
// Without `base`: the remote's default branch, else its main or master, else a local main or master.
// A quiet read; nothing is written.
import fs from 'node:fs';
import { parseRawDiff, changeFromRaw } from '../parse.js';
import { workPath } from '../repo.js';
import { readRefs, hasName } from '../snapshot.js';
import { commitId } from './commit.js';
import { decodeContent } from './content.js';
import { parseNumstatZ } from './line-stats.js';

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 5000;                       // files listed; `total`, `added` and `deleted` still count all of them
const COUNT_MAX_FILES = 2000;                 // unversioned files whose lines are counted (each one is read)
const COUNT_MAX_BYTES = 2 * 1024 * 1024;      // a larger unversioned file carries no line count

/** The full ref a branch is compared with when none was picked, or null. */
async function defaultBase(ctx) {
  const [refs, remotes, head] = await Promise.all([
    readRefs(ctx.git),
    ctx.git(['remote']),
    ctx.git(['symbolic-ref', '--quiet', 'HEAD'], { okCodes: [0, 1, 128] }),
  ]);
  const names = remotes.stdout.split('\n').filter(Boolean);
  const remote = names.includes('origin') ? 'origin' : names[0];
  if (remote) {
    const prefix = 'refs/remotes/' + remote + '/';
    const def = await ctx.git(['symbolic-ref', '--quiet', prefix + 'HEAD'], { okCodes: [0, 1, 128] });
    const found = [def.stdout.trim(), prefix + 'main', prefix + 'master'].find((r) => r.startsWith(prefix) && hasName(refs.remotes, r.slice(13)));
    if (found) return found;
  }
  const current = head.stdout.trim();
  return ['refs/heads/main', 'refs/heads/master'].find((r) => r !== current && hasName(refs.branches, r.slice(11))) || null;
}

/** Lines of an unversioned file as `git diff --numstat` would count them; null for a binary, large or unreadable one. */
async function countLines(ctx, path) {
  try {
    const abs = workPath(ctx.repo, path);
    const st = await fs.promises.lstat(abs);
    if (st.isSymbolicLink()) return 1;
    if (!st.isFile() || st.size > COUNT_MAX_BYTES) return null;
    const c = decodeContent(await fs.promises.readFile(abs));
    return c.binary ? null : c.text.split('\n').length - (c.text === '' || c.text.endsWith('\n') ? 1 : 0);
  } catch { return null; }
}

export default [
  {
    name: 'changes.sinceBranch', repo: true, mutating: false,
    params: { base: 'rev?' },
    async handler(ctx, p) {
      const base = p.base !== undefined ? p.base : await defaultBase(ctx);
      if (!base) return { base: null, from: null, files: [], total: 0, added: 0, deleted: 0 };
      const [baseId, head] = await Promise.all([commitId(ctx, base, 'base'), commitId(ctx, 'HEAD', 'HEAD')]);
      const mb = await ctx.git(['merge-base', baseId, head], { okCodes: [0, 1] });
      if (mb.exitCode !== 0) ctx.fail('refused', 'no common commit with ' + base, { reason: 'unrelated', base });
      const from = mb.stdout.trim();
      const diff = (kind) => ctx.git(['diff', kind, '--no-abbrev', '-z', '--find-renames', '--no-color', '--no-ext-diff', '--no-textconv',
        '--ignore-submodules=dirty', '--end-of-options', from, '--'], { maxBytes: MAX_BYTES });
      const [raw, stat, others] = await Promise.all([
        diff('--raw'), diff('--numstat'),
        ctx.git(['ls-files', '-z', '--others', '--exclude-standard'], { maxBytes: MAX_BYTES }),
      ]);
      const lines = new Map(parseNumstatZ(stat.stdout).map((f) => [f.path, f]));
      const files = new Map();
      for (const e of parseRawDiff(raw.stdout)) {
        if (e.status === 'U' && files.has(e.path)) continue;      // a conflict is listed twice: unmerged, and as its change
        const c = changeFromRaw(e), n = lines.get(c.path);
        files.set(c.path, { path: c.path, status: c.status === 'U' ? 'M' : c.status, ...(c.oldPath ? { oldPath: c.oldPath } : {}),
          added: n ? n.added : null, deleted: n ? n.deleted : null });
      }
      let counted = 0;
      for (const path of others.stdout.split('\0')) {
        if (!path || path.endsWith('/')) continue;                // a nested repository is not a file of this one
        // gone from the index and still on disk: there before and now, so neither deleted nor new
        if (files.has(path)) files.set(path, { path, status: 'M', added: null, deleted: null });
        else files.set(path, { path, status: 'A', added: counted++ < COUNT_MAX_FILES ? await countLines(ctx, path) : null, deleted: 0 });
      }
      const all = Array.from(files.values());
      const sum = (key) => all.reduce((n, f) => n + (f[key] || 0), 0);
      return { base, from, files: all.slice(0, MAX_FILES), total: all.length, added: sum('added'), deleted: sum('deleted') };
    },
  },
];
