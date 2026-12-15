import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FILE = fileURLToPath(new URL('../../public/tg/app.js', import.meta.url)); // fileURLToPath: .pathname rompe en Windows (/C:/...)

test('mini app: app.js parses and declares every function (and registers every listener) once — a duplicated block would double the polling', () => {
  execFileSync(process.execPath, ['--check', FILE]);
  const src = readFileSync(FILE, 'utf8');
  const fns = [...src.matchAll(/^ {2}(?:async )?function (\w+)\(/gm)].map((m) => m[1]);
  const dup = fns.filter((n, i) => fns.indexOf(n) !== i);
  assert.deepEqual(dup, [], `duplicated functions: ${dup}`);
  const listeners = [...src.matchAll(/^ {2}\$\('(\w+)'\)\.addEventListener\('(\w+)'/gm)].map((m) => `${m[1]}:${m[2]}`);
  const dupL = listeners.filter((n, i) => listeners.indexOf(n) !== i);
  assert.deepEqual(dupL, [], `duplicated listeners: ${dupL}`);
});
