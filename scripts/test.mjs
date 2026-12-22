// node scripts/test.mjs quick|slow|all|changed [ref] [--list] [node --test flags]
//   changed        uncommitted work, or the last commit when there is none
//   changed <ref>  everything since <ref>, e.g. changed main
//   --list         print the files instead of running them
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SLOW, selectTests } from '../tests/groups.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flags = args.filter((arg) => arg.startsWith('-') && arg !== '--list');
const [mode = 'quick', ref] = args.filter((arg) => !arg.startsWith('-'));
const all = readdirSync(path.join(root, 'tests')).filter((name) => name.endsWith('.test.mjs')).sort().map((name) => `tests/${name}`);

function gitPaths(...gitArgs) {
  return execFileSync('git', [...gitArgs, '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
}

function changedFiles() {
  const since = (base) => gitPaths('diff', '--name-only', '--no-renames', base);
  const untracked = gitPaths('ls-files', '--others', '--exclude-standard');
  if (ref) return [...since(ref), ...untracked];
  const open = [...since('HEAD'), ...untracked];
  if (open.length > 0) return open;
  console.log('No uncommitted changes: using the last commit.');
  return since('HEAD~1');
}

function pick() {
  if (mode === 'all') return all;
  if (mode === 'slow') return all.filter((file) => SLOW.includes(file));
  if (mode === 'quick') return all.filter((file) => !SLOW.includes(file));
  if (mode !== 'changed') {
    console.error(`Unknown mode "${mode}": use quick, slow, all or changed.`);
    process.exit(2);
  }
  const tests = new Map(all.map((file) => [file, readFileSync(path.join(root, file), 'utf8')]));
  const { files, reasons, skippedSlow } = selectTests(changedFiles(), tests);
  for (const reason of reasons) console.log(`  ${reason}`);
  if (skippedSlow.length > 0) console.log(`Not run: ${skippedSlow.length} slow test files also depend on this. Run npm run test:slow before you ship it.`);
  return files;
}

const files = pick();
console.log(`${files.length} of ${all.length} test files (${mode})`);
if (args.includes('--list')) {
  for (const file of files) console.log(file);
} else if (files.length > 0) {
  const child = spawn(process.execPath, ['--test', ...flags, ...files], { cwd: root, stdio: 'inherit' });
  child.on('exit', (code) => { process.exitCode = code ?? 1; });
}
