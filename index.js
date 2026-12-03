'use strict';
// Infobip-compatible API on top of Vonage. Customers keep their Infobip request and webhook formats and
// change two things: the base URL (this host) and the API key (a bridge key made in the console).
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const core = require('./lib/core');
const { state, log, wrap, IbError, bad, sendError } = core;

const app = express();
app.disable('x-powered-by');
const PORT = process.env.VCR_PORT || process.env.NERU_APP_PORT || process.env.PORT || 8080;
app.get('/_/health', (req, res) => res.status(200).send('OK'));
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff').set('Referrer-Policy', 'no-referrer').set('X-Frame-Options', 'DENY'); next(); });
app.use(express.json({ limit: '2mb', type: ['application/json', 'application/*+json'] }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use((err, req, res, next) => { if (err && err.type === 'entity.parse.failed') return sendError(res, bad('Request body is not valid JSON')); next(err); });

// ---------- console sign-in ----------
const ADMIN_PASS = process.env.ADMIN_PASS || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const tse = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const sign = (v) => crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('hex');
const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';').map((x) => x.trim().split('=')).filter((x) => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const isAdmin = (req) => { const t = cookies(req).ibb || ''; const [exp, sig] = t.split('.'); return !!exp && Number(exp) > Date.now() && tse(sig || '', sign('s:' + exp)); };
const adminOnly = (req, res, next) => isAdmin(req) ? next() : res.status(401).json({ error: 'Sign in first' });
let strikes = [];
app.post('/admin/api/login', (req, res) => {
  const now = Date.now(); strikes = strikes.filter((t) => now - t < 15 * 60e3);
  if (strikes.length >= 8) return res.status(429).json({ error: 'Too many wrong passwords. Try again in 15 minutes.' });
  if (!ADMIN_PASS || !tse(core.sha(req.body && req.body.password || ''), core.sha(ADMIN_PASS))) { strikes.push(now); return res.status(401).json({ error: 'Wrong password' }); }
  const exp = now + 12 * 3600e3; res.set('Set-Cookie', `ibb=${exp}.${sign('s:' + exp)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${core.BASE.startsWith('https') ? '; Secure' : ''}`); res.json({ ok: true });
});
app.post('/admin/api/logout', (req, res) => { res.set('Set-Cookie', 'ibb=; Path=/; Max-Age=0'); res.json({ ok: true }); });
app.get('/admin/api/me', (req, res) => res.json({ admin: isAdmin(req), base: core.BASE, sealed: core.hasStateKey }));

// ---------- connections ----------
const A = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => { log('[admin]', e.message); res.status(e.http || 400).json({ error: e.message }); });
async function checkAccount(apiKey, apiSecret) {
  const r = await fetch(`${core.REST}/account/get-balance?api_key=${encodeURIComponent(apiKey)}&api_secret=${encodeURIComponent(apiSecret)}`, { signal: AbortSignal.timeout(15000) });
  if (r.status === 401) throw new Error('Vonage did not accept this API key and secret'); const j = await r.json().catch(() => ({}));
  if (!r.ok || j.value == null) throw new Error('Could not verify the Vonage account (' + r.status + ')'); return j;
}
function appBody(name, c) {
  const h = core.hookUrls(c);
  return { name, capabilities: { messages: { version: 'v1', webhooks: { inbound_url: { address: h.messagesInbound, http_method: 'POST' }, status_url: { address: h.messagesStatus, http_method: 'POST' } } },
    voice: { webhooks: { answer_url: { address: h.voiceAnswer, http_method: 'POST' }, event_url: { address: h.voiceEvent, http_method: 'POST' } } } } };
}
app.get('/admin/api/connections', adminOnly, A(async (req, res) => { const list = await core.listConns(); const out = []; for (const c of list) out.push(Object.assign(core.pubConn(c), { keys: await core.listKeys(c.id) })); res.json({ connections: out }); }));
app.post('/admin/api/connections', adminOnly, A(async (req, res) => {
  const b = req.body || {}; const name = String(b.name || '').trim().slice(0, 80); const apiKey = String(b.apiKey || '').trim(); const apiSecret = String(b.apiSecret || '').trim();
  if (!name) throw new Error('Give the connection a name'); if (!/^[a-z0-9]{8}$/i.test(apiKey) || !apiSecret) throw new Error('Enter the Vonage API key (8 characters) and its secret');
  await checkAccount(apiKey, apiSecret);
  const c = { id: 'c' + core.rid(5), name, createdAt: Date.now(), hookSecret: core.rid(12), vonage: { apiKey, apiSecret: core.seal(apiSecret) }, senders: {}, forward: {}, options: {} };
  if (b.appId && b.privateKey) { // use an application the customer already has: its webhooks are left alone
    if (!/BEGIN (RSA )?PRIVATE KEY/.test(b.privateKey)) throw new Error('That does not look like a private key file');
    c.vonage.appId = String(b.appId).trim(); c.vonage.privateKey = core.seal(String(b.privateKey)); c.vonage.ownApp = true;
    const t = await core.vonage(c, { method: 'GET', url: `${core.API}/v2/applications/${c.vonage.appId}`, auth: 'basic' }); if (!t.ok) throw new Error('That application was not found on this Vonage account');
  } else { // make a fresh application whose webhooks point at the bridge
    const r = await core.vonage(c, { url: `${core.API}/v2/applications`, auth: 'basic', body: appBody(`Infobip bridge - ${name}`, c) });
    if (!r.ok) throw new Error('Vonage would not create the application: ' + ((r.data && (r.data.detail || r.data.title)) || r.status));
    c.vonage.appId = r.data.id; c.vonage.privateKey = core.seal(r.data.keys.private_key);
  }
  await core.saveConn(c); const k = await core.issueKey(c.id, 'First key'); log('[admin] connection', c.id, 'for account', apiKey);
  res.json({ connection: core.pubConn(c), key: k.key });
}));
app.post('/admin/api/connections/:id', adminOnly, A(async (req, res) => {
  const c = await core.getConn(req.params.id); if (!c) throw new Error('Connection not found'); const b = req.body || {};
  if (b.name) c.name = String(b.name).slice(0, 80);
  for (const k of ['sms', 'whatsapp', 'rcs', 'voice']) if (b.senders && k in b.senders) (c.senders = c.senders || {})[k] = String(b.senders[k] || '').trim().slice(0, 40);
  for (const k of ['deliveryUrl', 'inboundUrl', 'seenUrl', 'voiceEventUrl', 'registrationUrl']) if (b.forward && k in b.forward) { const v = String(b.forward[k] || '').trim(); if (v && !/^https?:\/\//i.test(v)) throw new Error('Webhook addresses must start with https://'); (c.forward = c.forward || {})[k] = v; }
  if (b.options) {
    const o = b.options, cur = c.options || {}; const list = (v) => [].concat(v || []).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean);
    c.options = Object.assign({}, cur, { smsVia: ['messages', 'sms'].includes(o.smsVia) ? o.smsVia : cur.smsVia, twoFa: ['auto', 'verify', 'exact'].includes(o.twoFa) ? o.twoFa : cur.twoFa, lookup: ['standard', 'advanced'].includes(o.lookup) ? o.lookup : cur.lookup });
    if (o.rcs) c.options.rcs = Object.assign({}, cur.rcs, { brandId: String(o.rcs.brandId || '').trim() || undefined, countries: list(o.rcs.countries).map((x) => x.toUpperCase()), accountManagerEmail: String(o.rcs.accountManagerEmail || '').trim() || undefined });
  }
  await core.saveConn(c); res.json({ connection: core.pubConn(c) });
}));
app.delete('/admin/api/connections/:id', adminOnly, A(async (req, res) => { await core.deleteConn(req.params.id); res.json({ ok: true }); }));
app.post('/admin/api/connections/:id/keys', adminOnly, A(async (req, res) => { const c = await core.getConn(req.params.id); if (!c) throw new Error('Connection not found'); if ((await core.listKeys(c.id)).length >= 20) throw new Error('20 keys is the limit'); res.json(await core.issueKey(c.id, (req.body || {}).label)); }));
app.delete('/admin/api/connections/:id/keys/:kid', adminOnly, A(async (req, res) => res.json({ ok: await core.revokeKey(req.params.id, req.params.kid) })));
app.get('/admin/api/connections/:id/activity', adminOnly, A(async (req, res) => { const c = await core.getConn(req.params.id); if (!c) throw new Error('Connection not found'); res.json({ activity: (await state.lrange(`act:${c.id}`)).slice(-100).reverse() }); }));
// registration requests: the console (or the registration desk, through its status address) reports the outcome
app.get('/admin/api/connections/:id/requests', adminOnly, A(async (req, res) => { const c = await core.getConn(req.params.id); if (!c) throw new Error('Connection not found'); res.json({ requests: (await core.listRequests(c)).sort((a, b) => String(b.requestedDate).localeCompare(a.requestedDate)) }); }));
app.post('/admin/api/connections/:id/requests/:rid', adminOnly, A(async (req, res) => { const c = await core.getConn(req.params.id); if (!c) throw new Error('Connection not found'); const x = await core.setRequestStatus(c, req.params.rid, (req.body || {}).status, (req.body || {}).note); if (!x) throw new Error('Request not found'); res.json({ request: x }); }));
app.get('/admin/api/features', (req, res) => res.json({ features: core.FEATURES }));

// ---------- the Infobip-shaped API ----------
const api = express.Router();
api.use(core.authMw);
const hooks = express.Router({ mergeParams: true });
require('./lib/pipeline')({ app, api, hooks, core });
for (const m of ['sms', 'whatsapp', 'rcs', 'messages', 'voice', 'calls', 'numbers', 'manage', 'verify']) { try { require('./lib/' + m)({ app, api, hooks, core }); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND' || !String(e.message).includes('./lib/' + m)) throw e; log('[boot] module not present yet:', m); } }

// Vonage -> bridge webhooks (addresses carry the connection id and its secret)
app.use('/hooks/:cid/:secret', async (req, res, next) => {
  const c = await core.getConn(req.params.cid).catch(() => null);
  if (!c || !tse(req.params.secret, c.hookSecret)) return res.status(404).end();
  req.conn = c; next();
}, hooks);

// ---------- webhook inspector: point a notifyUrl at /inspect/<any long random id> and read what arrived ----------
const seenHooks = new Map();
app.post('/inspect/:id', (req, res) => { const id = String(req.params.id); if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return res.status(404).end(); const l = seenHooks.get(id) || []; l.push({ at: new Date().toISOString(), body: req.body }); seenHooks.set(id, l.slice(-100)); if (seenHooks.size > 500) seenHooks.delete(seenHooks.keys().next().value); res.json({ ok: true }); });
app.get('/inspect/:id', (req, res) => res.set('Cache-Control', 'no-store').json({ received: seenHooks.get(String(req.params.id)) || [] }));
app.get('/', (req, res) => res.redirect('/docs'));
app.get('/docs', (req, res) => res.sendFile(path.join(__dirname, 'public', 'docs.html')));
app.get('/admin', (req, res) => { res.set('Cache-Control', 'no-store'); res.sendFile(path.join(__dirname, 'public', 'admin.html')); });
app.use('/assets', express.static(path.join(__dirname, 'public', 'assets'), { maxAge: '1h' }));
// Everything else is treated as an Infobip API path.
app.use(api);
app.use((req, res) => sendError(res, new IbError(404, 'NOT_FOUND', `This bridge has no translation for ${req.method} ${req.path}. See ${core.BASE}/docs for the supported Infobip endpoints.`)));

// ---------- one connection from environment variables (the simplest way to self-host for a single account) ----------
async function envConnection() {
  const e = process.env; if (!e.VONAGE_API_KEY || !e.VONAGE_API_SECRET || !e.BRIDGE_API_KEY) return;
  let pk = e.VONAGE_PRIVATE_KEY || ''; if (!pk && e.VONAGE_PRIVATE_KEY_PATH) pk = require('fs').readFileSync(e.VONAGE_PRIVATE_KEY_PATH, 'utf8'); pk = pk.split(String.fromCharCode(92) + 'n').join(String.fromCharCode(10)); // a key pasted into one env line with literal backslash-n
  const id = 'cenv0000000'; const old = await core.getConn(id);
  const c = old || { id, name: e.BRIDGE_CONNECTION_NAME || 'Environment connection', createdAt: Date.now(), hookSecret: e.BRIDGE_HOOK_SECRET || core.rid(12), senders: {}, forward: {}, options: {} };
  c.vonage = { apiKey: e.VONAGE_API_KEY, apiSecret: core.seal(e.VONAGE_API_SECRET), appId: e.VONAGE_APPLICATION_ID || '', privateKey: pk ? core.seal(pk) : '', ownApp: true };
  for (const [k, v] of [['sms', e.DEFAULT_SMS_SENDER], ['whatsapp', e.DEFAULT_WHATSAPP_NUMBER], ['rcs', e.DEFAULT_RCS_AGENT], ['voice', e.DEFAULT_VOICE_NUMBER]]) if (v) c.senders[k] = v;
  for (const [k, v] of [['deliveryUrl', e.DELIVERY_REPORT_URL], ['inboundUrl', e.INBOUND_MESSAGE_URL], ['seenUrl', e.SEEN_REPORT_URL], ['voiceEventUrl', e.VOICE_EVENT_URL]]) if (v) c.forward[k] = v;
  if (e.SMS_VIA === 'messages') c.options.smsVia = 'messages';
  await core.saveConn(c); await state.hset('bridgekeys', core.sha(e.BRIDGE_API_KEY), { id: 'env', conn: id, label: 'From BRIDGE_API_KEY', createdAt: c.createdAt, tail: e.BRIDGE_API_KEY.slice(-4) });
  log('[boot] connection from environment for Vonage account', e.VONAGE_API_KEY, '- webhooks for Vonage:', core.hookUrls(c).messagesInbound.split('/messages/')[0] + '/...');
}
// several connections at once: BRIDGE_CONNECTIONS = JSON array of { name, apiKey, apiSecret, appId, privateKey, bridgeKey, hookSecret, senders{}, forward{} }
async function envConnections() {
  let list; try { list = JSON.parse(process.env.BRIDGE_CONNECTIONS || '[]'); } catch (e) { return log('[boot] BRIDGE_CONNECTIONS is not valid JSON'); }
  for (const x of list) {
    if (!x.apiKey || !x.apiSecret || !x.bridgeKey || !x.name) continue; const id = 'cenv' + core.sha(x.name).slice(0, 7); const old = await core.getConn(id);
    const c = old || { id, name: x.name, createdAt: Date.now(), senders: {}, forward: {}, options: {} };
    c.hookSecret = x.hookSecret || c.hookSecret || core.rid(12); c.vonage = { apiKey: x.apiKey, apiSecret: core.seal(x.apiSecret), appId: x.appId || '', privateKey: x.privateKey ? core.seal(x.privateKey) : '', ownApp: true };
    Object.assign(c.senders, x.senders || {}); Object.assign(c.forward, x.forward || {}); if (x.options) Object.assign(c.options, x.options);
    await core.saveConn(c); await state.hset('bridgekeys', core.sha(x.bridgeKey), { id: 'env', conn: id, label: 'From BRIDGE_CONNECTIONS', createdAt: c.createdAt, tail: String(x.bridgeKey).slice(-4) });
    log('[boot] connection', id, '"' + x.name + '" from environment, account', x.apiKey);
  }
}
envConnection().then(envConnections).catch((e) => log('[boot] environment connection failed:', e.message));
core.schedBoot().catch((e) => log('[sched] boot', e.message));
setInterval(core.regSweep, 12 * 3600e3).unref();
app.listen(PORT, () => log(`Infobip bridge on ${core.BASE} (port ${PORT}); ${core.FEATURES.length} endpoints; console password ${ADMIN_PASS ? 'set' : 'MISSING'}; stored secrets ${core.hasStateKey ? 'encrypted' : 'NOT ENCRYPTED (STATE_KEY missing)'}`));
