'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { applyOfflineStatusPatch, FILES } = require('./patch-baileys-offline-status');

function fakeBaileys(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-offline-status-'));
  fs.mkdirSync(path.join(dir, 'lib', 'Socket'), { recursive: true });
  for (const { file, sites } of FILES) {
    const source = overrides[path.basename(file)] ?? sites.map(([find]) => find).join('\n');
    fs.writeFileSync(path.join(dir, file), source);
  }
  return dir;
}

const readAll = dir => FILES.map(({ file }) => fs.readFileSync(path.join(dir, file), 'utf8'));

// What the patched socket does is covered by baileys-connection.integration.spec.mjs.
test('patches both files once and stands down on a second run', () => {
  const dir = fakeBaileys();
  assert.ok(applyOfflineStatusPatch(dir).note);
  const once = readAll(dir);
  assert.match(once[0], /ws\.on\('CB:status'/);
  assert.match(once[1], /requestOfflineBatch/);
  assert.equal(applyOfflineStatusPatch(dir).skipped, true);
  assert.deepEqual(readAll(dir), once);
});

test('refuses loudly on drift in the last file and leaves every file untouched', () => {
  const dir = fakeBaileys({ 'socket.js': 'const end = somethingElse;\n' });
  const before = readAll(dir);
  assert.throws(() => applyOfflineStatusPatch(dir), /socket\.js .* found 0/);
  assert.deepEqual(readAll(dir), before);
});

test('fails when the library answers <status> itself, so it is never acknowledged twice', () => {
  const dir = fakeBaileys({ 'messages-recv.js': "ws.on('CB:status', handle);\n" });
  assert.throws(() => applyOfflineStatusPatch(dir), /retire this patcher/);
});
