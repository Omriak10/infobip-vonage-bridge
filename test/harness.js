'use strict';
// Local test harness: boots the bridge in-process with memory-only state and one connection, then lets a test
// file call it like an Infobip client would. Credentials come from env (or, on the author's machine, local files);
// nothing is printed. Dry-run mode is used unless a test says otherwise, so nothing is sent or charged.
const fs = require('fs'), path = require('path'), http = require('http');
process.env.STATE_FILE = 'off'; process.env.BRIDGE_QUIET = '1'; process.env.PORT = process.env.PORT || '8797';
process.env.PUBLIC_BASE = process.env.PUBLIC_BASE || 'http://localhost:' + process.env.PORT; process.env.ADMIN_PASS = 'local-test';
process.env.STATE_KEY = require('crypto').randomBytes(32).toString('hex');
function creds() {
  if (process.env.VONAGE_API_KEY) return { apiKey: process.env.VONAGE_API_KEY, apiSecret: process.env.VONAGE_API_SECRET, appId: process.env.VONAGE_APP_ID, privateKey: process.env.VONAGE_PRIVATE_KEY_FILE ? fs.readFileSync(process.env.VONAGE_PRIVATE_KEY_FILE, 'utf8') : '' };
  const f = process.env.BRIDGE_TEST_CREDS; if (f && fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  return { apiKey: 'abcd1234', apiSecret: 'not-a-real-secret', appId: '00000000-0000-0000-0000-000000000000', privateKey: require('crypto').generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}
async function boot(senders) {
  const origLog = console.log; console.log = () => {}; require('../index.js'); console.log = origLog;
  const core = require('../lib/core'); const cr = creds();
  const c = { id: 'c' + core.rid(5), name: 'test', createdAt: Date.now(), hookSecret: core.rid(12), vonage: { apiKey: cr.apiKey, apiSecret: core.seal(cr.apiSecret), appId: cr.appId, privateKey: core.seal(cr.privateKey), ownApp: true }, senders: senders || {}, forward: {}, options: {} };
  await core.saveConn(c); const k = await core.issueKey(c.id, 'test'); await new Promise((r) => setTimeout(r, 400));
  const base = 'http://localhost:' + process.env.PORT;
  const call = async (method, p, body, o = {}) => { const h = { Authorization: 'App ' + k.key }; if (body !== undefined) h['Content-Type'] = 'application/json'; if (o.dry !== false) h['X-Bridge-Dry-Run'] = 'true'; Object.assign(h, o.headers || {});
    const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { j = t; } return { status: r.status, body: j }; };
  return { core, conn: c, key: k.key, base, call };
}
let pass = 0, fail = 0;
const ok = (name, cond, detail) => { if (cond) pass++; else { fail++; console.log('FAIL', name, detail === undefined ? '' : JSON.stringify(detail).slice(0, 400)); } };
const done = () => { console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); };
// a tiny receiver that plays the customer's webhook endpoint
function receiver(port) { const got = []; const s = http.createServer((req, res) => { let b = ''; req.on('data', (d) => b += d); req.on('end', () => { try { got.push({ path: req.url, headers: req.headers, body: JSON.parse(b) }); } catch (e) { got.push({ path: req.url, headers: req.headers, raw: b }); } res.end('ok'); }); }).listen(port); return { got, url: 'http://localhost:' + port, close: () => s.close() }; }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
module.exports = { boot, ok, done, receiver, wait };
