// Pinned Baileys 6.7.24: WhatsApp now delivers contact statuses as a
// top-level <status> stanza instead of <message from="status@broadcast">
// (gradual server-side rollout since 2026-09 — WhiskeySockets/Baileys#2858,
// #2903). Stock 6.7.24 has no handler for that tag, so:
//   1. the stanza is never acked → ~50 minutes later the server ends the
//      stream with <stream:error><ack class="status"/></stream:error> and,
//      until that ack arrives, it withholds every new inbound message;
//   2. the payload never reaches messages.upsert → statusStore.ingest never
//      runs → the SW page stays at "0 status" on a perfectly live session.
//
// This patch adds three things to lib/Socket/messages-recv.js:
//   - handleStatus: ack <status> first (plain, no error code — a NACK keeps
//     the stanza pending and the server keeps demanding it, #2779), then feed
//     encrypted status@broadcast payloads through the regular handleMessage
//     pipeline (decrypt → receipt → messages.upsert) so the SW cache fills;
//   - ['status', handleStatus] in the offline node processor map, so offline
//     redeliveries after a reconnect are decoded and acked too;
//   - ws.on('CB:status', …) so live stanzas actually reach the handler.
// Group/newsletter statuses are transport-acked only: this panel does not
// display them and upserting them would pollute chat history.
//
// Idempotent: safe to run on every install. Fails loudly if the pinned
// Baileys source no longer matches, instead of silently leaving it broken.
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const pkg = require('@whiskeysockets/baileys/package.json')
if (pkg.version !== '6.7.24') {
  throw new Error(`Baileys ${pkg.version} !== 6.7.24: review patch-status-stanza.mjs anchors`)
}
const main = require.resolve('@whiskeysockets/baileys')
const file = new URL('./Socket/messages-recv.js', `file://${main}`)

const DEF = `    // [WA-STATUS-PATCH] WhatsApp now delivers some contacts' statuses as a
    // top-level <status> stanza instead of <message from="status@broadcast">
    // (gradual rollout since 2026-09 — WhiskeySockets/Baileys#2858, #2903).
    // Without a handler for this tag nothing is ever acked: ~50 minutes later
    // the server ends the stream with <stream:error><ack class="status"/>
    // </stream:error> and, until that ack arrives, it also withholds every new
    // inbound message. Ack first — plain, no error code, because a NACK keeps
    // the stanza pending and the server keeps demanding it (#2779) — then feed
    // encrypted status@broadcast payloads through handleMessage so they
    // decrypt, send their receipt and reach messages.upsert, which is the
    // event the SW cache (statusStore) ingests. Group/newsletter statuses are
    // transport-acked only: this panel does not display them and upserting
    // them would pollute chat history.
    const handleStatus = async (node) => {
        try {
            await sendMessageAck(node);
        }
        catch (error) {
            onUnexpectedError(error, 'acking status stanza');
        }
        try {
            if (isJidStatusBroadcast(node.attrs.from) &&
                (getBinaryNodeChild(node, 'enc') || getBinaryNodeChild(node, 'plaintext'))) {
                await handleMessage(node);
            }
        }
        catch (error) {
            onUnexpectedError(error, 'handling status stanza');
        }
    };`

const A1 = `    /// processes a node with the given function
    /// and adds the task to the existing buffer if we're buffering events
    const processNodeWithBuffer = async (node, identifier, exec) => {`
const A2old = `            ['notification', handleNotification]
        ]);`
const A2new = `            ['notification', handleNotification],
            ['status', handleStatus]
        ]);`
const A3old = `    ws.on('CB:notification', async (node) => {
        processNode('notification', node, 'handling notification', handleNotification);
    });`
const A3new = `${A3old}
    ws.on('CB:status', (node) => {
        processNode('status', node, 'handling status stanza', handleStatus);
    });`

function replaceOnce(source, anchor, replacement, what) {
  const hits = source.split(anchor).length - 1
  if (hits !== 1) throw new Error(`Baileys messages-recv.js: ${what} anchor matched ${hits} times (expected 1): review patch-status-stanza.mjs`)
  return source.replace(anchor, replacement)
}

let source = fs.readFileSync(file, 'utf8')
if (!source.includes('WA-STATUS-PATCH')) {
  source = replaceOnce(source, A1, `\n${DEF}\n${A1}`, 'handleStatus definition')
  source = replaceOnce(source, A2old, A2new, 'offline node processor map')
  source = replaceOnce(source, A3old, A3new, 'CB:notification registration')
  fs.writeFileSync(file, source)
}

// Verify the result parses and all three pieces are in place.
for (const marker of ['WA-STATUS-PATCH', "ws.on('CB:status'", "['status', handleStatus]"]) {
  if (!source.includes(marker)) throw new Error(`Baileys status patch incomplete: missing ${marker}`)
}
const check = spawnSync(process.execPath, ['--check', fileURLToPath(file)], { encoding: 'utf8' })
if (check.status !== 0) throw new Error(`patched messages-recv.js failed syntax check:\n${check.stderr}`)
console.log('Baileys status stanza patch verified (CB:status → ack + decode)')
