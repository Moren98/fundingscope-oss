import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, copyFileSync, chmodSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../deploy/update.sh', import.meta.url));
// update.sh es un script de bash para el VPS (Linux): en Windows estos tests no aplican
const ON_WINDOWS = process.platform === 'win32';
const sh = (cwd, cmd, env = {}) => spawnSync('bash', ['-c', cmd], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
const git = (cwd, args) => sh(cwd, `git -c user.email=t@t -c user.name=t ${args}`);

// A bare "GitHub", a clone laid out like /opt/fundingscope, and a stub `docker` that records what it is asked to do.
function world() {
  const root = mkdtempSync(join(tmpdir(), 'fs-deploy-'));
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  const vps = join(root, 'vps');
  const bin = join(root, 'bin');
  const log = join(root, 'docker.log');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), `#!/bin/bash
echo "docker $*" >> "${log}"
case "$*" in
  *"select count"*) echo "\${STUB_OPEN_OPS:-0}" ;;
  *"fetch("*) exit "\${STUB_HEALTH_EXIT:-0}" ;;
  *"logs"*) echo "[engine] escuchando" ;;
esac
exit 0
`);
  chmodSync(join(bin, 'docker'), 0o755);
  git(root, `init -q --bare -b main "${origin}"`);
  git(root, `clone -q "${origin}" "${work}"`);
  mkdirSync(join(work, 'deploy'));
  copyFileSync(SCRIPT, join(work, 'deploy', 'update.sh'));
  writeFileSync(join(work, 'deploy', 'docker-compose.yml'), 'services: {}\n');
  writeFileSync(join(work, '.gitignore'), '.env\n.deploy-prev\n');
  writeFileSync(join(work, 'version.txt'), 'one\n');
  git(work, 'add -A'); git(work, 'commit -q -m one'); git(work, 'push -q origin HEAD:main');
  git(root, `clone -q -b main "${origin}" "${vps}"`);
  writeFileSync(join(vps, '.env'), 'FS_DOMAIN=x\n');
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const publish = (text, msg) => { writeFileSync(join(work, 'version.txt'), text); git(work, 'add -A'); git(work, `commit -q -m "${msg}"`); git(work, 'push -q origin HEAD:main'); };
  const run = (args = '', extra = {}) => sh(vps, `deploy/update.sh ${args}`, { ...env, ...extra });
  const head = () => git(vps, 'rev-parse --short HEAD').stdout.trim();
  return { root, vps, log, publish, run, head, env, dockerLog: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') };
}

test('update.sh pulls the branch from GitHub, rebuilds and recreates the container, waits for the engine and keeps .env', { skip: ON_WINDOWS && 'script de bash del VPS' }, () => {
  const w = world();
  const before = w.head();
  w.publish('two\n', 'two');
  const r = w.run('main');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /OK: desplegado/);
  assert.equal(readFileSync(join(w.vps, 'version.txt'), 'utf8'), 'two\n');
  assert.notEqual(w.head(), before);
  assert.match(w.dockerLog(), /compose --env-file \.env -f deploy\/docker-compose\.yml up -d --build --force-recreate/);
  assert.equal(readFileSync(join(w.vps, '.env'), 'utf8'), 'FS_DOMAIN=x\n'); // untouched
  assert.equal(readFileSync(join(w.vps, '.deploy-prev'), 'utf8').trim().slice(0, 7), before);
  rmSync(w.root, { recursive: true, force: true });
});

test('update.sh does nothing when already up to date, and refuses with open operations unless --force', { skip: ON_WINDOWS && 'script de bash del VPS' }, () => {
  const w = world();
  const same = w.run('main');
  assert.equal(same.status, 0);
  assert.match(same.stdout, /Nada que desplegar/);
  assert.doesNotMatch(w.dockerLog(), /up -d/);
  w.publish('two\n', 'two');
  const busy = w.run('main', { STUB_OPEN_OPS: '1' });
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, /operaciones abiertas/);
  assert.equal(readFileSync(join(w.vps, 'version.txt'), 'utf8'), 'one\n'); // nothing changed
  assert.doesNotMatch(w.dockerLog(), /up -d/);
  const forced = w.run('main --force', { STUB_OPEN_OPS: '1' });
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  assert.equal(readFileSync(join(w.vps, 'version.txt'), 'utf8'), 'two\n');
  rmSync(w.root, { recursive: true, force: true });
});

test('update.sh refuses to overwrite local changes in tracked files, and --rollback returns to the previous commit', { skip: ON_WINDOWS && 'script de bash del VPS' }, () => {
  const w = world();
  writeFileSync(join(w.vps, 'version.txt'), 'edited by hand\n');
  w.publish('two\n', 'two');
  const dirty = w.run('main');
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /cambios locales/);
  git(w.vps, 'checkout -- version.txt');
  const before = w.head();
  assert.equal(w.run('main').status, 0);
  assert.equal(readFileSync(join(w.vps, 'version.txt'), 'utf8'), 'two\n');
  const back = w.run('--rollback');
  assert.equal(back.status, 0, back.stdout + back.stderr);
  assert.equal(w.head(), before);
  assert.equal(readFileSync(join(w.vps, 'version.txt'), 'utf8'), 'one\n');
  rmSync(w.root, { recursive: true, force: true });
});

test('update.sh reports a failure (exit 1) when the engine does not answer after the recreate, and says how to go back', { skip: ON_WINDOWS && 'script de bash del VPS' }, () => {
  const w = world();
  w.publish('two\n', 'two');
  const r = w.run('main', { STUB_HEALTH_EXIT: '1', FS_WAIT_TRIES: '2', FS_WAIT_SLEEP: '0' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /EL MOTOR NO RESPONDE/);
  assert.match(r.stderr, /--rollback/);
  rmSync(w.root, { recursive: true, force: true });
});
