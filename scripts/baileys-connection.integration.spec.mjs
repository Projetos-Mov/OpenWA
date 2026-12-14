/**
 * Behaviour of patch-baileys-cache-leak and patch-baileys-offline-status against the INSTALLED
 * Baileys: the patcher specs only prove the text was rewritten.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { WebSocketServer } from 'ws';
import makeWASocket, {
  addTransactionCapability,
  decodeBinaryNode,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';

const require = createRequire(import.meta.url);
require('./patch-baileys-cache-leak.js').applyCacheLeakPatch();
require('./patch-baileys-offline-status.js').applyOfflineStatusPatch();

const noop = () => {};
const logger = { level: 'silent', child: () => logger, trace: noop, debug: noop, info: noop, warn: noop, error: noop };
const settle = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));
const txOptions = { maxCommitRetries: 1, delayBetweenTriesMs: 1 };

/** The handshake never runs, so outgoing frames are plain: [intro][3-byte length][node]. */
async function decodeSent(frame) {
  for (const intro of [0, 4]) {
    const length = (frame[intro] << 16) | (frame[intro + 1] << 8) | frame[intro + 2];
    if (length !== frame.length - intro - 3) continue;
    // The client hello is a frame too, but not a node.
    return decodeBinaryNode(Buffer.from(frame.subarray(intro + 3))).catch(() => undefined);
  }
  return undefined;
}

async function open(t) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => server.on('listening', resolve));
  const frames = [];
  server.on('connection', client => client.on('message', data => frames.push(data)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-connection-'));
  const { state } = await useMultiFileAuthState(dir);
  state.creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test' };
  state.keys = makeCacheableSignalKeyStore(state.keys, logger);
  const sock = makeWASocket({
    auth: state,
    version: [2, 3000, 1],
    logger,
    waWebSocketUrl: `ws://127.0.0.1:${server.address().port}`,
  });
  await sock.waitForSocketOpen();
  t.after(async () => {
    await sock.end(undefined);
    for (const client of server.clients) client.terminate();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sent = async () => (await Promise.all(frames.map(decodeSent))).filter(Boolean);
  return { sock, state, sent };
}

const status = attrs => ({
  tag: 'status',
  attrs: { from: 'status@broadcast', participant: '100000000000000@lid', type: 'media', t: '1700000000', ...attrs },
  content: [],
});

for (const [label, extra] of [
  ['live', {}],
  ['offline', { offline: '1' }],
]) {
  test(`a ${label} <status> stanza is acknowledged once, without an error code`, async t => {
    const { sock, sent } = await open(t);
    sock.ws.emit('CB:status', status({ id: 'ST1', ...extra }));
    await settle();
    const acks = (await sent()).filter(node => node.tag === 'ack');
    assert.equal(acks.length, 1);
    assert.deepEqual(
      { ...acks[0].attrs },
      { id: 'ST1', to: 'status@broadcast', class: 'status', participant: '100000000000000@lid', type: 'media' },
    );
  });
}

test('a socket that ended leaves nothing behind on later async resources', async t => {
  const cost = () => {
    const timer = setTimeout(noop, 1);
    clearTimeout(timer);
    return Object.getOwnPropertySymbols(timer).length;
  };
  const cycle = async () => {
    const { sock, state } = await open(t);
    const keys = addTransactionCapability(state.keys, logger, txOptions);
    await keys.transaction(() => keys.set({ 'lid-mapping': { a: 'b' } }), 'x');
    await sock.end(undefined);
  };
  await cycle();
  const before = cost();
  for (let i = 0; i < 5; i++) await cycle();
  assert.equal(cost(), before);
});

test('transactions of different stores stay isolated, and roll back', async () => {
  const store = () => {
    const data = {};
    return {
      data,
      get: async (type, ids) => Object.fromEntries(ids.map(id => [id, data[`${type}.${id}`]])),
      set: async changes => {
        for (const type in changes) for (const id in changes[type]) data[`${type}.${id}`] = changes[type][id];
      },
    };
  };
  const [a, b] = [store(), store()];
  const keysA = addTransactionCapability(a, logger, txOptions);
  const keysB = addTransactionCapability(b, logger, txOptions);

  await keysA.transaction(async () => {
    assert.equal(keysA.isInTransaction(), true);
    assert.equal(keysB.isInTransaction(), false);
    await keysA.set({ session: { one: 'A' } });
    assert.deepEqual(a.data, {}); // not committed yet
    await keysB.transaction(async () => {
      assert.equal(keysA.isInTransaction(), true);
      await keysB.set({ session: { one: 'B' } });
    }, 'k');
    assert.deepEqual(b.data, { 'session.one': 'B' });
    assert.deepEqual(await keysA.get('session', ['one']), { one: 'A' });
  }, 'k');
  assert.deepEqual(a.data, { 'session.one': 'A' });

  await assert.rejects(
    keysA.transaction(async () => {
      await keysA.set({ session: { one: 'lost' } });
      throw new Error('boom');
    }, 'k'),
  );
  assert.deepEqual(a.data, { 'session.one': 'A' });
  assert.equal(keysA.isInTransaction(), false);
});
