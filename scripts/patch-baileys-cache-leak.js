/**
 * Stop Baileys from pinning a dead connection's caches in memory.
 *
 * Every reconnect builds a fresh socket with its own caches and drops the old one. Two things kept
 * the old ones reachable, so a gateway with many reconnects grew until V8 hit its heap limit:
 *
 *   1. `LIDMappingStore.mappingCache` and `migratedSessionCache` are LRUCaches with a 3-day TTL and
 *      `ttlAutopurge`, i.e. one 3-day timer PER ENTRY, each holding the whole cache. `close()` does
 *      clear them, but an app-state sync queues one `storeLIDPNMappings` per contact, and whatever
 *      is still queued when the socket closes writes to the cache AFTER that clear. Nothing clears
 *      it again, so those entries stay for three days. Replacing autopurge with a size bound removes
 *      the timers: expiry is still enforced on read, and an abandoned cache is simply collected.
 *      An evicted mapping is re-read from the auth store.
 *   2. `makeCacheableSignalKeyStore` creates a NodeCache whose sweep interval nobody stops, which
 *      keeps the cache alive forever. The store now exposes `close()` and the socket calls it from
 *      `end()`. The interval must keep running while the connection lives — it is what evicts
 *      expired signal keys — so it cannot just be disabled.
 *
 * Exact and all-or-nothing, matching the sibling patchers: an unknown shape fails before anything is
 * written. Remove this once upstream fixes both.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');

/** Entries per connection. Far above the largest batch Baileys resolves in one call. */
const MAX_ENTRIES = 10000;

const lru = indent =>
  ['ttl: 3 * 24 * 60 * 60 * 1000, // 7 days', 'ttlAutopurge: true,', 'updateAgeOnGet: true']
    .map(line => indent + line)
    .join('\n');
const bound = source => source.replace('ttlAutopurge: true,', `max: ${MAX_ENTRIES}, // OpenWA: no per-entry timers`);

const LID_FIND = lru(' '.repeat(12));
const SESSION_FIND = lru(' '.repeat(8));

const STORE_FIND = `        async clear() {
            await cache.flushAll();
            await store.clear?.();
        }
    };
}`;
const STORE_REPLACE = `        async clear() {
            await cache.flushAll();
            await store.clear?.();
        },
        // OpenWA: stop the sweep interval of a cache created here, so it can be collected
        close() {
            if (!_cache) {
                cache.close();
            }
        }
    };
}`;

const END_FIND = `        signalRepository.close?.();
`;
const END_REPLACE = `        signalRepository.close?.();
        // OpenWA: release this connection's signal key cache
        config.auth.keys.close?.();
`;

const TRANSFORMS = [
  { file: path.join('lib', 'Signal', 'lid-mapping.js'), find: LID_FIND, replace: bound(LID_FIND) },
  { file: path.join('lib', 'Signal', 'libsignal.js'), find: SESSION_FIND, replace: bound(SESSION_FIND) },
  { file: path.join('lib', 'Utils', 'auth-utils.js'), find: STORE_FIND, replace: STORE_REPLACE },
  { file: path.join('lib', 'Socket', 'socket.js'), find: END_FIND, replace: END_REPLACE },
];

/** Apply every transform. Returns {skipped, reason} or {note}; throws before writing on drift. */
function applyCacheLeakPatch(baileysDir = DEFAULT_BAILEYS) {
  if (!fs.existsSync(baileysDir)) {
    return { skipped: true, reason: 'Baileys is not installed — nothing to patch' };
  }
  const writes = [];
  for (const { file, find, replace } of TRANSFORMS) {
    const target = path.join(baileysDir, file);
    if (!fs.existsSync(target)) {
      throw new Error(`${file} not found — the upstream layout changed; re-check the cache leak`);
    }
    const source = fs.readFileSync(target, 'utf8');
    // Checked first: END_REPLACE contains END_FIND, so the find alone would match a patched file.
    if (source.includes(replace)) continue;
    const occurrences = source.split(find).length - 1;
    if (occurrences !== 1) {
      throw new Error(
        `expected exactly 1 patch site in ${file}, found ${occurrences} — ` +
          'the upstream shape changed; re-check whether the caches still leak before removing this patcher',
      );
    }
    writes.push([target, source.replace(find, () => replace)]);
  }
  if (!writes.length) {
    return { skipped: true, reason: 'already patched' };
  }
  for (const [target, content] of writes) fs.writeFileSync(target, content, 'utf8');
  return { note: `released dead connections' caches (${writes.length} files)` };
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyCacheLeakPatch();
    console.log(`patch-baileys-cache-leak: ${result.skipped ? `skipped — ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-baileys-cache-leak: skipped — ${error.message}`);
      return;
    }
    console.error(`patch-baileys-cache-leak: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run();

module.exports = { applyCacheLeakPatch, TRANSFORMS };
