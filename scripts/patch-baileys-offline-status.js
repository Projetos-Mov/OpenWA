/**
 * Keep a connection alive past 50 minutes and make it receive everything that was waiting for it.
 *
 *   1. WhatsApp now delivers contacts' statuses as a top-level `<status>` stanza. rc13 registers no
 *      handler for it, so it is never acknowledged: about 50 minutes after connecting the server
 *      closes the stream ("Stream Errored (ack)", 500), redelivers the stanza on the next connect,
 *      and holds new messages behind it while the session still reads ready
 *      (WhiskeySockets/Baileys#2858). It is acknowledged and dropped here, not decoded — the same
 *      patch OpenWA shipped upstream for rc14.
 *   2. On connect rc13 asks for ONE batch of 100 pending stanzas. With more than that waiting, the
 *      server holds the rest, live messages included, until the next connection (#2926, #2954).
 *      Keep asking until the `<ib><offline>` end marker, as Baileys 7.2 does.
 *
 * Exact and all-or-nothing, matching the sibling patchers. Retire this when Baileys is upgraded: the
 * released 7.x handles both, and the patcher then fails instead of acknowledging twice.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');
const RECV_PATH = path.join('lib', 'Socket', 'messages-recv.js');
const SOCKET_PATH = path.join('lib', 'Socket', 'socket.js');
const MARKER = 'OpenWA: status ack and offline catch-up';

const MAP_FIND = `    const offlineNodeProcessor = makeOfflineNodeProcessor(new Map([
`;
const MAP_REPLACE = `    // ${MARKER}
    const handleStatus = (node) => sendMessageAck(node);
    const offlineNodeProcessor = makeOfflineNodeProcessor(new Map([
        ['status', handleStatus],
`;

const HANDLER_FIND = `    ws.on('CB:notification', async (node) => {
`;
const HANDLER_REPLACE = `    ws.on('CB:status', async (node) => {
        // processNode acks an ignored JID itself, so a failure there reaches this listener
        await processNode('status', node, 'acking status stanza', handleStatus).catch(error => onUnexpectedError(error, 'acking status stanza'));
    });
${HANDLER_FIND}`;

const FRAME_FIND = `            if (!(frame instanceof Uint8Array)) {
                const msgId = frame.attrs.id;
`;
const FRAME_REPLACE = `            if (!(frame instanceof Uint8Array)) {
                noteOfflineStanza(frame);
                const msgId = frame.attrs.id;
`;

const CLOSE_FIND = `        clearInterval(keepAliveReq);
        clearTimeout(qrTimer);
`;
const CLOSE_REPLACE = `${CLOSE_FIND}        stopOfflineCatchUp();
`;

const PREVIEW_FIND = `    ws.on('CB:ib,,offline_preview', async (node) => {
        logger.info('offline preview received', JSON.stringify(node));
        await sendNode({
            tag: 'ib',
            attrs: {},
            content: [{ tag: 'offline_batch', attrs: { count: '100' } }]
        });
    });
`;
const PREVIEW_REPLACE = `    // ${MARKER}
    let offlineCatchUpActive = false;
    let offlineBatchTimer;
    const stopOfflineCatchUp = () => {
        offlineCatchUpActive = false;
        clearTimeout(offlineBatchTimer);
    };
    // asks for the next batch once the current one stops arriving
    const scheduleOfflineBatch = () => {
        clearTimeout(offlineBatchTimer);
        offlineBatchTimer = setTimeout(() => void requestOfflineBatch(), 100);
    };
    const requestOfflineBatch = async () => {
        if (closed || !offlineCatchUpActive) {
            return;
        }
        try {
            await sendNode({
                tag: 'ib',
                attrs: {},
                content: [{ tag: 'offline_batch', attrs: { count: '100' } }]
            });
        }
        catch (error) {
            logger.warn({ error }, 'failed to request offline batch');
            if (offlineCatchUpActive && !closed && ws.isOpen) {
                scheduleOfflineBatch();
            }
        }
    };
    const noteOfflineStanza = (frame) => {
        if (offlineCatchUpActive && frame.attrs?.offline !== undefined) {
            scheduleOfflineBatch();
        }
    };
    ws.on('CB:ib,,offline_preview', async (node) => {
        logger.info('offline preview received', JSON.stringify(node));
        stopOfflineCatchUp();
        offlineCatchUpActive = true;
        await requestOfflineBatch();
    });
`;

const DONE_FIND = `    ws.on('CB:ib,,offline', (node) => {
`;
const DONE_REPLACE = `${DONE_FIND}        stopOfflineCatchUp();
`;

const FILES = [
  {
    file: RECV_PATH,
    upstream: /['"`]CB:status['"`,]/,
    sites: [
      [MAP_FIND, MAP_REPLACE],
      [HANDLER_FIND, HANDLER_REPLACE],
    ],
  },
  {
    file: SOCKET_PATH,
    upstream: /requestOfflineBatch/,
    sites: [
      [FRAME_FIND, FRAME_REPLACE],
      [CLOSE_FIND, CLOSE_REPLACE],
      [PREVIEW_FIND, PREVIEW_REPLACE],
      [DONE_FIND, DONE_REPLACE],
    ],
  },
];

/** Apply every transform. Returns {skipped, reason} or {note}; throws before writing on drift. */
function applyOfflineStatusPatch(baileysDir = DEFAULT_BAILEYS) {
  if (!fs.existsSync(baileysDir)) {
    return { skipped: true, reason: 'Baileys is not installed — nothing to patch' };
  }
  const writes = [];
  for (const { file, upstream, sites } of FILES) {
    const target = path.join(baileysDir, file);
    let source = fs.readFileSync(target, 'utf8');
    if (source.includes(MARKER)) continue;
    if (upstream.test(source)) {
      throw new Error(`${file} already handles this itself — retire this patcher`);
    }
    for (const [find, replace] of sites) {
      const occurrences = source.split(find).length - 1;
      if (occurrences !== 1) {
        throw new Error(
          `expected exactly 1 site in ${file} for ${JSON.stringify(find.trim().split('\n')[0])}, found ${occurrences} — ` +
            'the upstream shape changed; check how it acknowledges <status> and pages the offline queue',
        );
      }
      source = source.replace(find, () => replace);
    }
    writes.push([target, source]);
  }
  if (!writes.length) {
    return { skipped: true, reason: 'already patched' };
  }
  for (const [target, content] of writes) fs.writeFileSync(target, content, 'utf8');
  return { note: 'acknowledged <status> stanzas and paged the whole offline queue' };
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyOfflineStatusPatch();
    console.log(`patch-baileys-offline-status: ${result.skipped ? `skipped — ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-baileys-offline-status: skipped — ${error.message}`);
      return;
    }
    console.error(`patch-baileys-offline-status: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run();

module.exports = { applyOfflineStatusPatch, FILES };
