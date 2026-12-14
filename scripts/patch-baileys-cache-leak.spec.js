'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { applyCacheLeakPatch, TRANSFORMS } = require('./patch-baileys-cache-leak');

function fakeBaileys(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-cache-leak-'));
  for (const { file } of TRANSFORMS) {
    const sites = TRANSFORMS.filter(t => t.file === file).map(t => t.find);
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), overrides[path.basename(file)] ?? `before\n${sites.join('\n')}\nafter\n`);
  }
  return dir;
}

const FILES = [...new Set(TRANSFORMS.map(t => t.file))];
const readAll = dir => FILES.map(file => fs.readFileSync(path.join(dir, file), 'utf8'));

test('removes the per-entry timers and closes the signal key cache with the socket', () => {
  const dir = fakeBaileys();
  assert.match(applyCacheLeakPatch(dir).note, /4 files/);
  const [lidMapping, libsignal, authUtils, socket] = readAll(dir);
  for (const source of [lidMapping, libsignal]) {
    assert.doesNotMatch(source, /ttlAutopurge/);
    assert.match(source, /max: 10000,/);
    // Expiry itself is kept; only the timers go.
    assert.match(source, /ttl: 3 \* 24/);
  }
  assert.match(authUtils, /if \(!_cache\) \{\n\s+cache\.close\(\);/);
  // One storage for the module, none per socket.
  assert.equal(authUtils.split('new AsyncLocalStorage()').length - 1, 1);
  assert.match(authUtils, /^const sharedTxStorage = new AsyncLocalStorage\(\);$/m);
  assert.match(socket, /signalRepository\.close\?\.\(\);[\s\S]*config\.auth\.keys\.close\?\.\(\);/);
});

test('is idempotent — a second run does not double-patch', () => {
  const dir = fakeBaileys();
  applyCacheLeakPatch(dir);
  const once = readAll(dir);
  assert.equal(applyCacheLeakPatch(dir).skipped, true);
  assert.deepEqual(readAll(dir), once);
});

test('refuses loudly on drift in the last file and leaves every file untouched', () => {
  const dir = fakeBaileys({ 'socket.js': 'const end = somethingElse;\n' });
  const before = readAll(dir);
  assert.throws(() => applyCacheLeakPatch(dir), /socket\.js, found 0/);
  assert.deepEqual(readAll(dir), before);
});

test('skips when Baileys is not installed', () => {
  const result = applyCacheLeakPatch(path.join(os.tmpdir(), 'no-baileys-here'));
  assert.equal(result.skipped, true);
});
