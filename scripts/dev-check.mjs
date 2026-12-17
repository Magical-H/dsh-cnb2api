// Read-only pre-commit checks. Does not modify files or create commits.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const results = [];
const add = (name, state, detail) => results.push({ name, state, detail });

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// 1. branch name
const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
const allowed = branch === 'main' || /^(feature|fix|docs)\/[A-Za-z0-9._-]+$/.test(branch);
add('branch', allowed ? 'PASS' : 'FAIL', allowed ? branch : `disallowed branch: ${branch}`);

// 2. working tree
const porcelain = git(['status', '--porcelain']);
const lines = porcelain ? porcelain.split(/\r?\n/).filter(Boolean) : [];
const tracked = lines.filter((line) => !line.startsWith('??'));
const untracked = lines.filter((line) => line.startsWith('??'));
if (tracked.length === 0 && untracked.length === 0) add('worktree', 'PASS', 'clean');
else if (tracked.length === 0) add('worktree', 'WARN', `${untracked.length} untracked path(s); do not add them by accident`);
else add('worktree', 'WARN', `${tracked.length} tracked change(s), ${untracked.length} untracked path(s)`);

// 3. tests
const test = spawnSync('npm', ['test'], { encoding: 'utf8', stdio: 'inherit', shell: process.platform === 'win32' });
add('tests', test.status === 0 ? 'PASS' : 'FAIL', `npm test exit=${test.status}`);

// 4. GitNexus graph change check
const runner = '.gitnexus/run.cjs';
if (process.env.GITNEXUS_MCP_DETECT_CHANGES === 'done') {
  add('gitnexus', 'PASS', 'MCP detect_changes recorded as done');
} else if (existsSync(runner)) {
  let status = 'FAIL';
  let detail = 'detect-changes did not complete';
  try {
    const out = execFileSync(process.execPath, [runner, 'detect-changes', '--scope', 'all', '--repo', '.'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const bad = /partial\s*:\s*true|truncated\s*:\s*true/i.test(out);
    status = bad ? 'FAIL' : 'PASS';
    detail = bad ? 'partial/truncated result; re-run' : 'CLI detect-changes clean';
  } catch (err) {
    detail = `CLI detect-changes failed: ${String(err.message || err).split(/\r?\n/)[0]}`;
  }
  add('gitnexus', status, detail);
} else {
  add('gitnexus', 'WARN', 'no MCP record and no .gitnexus/run.cjs; graph change check NOT executed');
}

for (const item of results) console.log(`[${item.state}] ${item.name}: ${item.detail}`);
const failed = results.some((item) => item.state === 'FAIL');
console.log(failed ? 'DEV-CHECK: FAIL' : 'DEV-CHECK: PASS');
process.exit(failed ? 1 : 0);