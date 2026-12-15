import test from 'node:test';
import assert from 'node:assert/strict';
import '../../public/tg/keys.js';

const make = () => {
  let n = 0;
  return globalThis.FsKeys.createKeyState(() => `k${++n}`);
};

test('opening a form makes a fresh key when nothing is pending', () => {
  const ks = make();
  const a = ks.open('pair');
  assert.equal(ks.open('pair') === a, false);
});

test('a request without answer keeps its key across tab and form switches', () => {
  const ks = make();
  ks.open('pair');
  const sent = ks.begin('pair');
  ks.failed('pair'); // network error
  assert.equal(ks.isPending('pair'), true);
  ks.open('leg'); // switch to PATA
  assert.equal(ks.open('pair'), sent); // back to PAR / back from ESTADO
  assert.equal(ks.begin('pair'), sent); // the retry carries the same key
});

test('any server answer releases the key', () => {
  const ks = make();
  const sent = ks.begin('close');
  ks.answered('close');
  assert.equal(ks.isPending('close'), false);
  assert.notEqual(ks.key('close'), sent);
  assert.notEqual(ks.open('close'), sent);
});

test('forms are independent', () => {
  const ks = make();
  const p = ks.begin('pair');
  ks.failed('pair');
  ks.open('leg');
  ks.answered('leg');
  assert.equal(ks.key('pair'), p);
  assert.equal(ks.isPending('pair'), true);
});
