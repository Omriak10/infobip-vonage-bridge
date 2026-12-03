'use strict';
// Shared plumbing: configuration, sealed secrets, connections (one per migrating customer), bridge API keys,
// Infobip-style errors and statuses, Vonage HTTP clients, the message registry and the webhook forwarder.
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const state = require('./state');

const BASE = (process.env.PUBLIC_BASE || 'http://localhost:' + (process.env.PORT || 8080)).replace(/\/$/, '');
const API = process.env.VONAGE_API_BASE || 'https://api.nexmo.com';
const REST = process.env.VONAGE_REST_BASE || 'https://rest.nexmo.com';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- sealed secrets (AES-256-GCM with env STATE_KEY) ----------
const STATE_KEY = /^[0-9a-f]{64}$/i.test(process.env.STATE_KEY || '') ? Buffer.from(process.env.STATE_KEY, 'hex') : null;
const seal = (v) => { if (!STATE_KEY || v == null || v === '') return v; const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', STATE_KEY, iv), ct = Buffer.concat([c.update(String(v), 'utf8'), c.final()]); return 'enc:v1:' + [iv, c.getAuthTag(), ct].map((x) => x.toString('base64')).join(':'); };
const unseal = (v) => { if (typeof v !== 'string' || !v.startsWith('enc:v1:')) return v; if (!STATE_KEY) throw new Error('A stored secret cannot be read: STATE_KEY is missing from the deployment'); const [iv, tag, ct] = v.slice(7).split(':').map((x) => Buffer.from(x, 'base64')); const d = crypto.createDecipheriv('aes-256-gcm', STATE_KEY, iv); d.setAuthTag(tag); return Buffer.concat([d.update(ct), d.final()]).toString('utf8'); };
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const rid = (n = 16) => crypto.randomBytes(n).toString('hex');
const digits = (s) => String(s == null ? '' : s).replace(/\D/g, '');

// ---------- Infobip-shaped errors ----------
class IbError extends Error {
  constructor(http, messageId, text, extra) { super(text); this.http = http; this.messageId = messageId; this.extra = extra || null; }
}
// second argument: a map of field -> [messages] (older endpoints), or { validationErrors } / { violations } passed through as they are
const bad = (text, v) => new IbError(400, 'BAD_REQUEST', text || 'Bad request', !v ? null : (v.validationErrors || v.violations) ? v : { validationErrors: v, violations: Object.entries(v).map(([property, m]) => ({ property, violation: [].concat(m).join(', ') })) });
const notFound = (text) => new IbError(404, 'NOT_FOUND', text || 'Not found');
const notSupported = (text) => new IbError(501, 'NOT_IMPLEMENTED', text);
function sendError(res, e) {
  if (!(e instanceof IbError)) { log('[error]', e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e); e = new IbError(500, 'GENERAL_ERROR', 'Something went wrong. Please contact support.'); }
  // Newer Infobip endpoints (v3 and up) answer errors in the unified shape; older ones keep requestError.
  if (res.locals && res.locals.unified) return res.status(e.http).json({ errorCode: 'E' + e.http, description: e.message, action: e.http === 401 ? 'Check the API key sent in the Authorization header.' : e.http === 400 ? 'Check the syntax, violations and adjust the request.' : 'Check the request and try again.', violations: (e.extra && e.extra.violations) || [], resources: [] });
  const se = { messageId: e.messageId, text: e.message }; if (e.extra) Object.assign(se, e.extra);
  res.status(e.http).json({ requestError: { serviceException: se } });
}
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => sendError(res, e));

// ---------- Infobip statuses ----------
const ST = {
  PENDING_ACCEPTED: { groupId: 1, groupName: 'PENDING', id: 26, name: 'PENDING_ACCEPTED', description: 'Message sent to next instance' },
  PENDING_ENROUTE: { groupId: 1, groupName: 'PENDING', id: 7, name: 'PENDING_ENROUTE', description: 'Message sent to next instance' },
  PENDING_WAITING_DELIVERY: { groupId: 1, groupName: 'PENDING', id: 3, name: 'PENDING_WAITING_DELIVERY', description: 'Message sent, waiting for delivery report' },
  DELIVERED_TO_OPERATOR: { groupId: 3, groupName: 'DELIVERED', id: 2, name: 'DELIVERED_TO_OPERATOR', description: 'Message delivered to operator' },
  DELIVERED_TO_HANDSET: { groupId: 3, groupName: 'DELIVERED', id: 5, name: 'DELIVERED_TO_HANDSET', description: 'Message delivered to handset' },
  UNDELIVERABLE_REJECTED_OPERATOR: { groupId: 2, groupName: 'UNDELIVERABLE', id: 4, name: 'UNDELIVERABLE_REJECTED_OPERATOR', description: 'Message rejected by operator' },
  UNDELIVERABLE_NOT_DELIVERED: { groupId: 2, groupName: 'UNDELIVERABLE', id: 9, name: 'UNDELIVERABLE_NOT_DELIVERED', description: 'Message sent not delivered' },
  EXPIRED_EXPIRED: { groupId: 4, groupName: 'EXPIRED', id: 15, name: 'EXPIRED_EXPIRED', description: 'Message expired' },
  REJECTED_NETWORK: { groupId: 5, groupName: 'REJECTED', id: 6, name: 'REJECTED_NETWORK', description: 'Network is forbidden' },
  REJECTED_PREFIX_MISSING: { groupId: 5, groupName: 'REJECTED', id: 8, name: 'REJECTED_PREFIX_MISSING', description: 'Number prefix missing' },
  REJECTED_DESTINATION: { groupId: 5, groupName: 'REJECTED', id: 52, name: 'REJECTED_DESTINATION', description: 'Invalid destination address' },
  REJECTED_DESTINATION_BLOCKLISTED: { groupId: 5, groupName: 'REJECTED', id: 14, name: 'REJECTED_DESTINATION_BLOCKLISTED', description: 'Destination blocklisted' },
  REJECTED_DND: { groupId: 5, groupName: 'REJECTED', id: 10, name: 'REJECTED_DND', description: 'Recipient is on Do Not Disturb' },
  REJECTED_NOT_ENOUGH_CREDITS: { groupId: 5, groupName: 'REJECTED', id: 12, name: 'REJECTED_NOT_ENOUGH_CREDITS', description: 'Not enough credits' },
  REJECTED_SENDER: { groupId: 5, groupName: 'REJECTED', id: 13, name: 'REJECTED_SENDER', description: 'By Sender' },
  REJECTED_SOURCE: { groupId: 5, groupName: 'REJECTED', id: 11, name: 'REJECTED_SOURCE', description: 'Invalid Source address' },
  REJECTED_INVALID_DESTINATION: { groupId: 5, groupName: 'REJECTED', id: 52, name: 'REJECTED_INVALID_DESTINATION', description: 'Invalid destination address' },
  REJECTED_ROUTE_NOT_AVAILABLE: { groupId: 5, groupName: 'REJECTED', id: 19, name: 'REJECTED_ROUTE_NOT_AVAILABLE', description: 'Route not available' },
  REJECTED_FLOODING_FILTER: { groupId: 5, groupName: 'REJECTED', id: 20, name: 'REJECTED_FLOODING_FILTER', description: 'Message rejected due to flooding filter' },
  REJECTED_SYSTEM_ERROR: { groupId: 5, groupName: 'REJECTED', id: 21, name: 'REJECTED_SYSTEM_ERROR', description: 'System error' },
  PAUSED: { groupId: 1, groupName: 'PENDING', id: 73, name: 'PENDING_PROCESSING', description: 'Message is scheduled' },
};
const ER = {
  NO_ERROR: { groupId: 0, groupName: 'OK', id: 0, name: 'NO_ERROR', description: 'No Error', permanent: false },
  UNKNOWN_SUBSCRIBER: { groupId: 1, groupName: 'HANDSET_ERRORS', id: 1, name: 'EC_UNKNOWN_SUBSCRIBER', description: 'Unknown Subscriber', permanent: true },
  ABSENT_SUBSCRIBER: { groupId: 1, groupName: 'HANDSET_ERRORS', id: 27, name: 'EC_ABSENT_SUBSCRIBER', description: 'Absent Subscriber', permanent: false },
  CALL_BARRED: { groupId: 1, groupName: 'HANDSET_ERRORS', id: 13, name: 'EC_CALL_BARRED', description: 'Call Barred', permanent: true },
  ILLEGAL_SUBSCRIBER: { groupId: 1, groupName: 'HANDSET_ERRORS', id: 9, name: 'EC_ILLEGAL_SUBSCRIBER', description: 'Illegal Subscriber', permanent: true },
  SYSTEM_FAILURE: { groupId: 3, groupName: 'OPERATOR_ERRORS', id: 34, name: 'EC_SYSTEM_FAILURE', description: 'System Failure', permanent: false },
  MESSAGE_EXPIRED: { groupId: 1, groupName: 'HANDSET_ERRORS', id: 4096, name: 'EC_INVALID_PDU_FORMAT', description: 'Message validity period expired', permanent: false },
  UNSPECIFIED: { groupId: 2, groupName: 'USER_ERRORS', id: 255, name: 'EC_UNSPECIFIED_SUBSCRIBER', description: 'Unspecified error', permanent: false },
  ANTI_SPAM: { groupId: 2, groupName: 'USER_ERRORS', id: 2049, name: 'EC_SM_DF_SPAM_REJECTED', description: 'Rejected by anti-spam filter', permanent: true },
};
// Infobip date format: 2019-11-09T16:00:00.000+0000
const ibDate = (d) => { const x = d ? new Date(d) : new Date(); return isNaN(x) ? ibDate() : x.toISOString().replace('Z', '+0000'); };

// ---------- connections (one per migrating customer) ----------
const CONNS = 'conns', KEYS = 'bridgekeys';
const connCache = new Map(); // id -> { at, c }
async function getConn(id) { const h = connCache.get(id); if (h && Date.now() - h.at < 15000) return h.c; const c = await state.hget(CONNS, id); connCache.set(id, { at: Date.now(), c }); return c; }
async function saveConn(c) { c.updatedAt = Date.now(); await state.hset(CONNS, c.id, c); connCache.set(c.id, { at: Date.now(), c }); return c; }
async function listConns() { return Object.values(await state.hall(CONNS)).sort((a, b) => a.createdAt - b.createdAt); }
async function deleteConn(id) { const all = await state.hall(KEYS); const mine = Object.keys(all).filter((k) => all[k].conn === id); if (mine.length) await state.hdel(KEYS, mine); await state.hdel(CONNS, id); connCache.delete(id); }
function pubConn(c) { // what the console may see: never a secret or private key
  return { id: c.id, name: c.name, createdAt: c.createdAt, apiKey: c.vonage.apiKey, appId: c.vonage.appId || '', ownApp: !!c.vonage.ownApp, hasSecret: !!c.vonage.apiSecret, hasPrivateKey: !!c.vonage.privateKey,
    senders: c.senders || {}, forward: c.forward || {}, options: c.options || {}, hooks: hookUrls(c) };
}
const hookUrls = (c) => { const b = `${BASE}/hooks/${c.id}/${c.hookSecret}`; return { messagesInbound: b + '/messages/inbound', messagesStatus: b + '/messages/status', smsInbound: b + '/sms/inbound', smsDlr: b + '/sms/dlr', voiceAnswer: b + '/voice/answer', voiceEvent: b + '/voice/event' }; };

// bridge keys: what the customer puts in "Authorization: App <key>"
async function issueKey(connId, label) { const key = 'ibv' + rid(30); const id = rid(6); await state.hset(KEYS, sha(key), { id, conn: connId, label: String(label || '').slice(0, 60), createdAt: Date.now(), tail: key.slice(-4) }); return { id, key }; }
async function listKeys(connId) { const all = await state.hall(KEYS); return Object.values(all).filter((k) => k.conn === connId).map((k) => ({ id: k.id, label: k.label, createdAt: k.createdAt, tail: k.tail, lastUsed: k.lastUsed || null })); }
async function revokeKey(connId, id) { const all = await state.hall(KEYS); const h = Object.keys(all).find((x) => all[x].conn === connId && all[x].id === id); if (h) await state.hdel(KEYS, h); return !!h; }
const keyCache = new Map();
async function connForKey(key) {
  if (!key) return null; const h = sha(key); let rec = keyCache.get(h);
  if (!rec || Date.now() - rec.at > 30000) { const k = await state.hget(KEYS, h); rec = { at: Date.now(), k }; keyCache.set(h, rec); if (k && (!k.lastUsed || Date.now() - k.lastUsed > 3600e3)) { k.lastUsed = Date.now(); state.hset(KEYS, h, k).catch(() => {}); } }
  return rec.k ? getConn(rec.k.conn) : null;
}
// Infobip accepts: "App <key>", "Basic base64(user:pass)", "IBSSO <token>", "Bearer <token>". Here every scheme carries a bridge key
// (for Basic the key may be the username or the password), so existing client code keeps its auth style.
function keyFromRequest(req) {
  const a = String(req.headers.authorization || ''); const m = a.match(/^(App|IBSSO|Bearer|Basic)\s+(.+)$/i);
  if (!m) return req.query.password ? String(req.query.password) : req.query.api_key ? String(req.query.api_key) : null; // /sms/1/text/query sends username+password in the query
  if (m[1].toLowerCase() !== 'basic') return m[2].trim();
  try { const [u, ...p] = Buffer.from(m[2].trim(), 'base64').toString('utf8').split(':'); const pw = p.join(':'); return /^ibv[0-9a-f]{60}$/.test(pw) ? pw : u; } catch (e) { return null; }
}
const perKey = new Map();
async function authMw(req, res, next) {
  try {
    const key = keyFromRequest(req); const c = await connForKey(key);
    if (!c) throw new IbError(401, 'UNAUTHORIZED', 'Invalid login details');
    const now = Date.now(); const b = perKey.get(c.id) || { t: now, n: 0 }; if (now - b.t > 1000) { b.t = now; b.n = 0; } b.n++; perKey.set(c.id, b);
    if (b.n > (Number(process.env.MAX_RPS) || 60)) throw new IbError(429, 'TOO_MANY_REQUESTS', 'Too many requests');
    req.conn = c; req.dry = /^(1|true|yes)$/i.test(String(req.headers['x-bridge-dry-run'] || req.query.bridgeDryRun || '')); next();
  } catch (e) { sendError(res, e); }
}

// ---------- Vonage HTTP ----------
function appJwt(c, extra) {
  if (!c.vonage.appId || !c.vonage.privateKey) throw new IbError(400, 'BAD_REQUEST', 'This connection has no Vonage application yet, which this request needs. Add one in the bridge console.');
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(Object.assign({ application_id: c.vonage.appId, iat: now, exp: now + 900, jti: crypto.randomUUID() }, extra || {}), unseal(c.vonage.privateKey), { algorithm: 'RS256' });
}
const basicAuth = (c) => 'Basic ' + Buffer.from(c.vonage.apiKey + ':' + unseal(c.vonage.apiSecret)).toString('base64');
// One Vonage call. `auth`: 'jwt' | 'basic' | 'form' (key+secret in a form body, SMS API style). Returns { ok, status, data }.
async function vonage(c, { method = 'POST', url, auth = 'jwt', body, form, query, headers }) {
  const h = Object.assign({ Accept: 'application/json' }, headers || {}); let payload;
  if (auth === 'jwt') h.Authorization = 'Bearer ' + appJwt(c); else if (auth === 'basic') h.Authorization = basicAuth(c);
  if (form) { const p = new URLSearchParams(); if (auth === 'form') { p.set('api_key', c.vonage.apiKey); p.set('api_secret', unseal(c.vonage.apiSecret)); } for (const [k, v] of Object.entries(form)) if (v != null && v !== '') p.set(k, String(v)); payload = p; h['Content-Type'] = 'application/x-www-form-urlencoded'; }
  else if (body !== undefined) { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  if (query) { const q = new URLSearchParams(); if (auth === 'query') { q.set('api_key', c.vonage.apiKey); q.set('api_secret', unseal(c.vonage.apiSecret)); } for (const [k, v] of Object.entries(query)) if (v != null && v !== '') q.set(k, String(v)); url += (url.includes('?') ? '&' : '?') + q.toString(); }
  const r = await fetch(url, { method, headers: h, body: payload, signal: AbortSignal.timeout(20000) });
  const txt = await r.text(); let data = null; try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = { raw: txt.slice(0, 500) }; }
  return { ok: r.ok, status: r.status, data };
}
// A request the customer asked to see instead of sending (X-Bridge-Dry-Run: true).
const dryView = (reqs) => ({ bridge: 'dry-run', note: 'Nothing was sent. These are the Vonage requests this call translates to.', vonageRequests: reqs });

// ---------- message registry: Infobip messageId <-> Vonage id, plus what to do when a status arrives ----------
const day = (t) => new Date(t || Date.now()).toISOString().slice(0, 10).replace(/-/g, '');
const lastDays = (n) => Array.from({ length: n }, (_, i) => day(Date.now() - i * 86400000));
async function regPut(c, rec) { // rec: { id (Infobip messageId), vid (Vonage id), channel, to, from, bulkId, notifyUrl, callbackData, sentAt, ... }
  const d = day(); rec.day = d; rec.conn = c.id;
  await state.hset(`m:${c.id}:${d}`, rec.id, rec);
  for (const v of [].concat(rec.vid || [], rec.vids || [])) await state.hset(`v:${d}`, v, { conn: c.id, id: rec.id, day: d });
  return rec;
}
async function regByVonage(vid) { for (const d of lastDays(8)) { const p = await state.hget(`v:${d}`, vid); if (p) { const rec = await state.hget(`m:${p.conn}:${p.day}`, p.id); if (rec) return rec; } } return null; }
async function regGet(c, id) { for (const d of lastDays(8)) { const r = await state.hget(`m:${c.id}:${d}`, id); if (r) return r; } return null; }
async function regSave(rec) { await state.hset(`m:${rec.conn}:${rec.day}`, rec.id, rec); }
async function regDay(c, d) { return Object.values(await state.hall(`m:${c.id}:${d}`)); }
async function regRecent(c, days = 2) { let out = []; for (const d of lastDays(days)) out = out.concat(await regDay(c, d)); return out; }
async function regSweep() { // drop registries older than 10 days
  try { const ids = (await listConns()).map((c) => c.id); for (let i = 10; i < 16; i++) { const d = day(Date.now() - i * 86400000); await state.del(`v:${d}`); for (const id of ids) { await state.del(`m:${id}:${d}`); await state.del(`rep:${id}:${d}`); } } } catch (e) { log('[sweep]', e.message); }
}

// ---------- forwarding to the customer's own webhook, with retries and a short activity log ----------
async function activity(c, entry) { try { await state.lpush(`act:${c.id}`, Object.assign({ at: Date.now() }, entry)); if (Math.random() < 0.05) await state.ltrimLast(`act:${c.id}`, 200); } catch (e) {} }
async function forward(c, url, payload, kind, contentType, extraHeaders) {
  if (!url) return false;
  if (!/^https?:\/\//i.test(url)) { await activity(c, { kind, dir: 'out', ok: false, note: 'bad webhook address' }); return false; }
  const xml = /xml/i.test(contentType || '');
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: Object.assign({ 'Content-Type': xml ? 'application/xml' : 'application/json', 'User-Agent': 'Infobip-compatible bridge on Vonage' }, extraHeaders || {}), body: xml ? toXml(payload) : JSON.stringify(payload), signal: AbortSignal.timeout(10000) });
      if (r.status < 500) { await activity(c, { kind, dir: 'out', ok: r.status < 400, note: 'webhook ' + r.status, url: url.slice(0, 80) }); return r.status < 400; }
    } catch (e) { if (i === 3) await activity(c, { kind, dir: 'out', ok: false, note: 'webhook unreachable: ' + String(e.message).slice(0, 60), url: url.slice(0, 80) }); }
    await new Promise((r) => setTimeout(r, [1000, 5000, 20000][i] || 0));
  }
  return false;
}
function toXml(o, name = 'reportResponse') { const esc = (s) => String(s).replace(/[<>&]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[ch])); const w = (k, v) => v == null ? '' : Array.isArray(v) ? `<${k}>${v.map((x) => w('result', x)).join('')}</${k}>` : typeof v === 'object' ? `<${k}>${Object.entries(v).map(([a, b]) => w(a, b)).join('')}</${k}>` : `<${k}>${esc(v)}</${k}>`; return '<?xml version="1.0" encoding="UTF-8"?>' + w(name, o); }
// reports the customer can pull (GET .../reports returns each report once, like Infobip)
async function repPut(c, family, report) { await state.lpush(`rep:${c.id}:${family}`, report); }
async function repTake(c, family, limit, filter) {
  const all = await state.lrange(`rep:${c.id}:${family}`); const take = [], keep = [];
  for (const r of all) { if (take.length < limit && (!filter || filter(r))) take.push(r); else keep.push(r); }
  if (take.length) { await state.del(`rep:${c.id}:${family}`); for (const r of keep.slice(-2000)) await state.lpush(`rep:${c.id}:${family}`, r); }
  return take;
}

// ---------- scheduler: Infobip sendAt / delivery time windows, which Vonage has no field for ----------
const timers = new Map();
async function schedPut(c, job) { // job: { id, at, kind, payload, bulkId, status }
  job.conn = c.id; await state.hset('sched', job.id, job); arm(job); return job;
}
function arm(job) { clearTimeout(timers.get(job.id)); if (job.status && job.status !== 'PENDING') return; const ms = Math.max(0, job.at - Date.now()); if (ms > 2147000000) return; timers.set(job.id, setTimeout(() => fire(job.id), ms)); }
const runners = {};
async function fire(id) {
  const job = await state.hget('sched', id); if (!job || (job.status && job.status !== 'PENDING')) return;
  if (job.at - Date.now() > 1500) return arm(job); // was rescheduled
  await state.hdel('sched', id); timers.delete(id);
  try { const c = await getConn(job.conn); if (c && runners[job.kind]) await runners[job.kind](c, job); } catch (e) { log('[sched] job failed', id, e.message); }
}
async function schedBoot() { const all = await state.hall('sched'); for (const j of Object.values(all)) arm(j); const n = Object.keys(all).length; if (n) log('[sched] re-armed', n, 'scheduled jobs'); setInterval(async () => { const a = await state.hall('sched').catch(() => ({})); for (const j of Object.values(a)) if (!timers.has(j.id)) arm(j); }, 6 * 3600e3).unref(); }
async function schedByBulk(c, bulkId) { return Object.values(await state.hall('sched')).filter((j) => j.conn === c.id && j.bulkId === bulkId); }
async function schedSave(job) { await state.hset('sched', job.id, job); arm(job); }

// ---------- feature registry: every Infobip endpoint this bridge answers, for the docs page ----------
const FEATURES = [];
const feature = (f) => { FEATURES.push(f); return f; };

module.exports = { state, BASE, API, REST, log, seal, unseal, sha, rid, digits, IbError, bad, notFound, notSupported, sendError, wrap, ST, ER, ibDate,
  getConn, saveConn, listConns, deleteConn, pubConn, hookUrls, issueKey, listKeys, revokeKey, authMw, appJwt, vonage, dryView,
  regPut, regByVonage, regGet, regSave, regDay, regRecent, regSweep, activity, forward, repPut, repTake,
  schedPut, schedBoot, schedByBulk, schedSave, runners, FEATURES, feature, hasStateKey: !!STATE_KEY };
