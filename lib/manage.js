'use strict';
// Infobip management APIs -> Vonage management APIs, or kept by the bridge where Vonage has no counterpart:
//   subscriptions (webhook settings), blocklist, applications/entities, sub-accounts and API keys, audit log,
//   usage and metrics, registration resources, RCS senders and WhatsApp business profile (Vonage Channel Manager).
module.exports = ({ app, api, hooks, core }) => {
  const { ST, ibDate, wrap, bad, notFound, notSupported, feature, digits, rid, API, REST, vonage, IbError, state } = core;
  const up = (s) => String(s || '').toUpperCase();
  const page = (list, q) => { const size = Math.max(1, Math.min(1000, Number(q.size || q.limit) || 20)), p = Math.max(0, Number(q.page) || 0); return { results: list.slice(p * size, p * size + size), paging: { page: p, size, totalPages: Math.max(1, Math.ceil(list.length / size)), totalResults: list.length } }; };
  const vfail = (r, dflt) => new IbError(r.status === 404 ? 404 : r.status === 401 || r.status === 403 ? 403 : 400, r.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', (r.data && (r.data.detail || r.data.title || r.data.error_title)) || dflt);
  function clean(o) { for (const k of Object.keys(o)) if (o[k] == null) delete o[k]; return o; }

  // =====================================================================================================
  // Subscriptions: where the customer receives delivery reports, incoming messages, seen reports, call events
  // =====================================================================================================
  const S = (o) => feature(Object.assign({ channel: 'Subscriptions (webhook settings)' }, o));
  const CH = { sms: 'SMS', whatsapp: 'WHATSAPP', rcs: 'RCS', voice: 'VOICE_VIDEO' };
  const kindOf = (ev) => { const e = up(typeof ev === 'string' ? ev : ev && ev.event); if (/SEEN|OPEN|READ/.test(e)) return 'seen'; if (/DELIVERY|DLR|STATUS/.test(e)) return 'delivery'; if (/^MO$|INBOUND|INCOMING|RECEIV|MESSAGE_RECEIVED/.test(e)) return 'inbound'; return 'event'; };
  // used by the pipeline: the address a subscription sets for (channel, kind), with any Basic credentials
  core.subTarget = (c, channel, kind) => {
    const want = CH[channel] || up(channel);
    for (const s of Object.values(c.subs || {})) {
      if (s.channel !== want) continue; const kinds = (s.events || []).map(kindOf);
      if (!kinds.includes(kind) && !(want === 'VOICE_VIDEO' && kind === 'event')) continue;
      const p = (c.profiles || {})[s.profileId]; if (!p || !p.notifyUrl) continue;
      const a = p.authId ? (c.security || {})[p.authId] : null; const headers = Object.assign({}, p.headers || {});
      if (a && a.type === 'BASIC' && a.credentials) headers.Authorization = 'Basic ' + Buffer.from(`${a.credentials.username}:${core.unseal(a.credentials.password)}`).toString('base64');
      return { url: p.notifyUrl, headers, contentType: p.contentType };
    }
    return null;
  };
  async function saveProfile(c, b, id) {
    const w = b.webhook || {}; if (!id && !/^https?:\/\//i.test(w.notifyUrl || '')) throw bad('Bad request', { 'profile.webhook.notifyUrl': ['must be a valid URL'] });
    c.profiles = c.profiles || {}; const cur = c.profiles[id] || {}; const pid = id || String(b.profileId || 'NOTIF-' + rid(4).toUpperCase());
    let authId = cur.authId; if (b.security) authId = await saveSecurity(c, b.security, b.security.authId);
    c.profiles[pid] = clean({ profileId: pid, notifyUrl: w.notifyUrl || cur.notifyUrl, contentType: w.contentType || cur.contentType || 'application/json', authId, headers: b.headers || cur.headers });
    return c.profiles[pid];
  }
  async function saveSecurity(c, b, id) {
    c.security = c.security || {}; const aid = String(id || b.authId || 'AUTH-' + rid(4).toUpperCase()); const cur = c.security[aid] || {};
    const t = up(b.type || cur.type || 'BASIC'); if (t !== 'BASIC' && b.type) throw notSupported('Only BASIC webhook security is available through the bridge (HMAC and OAUTH are not).');
    const cr = b.credentials; c.security[aid] = { authId: aid, type: t, credentials: cr ? { username: String(cr.username || ''), password: core.seal(String(cr.password || '')) } : cur.credentials };
    return aid;
  }
  const profView = (p) => clean({ profileId: p.profileId, webhook: { contentType: p.contentType, notifyUrl: p.notifyUrl }, security: p.authId ? { authId: p.authId } : undefined, headers: p.headers });
  const subView = (s) => clean({ subscriptionId: s.subscriptionId, name: s.name, profile: clean({ profileId: s.profileId, security: s.authId ? { authId: s.authId } : undefined }), events: s.events, criteria: s.criteria, resources: s.resources, users: s.users });
  const subRef = (c, s) => clean({ subscriptionId: s.subscriptionId, profile: clean({ profileId: s.profileId, security: (c.profiles[s.profileId] || {}).authId ? { authId: c.profiles[s.profileId].authId } : undefined }) });
  S({ method: 'GET/POST', path: '/subscriptions/1/subscription/{channel}', title: 'Get / create subscriptions', level: 'full', vonage: 'Kept by the bridge; applied when it forwards webhooks', notes: 'Channels SMS, WHATSAPP, RCS and VOICE_VIDEO. Events are grouped into delivery reports, seen reports, incoming messages and call events. Criteria (application, entity) are stored but every message of the channel uses the subscription.' });
  api.get('/subscriptions/1/subscription/:channel', wrap(async (req, res) => res.json(page(Object.values(req.conn.subs || {}).filter((s) => s.channel === up(req.params.channel)).map(subView), req.query))));
  api.post('/subscriptions/1/subscription/:channel', wrap(async (req, res) => {
    const c = req.conn; const b = req.body || {}; const channel = up(req.params.channel); if (!Object.values(CH).includes(channel)) throw notSupported(`Subscriptions for channel ${channel} are not available through the bridge. Supported: SMS, WHATSAPP, RCS, VOICE_VIDEO.`);
    if (!Array.isArray(b.events) || !b.events.length) throw bad('Bad request', { events: ['must not be empty'] }); if (!b.profile) throw bad('Bad request', { profile: ['must not be null'] });
    c.profiles = c.profiles || {}; const prof = b.profile.webhook ? await saveProfile(c, b.profile, null) : c.profiles[b.profile.profileId]; if (!prof) throw notFound('Notification profile not found');
    c.subs = c.subs || {}; const id = String(b.subscriptionId || 'SUB-' + rid(5).toUpperCase()); if (c.subs[id]) throw new IbError(409, 'CONFLICT', 'A subscription with this id already exists');
    c.subs[id] = clean({ subscriptionId: id, channel, name: b.name, profileId: prof.profileId, events: b.events, criteria: b.criteria, resources: b.resources, users: b.users }); await core.saveConn(c);
    res.status(201).json(subRef(c, c.subs[id]));
  }));
  S({ method: 'GET/PUT/DELETE', path: '/subscriptions/1/subscription/{channel}/{subscriptionId}', title: 'Get / update / delete subscription', level: 'full', vonage: 'Kept by the bridge' });
  const oneSub = (c, req) => { const s = (c.subs || {})[req.params.id]; if (!s || s.channel !== up(req.params.channel)) throw notFound('Subscription not found'); return s; };
  api.get('/subscriptions/1/subscription/:channel/:id', wrap(async (req, res) => res.json(subView(oneSub(req.conn, req)))));
  api.put('/subscriptions/1/subscription/:channel/:id', wrap(async (req, res) => { const c = req.conn; const s = oneSub(c, req); const b = req.body || {}; if (b.name) s.name = b.name; if (b.events) s.events = b.events; if (b.criteria) s.criteria = b.criteria; if (b.resources) s.resources = b.resources; if (b.users) s.users = b.users; if (b.profile && b.profile.profileId) { if (!(c.profiles || {})[b.profile.profileId]) throw notFound('Notification profile not found'); s.profileId = b.profile.profileId; } await core.saveConn(c); res.json(subRef(c, s)); }));
  api.delete('/subscriptions/1/subscription/:channel/:id', wrap(async (req, res) => { const c = req.conn; const s = oneSub(c, req); const out = subRef(c, s); delete c.subs[req.params.id]; await core.saveConn(c); res.json(out); }));
  S({ method: 'GET/POST/PUT/DELETE', path: '/subscriptions/1/profiles', title: 'Notification profiles', level: 'partial', vonage: 'Kept by the bridge', notes: 'Webhook address, content type, custom headers and BASIC security are applied. Client certificates, rate limits, timeouts and response matching are not.' });
  api.get('/subscriptions/1/profiles', wrap(async (req, res) => res.json(page(Object.values(req.conn.profiles || {}).map(profView), req.query))));
  api.post('/subscriptions/1/profiles', wrap(async (req, res) => { const c = req.conn; const p = await saveProfile(c, req.body || {}, null); await core.saveConn(c); res.status(201).json(clean({ profileId: p.profileId, security: p.authId ? { authId: p.authId } : undefined })); }));
  const oneProf = (c, id) => { const p = (c.profiles || {})[id]; if (!p) throw notFound('Notification profile not found'); return p; };
  api.get('/subscriptions/1/profiles/:id', wrap(async (req, res) => res.json(profView(oneProf(req.conn, req.params.id)))));
  api.put('/subscriptions/1/profiles/:id', wrap(async (req, res) => { const c = req.conn; oneProf(c, req.params.id); const p = await saveProfile(c, req.body || {}, req.params.id); await core.saveConn(c); res.json(clean({ profileId: p.profileId, security: p.authId ? { authId: p.authId } : undefined })); }));
  api.delete('/subscriptions/1/profiles/:id', wrap(async (req, res) => { const c = req.conn; const p = oneProf(c, req.params.id); if (Object.values(c.subs || {}).some((s) => s.profileId === p.profileId)) throw new IbError(409, 'CONFLICT', 'The profile is used by a subscription'); delete c.profiles[req.params.id]; await core.saveConn(c); res.json(clean({ profileId: p.profileId, security: p.authId ? { authId: p.authId } : undefined })); }));
  S({ method: 'GET/POST/PUT/DELETE', path: '/subscriptions/1/security', title: 'Security settings', level: 'partial', vonage: 'Kept by the bridge', notes: 'BASIC credentials are stored encrypted and sent with each webhook. HMAC and OAUTH are not available.' });
  api.get('/subscriptions/1/security', wrap(async (req, res) => res.json(page(Object.values(req.conn.security || {}).map((a) => ({ authId: a.authId, type: a.type })), req.query))));
  api.post('/subscriptions/1/security', wrap(async (req, res) => { const c = req.conn; const id = await saveSecurity(c, req.body || {}, null); await core.saveConn(c); res.status(201).json({ authId: id }); }));
  api.get('/subscriptions/1/security/:id', wrap(async (req, res) => { const a = (req.conn.security || {})[req.params.id]; if (!a) throw notFound('Security settings not found'); res.json({ authId: a.authId, type: a.type, credentials: a.credentials ? { username: a.credentials.username, password: '********' } : undefined }); }));
  api.put('/subscriptions/1/security/:id', wrap(async (req, res) => { const c = req.conn; if (!(c.security || {})[req.params.id]) throw notFound('Security settings not found'); await saveSecurity(c, req.body || {}, req.params.id); await core.saveConn(c); res.json({ authId: req.params.id }); }));
  api.delete('/subscriptions/1/security/:id', wrap(async (req, res) => { const c = req.conn; if (!(c.security || {})[req.params.id]) throw notFound('Security settings not found'); delete c.security[req.params.id]; await core.saveConn(c); res.json({ authId: req.params.id }); }));

  // =====================================================================================================
  // Blocklist: numbers that must not be messaged. Vonage has no account-level list, so the bridge enforces it.
  // =====================================================================================================
  const B = (o) => feature(Object.assign({ channel: 'Blocklist' }, o));
  const bkey = (dest, channel, sender) => `${digits(dest) || String(dest).toLowerCase()}|${up(channel) || '*'}|${String(sender || '*').toLowerCase()}`;
  const blCache = new Map();
  async function blocklist(c) { const h = blCache.get(c.id); if (h && Date.now() - h.at < 10000) return h.m; const m = await state.hall(`block:${c.id}`); blCache.set(c.id, { at: Date.now(), m }); return m; }
  core.isBlocked = async (c, to, channel, sender) => { const m = await blocklist(c); if (!Object.keys(m).length) return false; const d = digits(to), ch = up(CH[channel] ? (channel === 'voice' ? 'VOICE' : CH[channel]) : channel), s = String(sender || '').toLowerCase(); return !!(m[`${d}|*|*`] || m[`${d}|${ch}|*`] || m[`${d}|*|${s}`] || m[`${d}|${ch}|${s}`]); };
  B({ method: 'GET', path: '/platform/1/blocklists', title: 'Get all blocklists', level: 'full', vonage: 'Kept and enforced by the bridge', notes: 'Filters: destination, sender, channel, sourceType.' });
  api.get('/platform/1/blocklists', wrap(async (req, res) => { const q = req.query; let rows = Object.values(await state.hall(`block:${req.conn.id}`)); if (q.destination) rows = rows.filter((r) => r.destination === (digits(q.destination) || q.destination)); if (q.sender) rows = rows.filter((r) => r.sender === q.sender); if (q.channel) rows = rows.filter((r) => r.channel === up(q.channel)); if (q.sourceType) rows = rows.filter((r) => r.sourceType === up(q.sourceType)); res.json(page(rows.sort((a, b) => String(b.createdDate).localeCompare(a.createdDate)), req.query)); }));
  B({ method: 'POST', path: '/platform/1/blocklists', title: 'Create blocklists', level: 'full', vonage: 'Kept and enforced by the bridge', notes: 'Every send through the bridge (SMS, WhatsApp, RCS, voice) to a blocked destination is answered with status REJECTED_DESTINATION_BLOCKLISTED and never reaches Vonage. An entry can be limited to a channel or a sender.' });
  api.post('/platform/1/blocklists', wrap(async (req, res) => { const c = req.conn; const list = (req.body || {}).blocklist; if (!Array.isArray(list) || !list.length) throw bad('Bad request', { blocklist: ['must not be empty'] }); const add = {};
    for (const e of list) for (const d of e.destinations || []) { const dest = digits(d.to) || String(d.to || ''); if (!dest) continue; add[bkey(dest, e.channel, e.sender)] = clean({ sender: e.sender, destination: dest, sourceType: up(e.sourceType) || 'CUSTOM', channel: e.channel ? up(e.channel) : undefined, createdDate: new Date().toISOString() }); }
    await state.hsetMany(`block:${c.id}`, add); blCache.delete(c.id); res.status(202).end(); }));
  B({ method: 'DELETE', path: '/platform/1/blocklists', title: 'Delete blocklists', level: 'full', vonage: 'Kept and enforced by the bridge' });
  api.delete('/platform/1/blocklists', wrap(async (req, res) => { const c = req.conn; const list = (req.body || {}).blocklist || []; const keys = []; for (const e of list) for (const d of e.destinations || []) keys.push(bkey(digits(d.to) || String(d.to || ''), e.channel, e.sender)); if (keys.length) await state.hdel(`block:${c.id}`, keys); blCache.delete(c.id); res.status(202).end(); }));

  // =====================================================================================================
  // Applications, entities, associations (Infobip's tags for traffic): stored and echoed back in reports
  // =====================================================================================================
  const P = (o) => feature(Object.assign({ channel: 'Applications and entities' }, o));
  for (const [kind, idf, namef] of [['applications', 'applicationId', 'applicationName'], ['entities', 'entityId', 'entityName']]) {
    P({ method: 'GET/POST/PUT/DELETE', path: `/provisioning/1/${kind}`, title: kind.charAt(0).toUpperCase() + kind.slice(1), level: 'full', vonage: 'Kept by the bridge', notes: 'Vonage has no such tags. The ids you send on messages are stored and returned in delivery reports, as on Infobip.' });
    const H = (c) => `prov:${c.id}:${kind}`;
    api.get(`/provisioning/1/${kind}`, wrap(async (req, res) => res.json(page(Object.values(await state.hall(H(req.conn))), req.query))));
    api.post(`/provisioning/1/${kind}`, wrap(async (req, res) => { const b = req.body || {}; if (!b[idf]) throw bad('Bad request', { [idf]: ['must not be blank'] }); if (await state.hget(H(req.conn), String(b[idf]))) throw new IbError(409, 'CONFLICT', 'Already exists'); await state.hset(H(req.conn), String(b[idf]), clean({ [namef]: b[namef], [idf]: String(b[idf]) })); res.status(201).end(); }));
    api.get(`/provisioning/1/${kind}/:id`, wrap(async (req, res) => { const x = await state.hget(H(req.conn), req.params.id); if (!x) throw notFound('Not found'); res.json(x); }));
    api.put(`/provisioning/1/${kind}/:id`, wrap(async (req, res) => { const x = await state.hget(H(req.conn), req.params.id); if (!x) throw notFound('Not found'); x[namef] = (req.body || {})[namef]; await state.hset(H(req.conn), req.params.id, x); res.status(204).end(); }));
    api.delete(`/provisioning/1/${kind}/:id`, wrap(async (req, res) => { await state.hdel(H(req.conn), req.params.id); res.status(200).end(); }));
  }
  P({ method: 'GET/POST/DELETE', path: '/provisioning/1/associations', title: 'Resource associations', level: 'full', vonage: 'Kept by the bridge' });
  const AK = (b) => [b.resourceType, b.channel, b.applicationId, b.entityId || '', b.resourceId].join('|');
  api.get('/provisioning/1/associations', wrap(async (req, res) => { const q = req.query; res.json(page(Object.values(await state.hall(`prov:${req.conn.id}:assoc`)).filter((a) => ['resourceType', 'channel', 'applicationId', 'entityId', 'resourceId'].every((k) => !q[k] || a[k] === q[k])), q)); }));
  api.post('/provisioning/1/associations', wrap(async (req, res) => { const b = req.body || {}; for (const k of ['resourceType', 'channel', 'applicationId', 'resourceId']) if (!b[k]) throw bad('Bad request', { [k]: ['must not be blank'] }); await state.hset(`prov:${req.conn.id}:assoc`, AK(b), clean({ resourceType: b.resourceType, channel: b.channel, applicationId: b.applicationId, entityId: b.entityId, resourceId: b.resourceId })); res.status(201).end(); }));
  for (const p of ['/provisioning/1/associations', '/provisioning/1/associations/single']) api.delete(p, wrap(async (req, res) => { const b = Object.assign({}, req.query, req.body); await state.hdel(`prov:${req.conn.id}:assoc`, AK(b)); res.status(204).end(); }));

  // =====================================================================================================
  // Sub-accounts and API keys
  // =====================================================================================================
  const A = (o) => feature(Object.assign({ channel: 'Accounts, API keys, audit' }, o));
  const accView = (s) => ({ key: s.api_key, ownerKey: s.primary_account_api_key || undefined, name: s.name, enabled: !s.suspended });
  A({ method: 'GET', path: '/settings/1/accounts', title: 'Get all sub accounts', level: 'full', vonage: 'Subaccounts API GET /accounts/{key}/subaccounts', notes: 'The account key is the Vonage API key. Filters: name, enabled, limit.' });
  api.get('/settings/1/accounts', wrap(async (req, res) => { const c = req.conn; const r = await vonage(c, { method: 'GET', url: `${API}/accounts/${c.vonage.apiKey}/subaccounts`, auth: 'basic' }); if (!r.ok) throw vfail(r, 'Sub-accounts are not available on this Vonage account'); const q = req.query; let list = ((r.data._embedded || {}).subaccounts || []).map(accView); if (q.name) list = list.filter((a) => String(a.name || '').toLowerCase().includes(String(q.name).toLowerCase())); if (q.enabled != null) list = list.filter((a) => String(a.enabled) === String(q.enabled)); res.json({ accounts: list.slice(0, Number(q.limit) || 1000) }); }));
  A({ method: 'PUT', path: '/settings/1/accounts/{accountKey}', title: 'Update account', level: 'full', vonage: 'Subaccounts API PATCH /accounts/{key}/subaccounts/{sub}', notes: 'name, and enabled (false suspends the sub-account).' });
  api.put('/settings/1/accounts/:key', wrap(async (req, res) => { const c = req.conn; const b = req.body || {}; const body = clean({ name: b.name, suspended: b.enabled == null ? undefined : !b.enabled }); const rq = { method: 'PATCH', url: `${API}/accounts/${c.vonage.apiKey}/subaccounts/${encodeURIComponent(req.params.key)}`, auth: 'basic', body }; if (req.dry) return res.json(core.dryView([{ request: { authentication: 'API key and secret', method: 'PATCH', url: rq.url, body } }])); const r = await vonage(c, rq); if (!r.ok) throw vfail(r, 'Could not update the sub-account'); res.json(accView(r.data)); }));
  A({ method: 'POST', path: '/settings/1/accounts', title: 'Create sub account (bridge extension)', level: 'full', vonage: 'Subaccounts API POST /accounts/{key}/subaccounts', notes: 'Infobip creates sub-accounts in its portal; the bridge adds this call so a reseller can do it by API. Body { name }. The new secret is returned once.' });
  api.post('/settings/1/accounts', wrap(async (req, res) => { const c = req.conn; const name = String((req.body || {}).name || '').slice(0, 80); if (!name) throw bad('Bad request', { name: ['must not be blank'] }); const rq = { url: `${API}/accounts/${c.vonage.apiKey}/subaccounts`, auth: 'basic', body: { name } }; if (req.dry) return res.json(core.dryView([{ request: { authentication: 'API key and secret', method: 'POST', url: rq.url, body: rq.body } }])); const r = await vonage(c, rq); if (!r.ok) throw vfail(r, 'Could not create the sub-account'); res.status(201).json(Object.assign(accView(r.data), { secret: r.data.secret })); }));
  // API keys = bridge keys of this connection
  const keyView = (k) => ({ id: k.id, apiKeyId: k.id, accountId: undefined, name: k.label, enabled: true, permissions: ['PUBLIC_API'], validFrom: new Date(k.createdAt).toISOString(), lastUsed: k.lastUsed ? new Date(k.lastUsed).toISOString() : undefined, publicApiKey: '...' + k.tail });
  for (const base of ['/settings/2/api-keys', '/settings/1/accounts/:acc/api-keys']) {
    A({ method: 'GET/POST/DELETE', path: base.replace(':acc', '{accountKey}'), title: 'API keys', level: 'partial', vonage: 'Bridge keys of the connection', notes: 'Lists, creates and revokes the keys used against this bridge. A new key is returned once in apiKeySecret. IP limits, validity dates and scopes are not enforced.' });
    api.get(base, wrap(async (req, res) => { const list = (await core.listKeys(req.conn.id)).map(keyView); res.json(base.startsWith('/settings/2') ? page(list, req.query) : { apiKeys: list }); }));
    api.post(base, wrap(async (req, res) => { if ((await core.listKeys(req.conn.id)).length >= 20) throw new IbError(400, 'BAD_REQUEST', '20 keys is the limit'); const k = await core.issueKey(req.conn.id, String((req.body || {}).name || 'API key')); const v = (await core.listKeys(req.conn.id)).find((x) => x.id === k.id); res.status(base.startsWith('/settings/2') ? 200 : 201).json(Object.assign(keyView(v), { apiKeySecret: k.key, key: k.key })); }));
    api.get(base + '/:kid', wrap(async (req, res) => { const v = (await core.listKeys(req.conn.id)).find((x) => x.id === req.params.kid); if (!v) throw notFound('API key not found'); res.json(keyView(v)); }));
    api.put(base + '/:kid', wrap(async (req, res) => { const v = (await core.listKeys(req.conn.id)).find((x) => x.id === req.params.kid); if (!v) throw notFound('API key not found'); if ((req.body || {}).enabled === false) { await core.revokeKey(req.conn.id, v.id); return res.json(Object.assign(keyView(v), { enabled: false })); } res.json(keyView(v)); }));
    api.delete(base + '/:kid', wrap(async (req, res) => { if (!(await core.revokeKey(req.conn.id, req.params.kid))) throw notFound('API key not found'); res.status(204).end(); }));
  }
  A({ method: 'GET', path: '/audit/1/logs', title: 'Search Audit Logs', level: 'full', vonage: 'Audit API GET /beta/audit/events', notes: 'from, to, limit and a text search (action, item or description). Needs the Audit API on the Vonage account.' });
  const audit = wrap(async (req, res) => { const c = req.conn; const q = req.query; const r = await vonage(c, { method: 'GET', url: `${API}/beta/audit/events`, auth: 'basic', query: clean({ date_from: q.from ? new Date(q.from).toISOString() : undefined, date_to: q.to ? new Date(q.to).toISOString() : undefined, search_text: q.action || q.item || q.description || undefined, size: Math.max(1, Math.min(100, Number(q.limit) || 50)) }) }); if (!r.ok) throw vfail(r, 'The Audit API is not available on this Vonage account');
    res.json((((r.data._embedded || {}).events) || []).map((e) => ({ action: e.event_type, description: e.event_type_description, id: e.id, ipAddress: e.source_ip || null, item: e.source_description || e.source || null, timestamp: ibDate(e.created_at), username: e.user_email || e.user_id || null }))); });
  api.get('/audit/1/logs', audit); api.get('/audit/1/logs/export', audit);

  // =====================================================================================================
  // Usage and metrics, computed from what went through the bridge (free; Vonage's Reports API charges per record)
  // =====================================================================================================
  const U = (o) => feature(Object.assign({ channel: 'Usage and metrics' }, o));
  const CAT = { sms: 'SMS', whatsapp: 'WHATSAPP', rcs: 'RCS', voice: 'VOICE' };
  // Daily roll-ups: the message registry is kept 8 days, so each day is folded into a small permanent summary
  // (one row per channel / sender / status / error / application / entity / campaign / country prefix).
  const DIMS = ['CATEGORY_CODE', 'SENDER', 'STATUS_GROUP', 'STATUS', 'ERROR_CODE', 'APPLICATION_ID', 'ENTITY_ID', 'CAMPAIGN_REFERENCE', 'COUNTRY_PREFIX'];
  const rowOf = (r) => [CAT[r.channel] || up(r.channel), r.from || '', r.state || 'PENDING', (r.final && r.final.status.name) || (r.state === 'REJECTED' ? r.rejectStatus : 'PENDING_ENROUTE'), (r.final && r.final.error && r.final.error.name) || 'NO_ERROR', r.applicationId || '', r.entityId || '', r.campaignReferenceId || '', String(r.to || '').slice(0, 2)];
  const dayKey = (t) => new Date(t).toISOString().slice(0, 10);
  async function rollDay(c, day) { // day = 'YYYY-MM-DD'
    const rows = new Map();
    for (const r of await core.regDay(c, day.replace(/-/g, ''))) { const k = rowOf(r); const id = JSON.stringify(k); const cur = rows.get(id) || { k, n: 0, parts: 0, delivered: 0, failed: 0, cost: 0 }; cur.n++; cur.parts += r.parts || 1; if (r.state === 'DELIVERED') cur.delivered++; if (['UNDELIVERABLE', 'REJECTED', 'EXPIRED'].includes(r.state)) cur.failed++; cur.cost += Number(r.price) || 0; rows.set(id, cur); }
    const list = [...rows.values()]; if (list.length) await state.hset(`roll:${c.id}`, day, list); return list;
  }
  core.rollUp = async (c) => { for (let i = 1; i <= 8; i++) await rollDay(c, dayKey(Date.now() - i * 86400000)).catch(() => {}); };
  setInterval(async () => { try { for (const c of await core.listConns()) await core.rollUp(c); } catch (e) {} }, 6 * 3600e3).unref();
  async function aggregate(c, rq, mode) {
    const f = rq.filterBy || {}; const di = f.dateInterval || f; const until = di.sentUntil ? new Date(di.sentUntil).getTime() : Date.now(); const since = di.sentSince ? new Date(di.sentSince).getTime() : until - 30 * 86400000;
    const by = (rq.aggregateBy || (mode === 'usage' ? ['CATEGORY_CODE'] : ['DAY', 'STATUS_GROUP'])).map(up);
    const alias = { CATEGORY_NAME: 'CATEGORY_CODE', CHANNEL_CODE: 'CATEGORY_CODE' }; const fixed = { DIRECTION: () => 'OUTBOUND', ACCOUNT_KEY: () => c.vonage.apiKey, ACCOUNT_NAME: () => c.name };
    const time = { DAY: (d) => ibDate(d + 'T00:00:00.000Z'), MONTH: (d) => d.slice(0, 7), YEAR: (d) => d.slice(0, 4) };
    const use = by.filter((k) => DIMS.includes(alias[k] || k) || fixed[k] || time[k]); const chans = (f.channelCodes || f.categoryCodes || []).map(up);
    const stored = await state.hall(`roll:${c.id}`); const out = new Map();
    for (let t = new Date(dayKey(since) + 'T00:00:00Z').getTime(); t <= until; t += 86400000) {
      const d = dayKey(t); const fresh = Date.now() - t < 9 * 86400000; const list = fresh ? await rollDay(c, d) : (stored[d] || []);
      for (const x of list) { if (chans.length && !chans.includes(x.k[0])) continue; const key = use.map((k) => time[k] ? time[k](d) : fixed[k] ? fixed[k]() : x.k[DIMS.indexOf(alias[k] || k)]); const id = JSON.stringify(key); const cur = out.get(id) || { key, n: 0, parts: 0, delivered: 0, failed: 0, cost: 0 }; cur.n += x.n; cur.parts += x.parts; cur.delivered += x.delivered; cur.failed += x.failed; cur.cost += x.cost; out.set(id, cur); }
    }
    const cols = use.map((k) => ({ columnName: k, columnDataType: k === 'DAY' ? 'DATE_TIME' : 'STRING' })); const rows = [...out.values()];
    const res = mode === 'usage' ? { columns: cols.concat([{ columnName: 'QUANTITY', columnDataType: 'NUMBER' }, { columnName: 'TOTAL_PER_UNIT', columnDataType: 'NUMBER' }, { columnName: 'CURRENCY', columnDataType: 'STRING' }]), rows: rows.map((x) => x.key.concat([x.parts, Math.round(x.cost * 1e5) / 1e5, 'EUR'])) }
      : { columns: cols.concat([{ columnName: 'TOTAL_TRAFFIC_COUNT', columnDataType: 'INTEGER' }, { columnName: 'DELIVERED_TRAFFIC_COUNT', columnDataType: 'INTEGER' }, { columnName: 'FAILED_TRAFFIC_COUNT', columnDataType: 'INTEGER' }, { columnName: 'TRAFFIC_DELIVERY_RATE', columnDataType: 'NUMBER' }]), rows: rows.map((x) => x.key.concat([x.n, x.delivered, x.failed, x.n ? Math.round(x.delivered / x.n * 1e4) / 100 : 0])) };
    return { requestedPeriod: { sentSince: ibDate(since), sentUntil: ibDate(until) }, totalRows: res.rows.length, columns: res.columns, rows: res.rows };
  }
  for (const [mode, post, get, title] of [['usage', '/billing/1/usage/query', '/billing/1/usage/requests/:id', 'Query billing usage data'], ['metrics', '/metrics/1/query-aggregate-data', '/metrics/1/requests/:id', 'Query aggregated traffic data']]) {
    U({ method: 'POST', path: post, title, level: 'full', vonage: 'Computed by the bridge from its own records', notes: 'Covers everything sent through the bridge since it was set up, with the prices Vonage reported: each day is folded into a permanent summary. Grouping by day, month, year, channel, sender, status, error, application, entity, campaign and country prefix. Traffic that did not pass through the bridge is in the Vonage dashboard and Reports API.' });
    api.post(post, wrap(async (req, res) => { res.locals.unified = true; const c = req.conn; const b = req.body || {}; const id = rid(16).toUpperCase(); const response = await aggregate(c, b.request || {}, mode); const result = { requestId: id, status: 'SUCCESS', response }; await state.hset(`agg:${c.id}`, id, { at: Date.now(), result }); if (b.callbackUrl) core.forward(c, b.callbackUrl, result, mode + ' result'); res.status(201).json({ requestId: id }); }));
    U({ method: 'GET', path: get.replace(':id', '{requestId}'), title: 'Get status of ' + (mode === 'usage' ? 'billing usage' : 'aggregate data') + ' request', level: 'full', vonage: 'Kept by the bridge', notes: 'The result is included in the answer as well as being sent to callbackUrl.' });
    api.get(get, wrap(async (req, res) => { res.locals.unified = true; const x = await state.hget(`agg:${req.conn.id}`, req.params.id); if (!x) throw notFound('Request not found'); res.json(x.result); }));
  }

  // =====================================================================================================
  // Resources: what the account owns, and registration requests
  // =====================================================================================================
  const R = (o) => feature(Object.assign({ channel: 'Resources and registration' }, o));
  R({ method: 'POST', path: '/resources/1/resources', title: 'Search resources', level: 'partial', vonage: 'Numbers API GET /account/numbers', notes: 'resourceType NUMBER lists the numbers on the Vonage account.' });
  api.post('/resources/1/resources', wrap(async (req, res) => { const c = req.conn; const t = up((req.body || {}).resourceType || 'NUMBER'); if (t !== 'NUMBER') return res.json(page([], req.query)); const r = await vonage(c, { method: 'GET', url: `${REST}/account/numbers`, auth: 'query', query: { size: 100 } }); if (!r.ok) throw vfail(r, 'Could not list numbers'); res.json(page((r.data.numbers || []).map((n) => ({ number: String(n.msisdn), numberKey: `${up(n.country)}${n.msisdn}`, numberType: 'VIRTUAL_LONG_NUMBER', countryCode: up(n.country), capabilities: (n.features || []).map(up).filter((x) => ['SMS', 'VOICE', 'MMS'].includes(x)), resourceType: 'NUMBER' })), req.query)); }));
  R({ method: 'GET/POST/PATCH', path: '/resources/1/requests', title: 'Resource (registration) requests', level: 'partial', vonage: 'Channel Manager launch, Numbers API, 10DLC API, or the registration desk', notes: 'RCS_SENDER_LAUNCH submits the agent to the carriers through Channel Manager. NUMBER_PURCHASE buys a number. TEN_DLC_BRAND and TEN_DLC_CAMPAIGN (bridge additions for US long codes) go to the Vonage 10DLC API. ALPHANUMERIC_REGISTRATION has no Vonage API: the request is delivered to the registration address set on the connection (the team that files it with Vonage), who then set its status. The status of each request is read back here.' });
  const RH = (c) => `resreq:${c.id}`;
  const reqVal = (b, ...keys) => { for (const k of keys) { if (b[k] != null && b[k] !== '') return b[k]; const r = (b.requirements || []).find((x) => String(x.key).toLowerCase() === k.toLowerCase()); if (r && r.value != null && r.value !== '') return r.value; } return undefined; };
  const TEN = 'https://api-eu.vonage.com/v1/10dlc';
  const tenErr = (r) => bad('Request cannot be processed.', { violations: ((r.data && r.data.invalid_parameters) || [{ field: 'request', description: (r.data && (r.data.detail || r.data.title)) || 'refused' }]).map((p) => ({ property: p.field || p.name, violation: p.description || p.reason })) });
  async function fileRequest(c, x) { // returns { status, filedWith, reference?, note }
    const t = up(x.type);
    if (t === 'RCS_SENDER_LAUNCH') {
      const a = await agentBy(c, reqVal(x, 'senderName', 'sender')); const r = await vonage(c, { url: `${API}/v2/channel-manager/rcs/agents/${a.id}/launch`, auth: 'basic' });
      if (!r.ok) throw new IbError(400, 'BAD_REQUEST', 'Vonage could not submit the agent for launch: ' + ((r.data && ((r.data.invalid_parameters || []).map((p) => `${p.name}: ${p.reason}`).join('; ') || r.data.detail || r.data.title)) || r.status));
      return { status: 'IN_REVIEW', filedWith: 'Vonage Channel Manager', reference: a.id, note: 'Submitted to the carriers through Vonage. Follow it with GET /rcs/1/senders/{senderName}/launch-status.' };
    }
    if (t === 'NUMBER_PURCHASE') {
      let country = up(reqVal(x, 'countryCode', 'country') || ''); let msisdn = digits(reqVal(x, 'number', 'phoneNumber') || '');
      if (!msisdn) {
        if (!/^[A-Z]{2}$/.test(country)) throw bad('Request cannot be processed.', { violations: [{ property: 'countryCode', violation: 'must be a two letter country code' }] });
        const caps = [].concat(reqVal(x, 'capabilities') || []).map(up).filter((k) => ['SMS', 'VOICE', 'MMS'].includes(k));
        const sr = await vonage(c, { method: 'GET', url: `${REST}/number/search`, auth: 'query', query: { country, size: 1, features: caps.join(',') || undefined } });
        msisdn = sr.ok && sr.data.numbers && sr.data.numbers[0] ? String(sr.data.numbers[0].msisdn) : ''; if (!msisdn) throw new IbError(400, 'BAD_REQUEST', 'No number of that kind is available in ' + country);
      }
      if (!country) country = msisdn.startsWith('44') ? 'GB' : 'US';
      const r = await vonage(c, { url: `${REST}/number/buy`, auth: 'form', form: { country, msisdn } }); if (!r.ok || String(r.data['error-code']) !== '200') throw new IbError(400, 'BAD_REQUEST', 'Vonage would not sell this number: ' + ((r.data && r.data['error-code-label']) || r.status));
      if (c.vonage.appId && !c.vonage.ownApp) await vonage(c, { url: `${REST}/number/update`, auth: 'form', form: { country, msisdn, app_id: c.vonage.appId } }).catch(() => {});
      return { status: 'COMPLETED', filedWith: 'Vonage Numbers API', reference: msisdn, note: 'Number bought: ' + msisdn };
    }
    if (t === 'TEN_DLC_BRAND') {
      const body = clean({ account_id: c.vonage.apiKey, entity_type: up(reqVal(x, 'entity_type', 'entityType') || 'PRIVATE_PROFIT'), display_name: reqVal(x, 'display_name', 'displayName', 'senderName', 'companyName'), company_name: reqVal(x, 'company_name', 'companyName'), ein: reqVal(x, 'ein', 'taxId', 'vatNumber'), ein_issuing_country: reqVal(x, 'ein_issuing_country', 'einIssuingCountry'), phone: reqVal(x, 'phone', 'contactPhoneNumber', 'phoneNumber'), email: reqVal(x, 'email', 'contactEmail'), street: reqVal(x, 'street', 'address', 'addressLine1'), city: reqVal(x, 'city'), state: reqVal(x, 'state'), postal_code: reqVal(x, 'postal_code', 'postalCode', 'zip'), country: up(reqVal(x, 'country', 'countryCode') || 'US'), vertical: up(reqVal(x, 'vertical', 'industry') || '') || undefined, website: reqVal(x, 'website', 'companyWebsite') });
      const r = await vonage(c, { url: `${TEN}/brands`, auth: 'basic', body }); if (!r.ok) throw tenErr(r);
      return { status: 'IN_REVIEW', filedWith: 'Vonage 10DLC API', reference: r.data.brand_id || r.data.id, note: 'Brand submitted for 10DLC registration.' };
    }
    if (t === 'TEN_DLC_CAMPAIGN') {
      const brand = reqVal(x, 'brand_id', 'brandId'); if (!brand) throw bad('Request cannot be processed.', { violations: [{ property: 'brandId', violation: 'the 10DLC brand id (the reference returned by a TEN_DLC_BRAND request) is required' }] });
      const body = { account_id: c.vonage.apiKey }; for (const r of x.requirements || []) if (!/^brand_?id$/i.test(r.key)) body[String(r.key).replace(/[A-Z]/g, (m) => '_' + m.toLowerCase())] = r.value;
      const r = await vonage(c, { url: `${TEN}/brands/${encodeURIComponent(brand)}/campaigns`, auth: 'basic', body }); if (!r.ok) throw tenErr(r);
      return { status: 'IN_REVIEW', filedWith: 'Vonage 10DLC API', reference: r.data.campaign_id || r.data.id, note: 'Campaign submitted for 10DLC registration.' };
    }
    // no Vonage API for this kind (alphanumeric sender registration and others): hand it to the people who file it
    const desk = (c.forward || {}).registrationUrl;
    if (desk) { core.forward(c, desk, { event: 'REGISTRATION_REQUEST', connection: { id: c.id, name: c.name, vonageApiKey: c.vonage.apiKey }, request: x, statusUrl: `${core.BASE}/hooks/${c.id}/${c.hookSecret}/registration/${x.id}`, statusHelp: 'POST { "status": "IN_REVIEW | COMPLETED | REJECTED | UPDATE_REQUESTED", "note": "..." } to statusUrl to tell the customer the outcome.' }, 'registration request'); return { status: 'PENDING_REVIEW', filedWith: 'registration desk', note: 'Vonage has no API for this registration. The request was delivered to the registration desk, who file it with Vonage and update its status here.' }; }
    return { status: 'PENDING', filedWith: 'nobody yet', note: 'Vonage has no API for this registration and no registration address is set on this connection, so the request is only recorded. Set a registration address in the bridge console, or file it in the Vonage dashboard or with Vonage support.' };
  }
  const FILED = (type, c) => up(type) === 'RCS_SENDER_LAUNCH' ? 'Vonage Channel Manager (agent launch)' : up(type) === 'NUMBER_PURCHASE' ? 'Vonage Numbers API' : /^TEN_DLC_/.test(up(type)) ? 'Vonage 10DLC API' : ((c.forward || {}).registrationUrl ? 'registration desk' : 'nobody: recorded only');
  api.post('/resources/1/requests', wrap(async (req, res) => {
    res.locals.unified = true; const c = req.conn; const b = req.body || {}; if (!b.type) throw bad('Request cannot be processed.', { violations: [{ property: 'type', violation: 'must not be blank' }] });
    if (req.dry) return res.json({ bridge: 'dry-run', note: 'Nothing was filed.', wouldBeFiledWith: FILED(b.type, c) });
    const x = Object.assign({}, b, { id: require('crypto').randomUUID(), requestedDate: ibDate() });
    Object.assign(x, await fileRequest(c, x)); await state.hset(RH(c), x.id, x); core.activity(c, { kind: 'registration', dir: 'send', ok: true, note: `${x.type} -> ${x.filedWith}` });
    res.status(201).json(clean({ id: x.id, status: x.status, filedWith: x.filedWith, reference: x.reference, note: x.note }));
  }));
  // the registration desk (or an admin) reports the outcome; the customer reads it with GET
  core.setRequestStatus = async (c, id, status, note) => { const x = await state.hget(RH(c), id); if (!x) return null; const st = up(status); if (!['PENDING', 'PENDING_REVIEW', 'IN_REVIEW', 'IN_PROGRESS', 'UPDATE_REQUESTED', 'COMPLETED', 'REJECTED', 'CANCELED'].includes(st)) throw new Error('Unknown status'); x.status = st; if (note) x.note = String(note).slice(0, 1000); x.updatedDate = ibDate(); await state.hset(RH(c), id, x); return x; };
  core.listRequests = async (c) => Object.values(await state.hall(RH(c)));
  hooks.post('/registration/:rid', async (req, res) => { try { const x = await core.setRequestStatus(req.conn, req.params.rid, (req.body || {}).status, (req.body || {}).note); if (!x) return res.status(404).json({ error: 'Request not found' }); core.activity(req.conn, { kind: 'registration', dir: 'report', ok: x.status !== 'REJECTED', note: `${x.type} is ${x.status}` }); res.json({ id: x.id, status: x.status }); } catch (e) { res.status(400).json({ error: e.message }); } });
  api.get('/resources/1/requests', wrap(async (req, res) => { const q = req.query; res.json(page(Object.values(await state.hall(RH(req.conn))).filter((r) => (!q.id || r.id === q.id) && (!q.type || r.type === q.type) && (!q.status || r.status === q.status) && (!q.countryCode || r.countryCode === q.countryCode)), q)); }));
  api.get('/resources/1/requests/:id', wrap(async (req, res) => { const x = await state.hget(RH(req.conn), req.params.id); if (!x) throw notFound('Request not found'); res.json(x); }));
  api.patch('/resources/1/requests/:id', wrap(async (req, res) => { const x = await state.hget(RH(req.conn), req.params.id); if (!x) throw notFound('Request not found'); Object.assign(x, req.body || {}, { id: x.id, status: x.status }); await state.hset(RH(req.conn), x.id, x); res.json(x); }));
  api.post('/resources/1/requests/:id/cancel', wrap(async (req, res) => { const x = await state.hget(RH(req.conn), req.params.id); if (!x) throw notFound('Request not found'); x.status = 'CANCELED'; await state.hset(RH(req.conn), x.id, x); res.status(204).end(); }));
  api.get('/resources/1/requests/:id/requirements', wrap(async (req, res) => { const x = await state.hget(RH(req.conn), req.params.id); if (!x) throw notFound('Request not found'); res.json({ requirements: (x.requirements || []).map((r) => ({ key: r.key, type: 'TEXT', name: r.key, required: false })) }); }));
  for (const [p, t] of [['/resources/1/requirements-lookup', 'Get resource requirements'], ['/resources/1/coverage-lookup', 'Lookup coverage for a resource']]) { R({ method: 'POST', path: p, title: t, level: 'none', vonage: 'Vonage publishes country rules in its documentation and dashboard', notes: 'Answers 501.' }); api.post(p, wrap(async (req) => { req.res.locals.unified = true; throw notSupported('Vonage does not offer this lookup by API. Country sender rules are in the Vonage documentation; 10DLC requirements are in the 10DLC API.'); })); }
  R({ method: 'POST/GET/DELETE', path: '/resources/1/documents', title: 'Registration documents', level: 'none', vonage: 'Documents are given to Vonage during registration', notes: 'Answers 501.' });
  api.all(/^\/resources\/1\/documents(\/.*)?$/, wrap(async () => { throw notSupported('Registration documents are provided to Vonage as part of its own registration process, not through this API.'); }));
  R({ method: 'GET/POST/DELETE', path: '/resource-management/1/inbound-message-configurations', title: 'Inbound message configurations', level: 'partial', vonage: 'Forwarding address kept by the bridge', notes: 'HTTP_FORWARD for a number: incoming messages to it are sent to the given address. Keywords, auto-responses and other forwarding types are not available.' });
  const icView = (num, x, ch) => ({ configurationKey: num, channel: ch || 'SMS', keyword: x.keyword || undefined, forwarding: { type: 'HTTP_FORWARD', url: x.url, format: 'JSON' }, number: num });
  api.get('/resource-management/1/inbound-message-configurations', wrap(async (req, res) => res.json(Object.entries(req.conn.numfwd || {}).filter(([n]) => !req.query.number || n === digits(req.query.number)).map(([n, x]) => icView(n, x, up(req.query.channel) || 'SMS')))));
  api.post('/resource-management/1/inbound-message-configurations', wrap(async (req, res) => { const c = req.conn; const b = req.body || {}; const num = digits(b.number || b.resource || b.numberKey); const f = b.forwarding || {}; if (!num) throw bad('Bad request', { number: ['must not be blank'] }); if (up(f.type) !== 'HTTP_FORWARD' || !/^https?:\/\//i.test(f.url || '')) throw bad('Bad request', { 'forwarding.type': ['only HTTP_FORWARD with a url is available through the bridge'] }); c.numfwd = c.numfwd || {}; c.numfwd[num] = { url: f.url, keyword: b.keyword || '' }; await core.saveConn(c); res.json(icView(num, c.numfwd[num], up(b.channel))); }));
  api.delete('/resource-management/1/inbound-message-configurations/:key', wrap(async (req, res) => { const c = req.conn; if (c.numfwd) { delete c.numfwd[digits(req.params.key)]; await core.saveConn(c); } res.status(204).end(); }));

  // =====================================================================================================
  // Channel Manager: RCS senders (agents) and the WhatsApp business profile
  // =====================================================================================================
  const M = (o) => feature(Object.assign({ channel: 'Channel management (RCS senders, WhatsApp profile)' }, o));
  const CM = `${API}/v1/channel-manager`;
  const STATE = { DRAFT: 'DRAFT', CREATED: 'READY_FOR_TESTING', PENDING: 'PENDING_LAUNCH', LAUNCHED: 'LAUNCHED', REJECTED: 'REJECTED', UNLAUNCHED: 'SUSPENDED', SUSPENDED: 'SUSPENDED' };
  const brandNames = new Map();
  async function brandsOf(c) { const h = brandNames.get(c.id); if (h && Date.now() - h.at < 300000) return h.m; const r = await vonage(c, { method: 'GET', url: `${API}/v2/channel-manager/rcs/brands`, auth: 'basic' }); const m = {}; for (const b of (r.ok && r.data.brands) || []) m[b.id] = b.display_name; brandNames.set(c.id, { at: Date.now(), m }); return m; }
  async function agents(c) { const r = await vonage(c, { method: 'GET', url: `${CM}/rcs/agents`, auth: 'basic' }); if (!r.ok) throw vfail(r, 'RCS is not enabled on this Vonage account'); const names = await brandsOf(c).catch(() => ({})); return ((r.data._embedded && r.data._embedded.agents) || []).map((a) => { if (a.basic_info && names[a.basic_info.brand_id]) a.basic_info.brand_name = names[a.basic_info.brand_id]; return a; }); }
  const senderView = (a, full) => { const b = a.basic_info || {}, v = a.visual_design || {}; const o = { senderName: b.sender_id, senderStatus: STATE[up(a.state)] || up(a.state), billingCategory: b.billing_category, useCase: b.agent_purpose, hostingRegion: b.hosting_region, brand: { brandName: b.brand_name || b.brand_id }, googleAgentId: a.id, displayName: b.display_name, description: v.tagline, color: v.brand_color, bannerUrl: v.banner_image, logoUrl: v.logo_image, updatedAt: a.updated_at ? ibDate(a.updated_at) : undefined };
    if (full) Object.assign(o, { phones: (v.phone || []).map((p) => ({ phoneNumber: p.number, label: p.label })), emails: (v.email || []).map((p) => ({ address: p.address, label: p.label })), websites: (v.website || []).map((p) => ({ url: p.url, label: p.label })), privacy: v.privacy_policy ? { url: v.privacy_policy, label: 'Privacy Policy' } : undefined, termsOfService: v.terms_of_service ? { url: v.terms_of_service, label: 'Terms and Conditions' } : undefined }); return clean(o); };
  const agentBy = async (c, name) => { const a = (await agents(c)).find((x) => String((x.basic_info || {}).sender_id || '').toLowerCase() === String(name).toLowerCase() || x.id === name); if (!a) throw notFound('RCS sender not found'); return a; };
  M({ method: 'GET', path: '/rcs/1/senders', title: 'Get RCS senders', level: 'full', vonage: 'Channel Manager GET /v1/channel-manager/rcs/agents', notes: 'Each Vonage RCS agent is returned as a sender: senderName is the agent\'s sender id, googleAgentId is the Vonage agent id.' });
  api.get('/rcs/1/senders', wrap(async (req, res) => res.json(page((await agents(req.conn)).map((a) => senderView(a)), req.query))));
  M({ method: 'GET', path: '/rcs/1/senders/providers', title: 'Get RCS available providers', level: 'full', vonage: 'Channel Manager GET /v2/channel-manager/rcs/metadata/carriers', notes: 'The carriers Vonage can launch on, per country.' });
  api.get('/rcs/1/senders/providers', wrap(async (req, res) => {
    const r = await vonage(req.conn, { method: 'GET', url: `${API}/v2/channel-manager/rcs/metadata/carriers`, auth: 'basic' }); if (!r.ok) throw vfail(r, 'Could not read the carriers');
    const by = {}; for (const k of r.data.carriers || []) (by[up(k.country_letter_code)] = by[up(k.country_letter_code)] || []).push(up(k.id));
    const want = up(req.query.countryCode); res.json(page(Object.entries(by).filter(([cc]) => !want || cc === want).map(([countryCode, providers]) => ({ countryCode, providers })), req.query));
  }));
  M({ method: 'GET', path: '/rcs/1/senders/{senderName}', title: 'Get RCS sender', level: 'full', vonage: 'Channel Manager GET /v1/channel-manager/rcs/agents' });
  api.get('/rcs/1/senders/:name', wrap(async (req, res) => res.json(senderView(await agentBy(req.conn, req.params.name), true))));
  M({ method: 'GET', path: '/rcs/1/senders/{senderName}/launch-status', title: 'Get RCS sender launch status', level: 'partial', vonage: 'Channel Manager agent state and carriers', notes: 'Gives the agent\'s overall state and the carriers attached to it. Vonage reports launch per carrier, not Infobip\'s per-provider steps.' });
  api.get('/rcs/1/senders/:name/launch-status', wrap(async (req, res) => { const a = await agentBy(req.conn, req.params.name); const carriers = (a.carriers || []).map((k) => (typeof k === 'string' ? { name: k } : k)); const byC = {}; for (const k of carriers) { const nm = up(k.name || k.carrier || k.id || ''); const tail = nm.split('-').pop(); const cc = up(k.country || k.country_code || (/^[A-Z]{2}$/.test(tail) ? (tail === 'UK' ? 'GB' : tail) : 'XX')); (byC[cc] = byC[cc] || []).push(clean({ name: up(k.name || k.carrier || k.id || 'CARRIER'), status: up(k.launch_state || k.state || k.status || a.state), updatedAt: k.updated_at ? ibDate(k.updated_at) : undefined })); }
    res.json({ event: 'RCS_SENDER_LAUNCH_STATUS_UPDATE', senderName: (a.basic_info || {}).sender_id, senderStatus: STATE[up(a.state)] || up(a.state), coverage: Object.entries(byC).map(([countryCode, providers]) => ({ countryCode, providers })), updatedAt: ibDate(a.updated_at || Date.now()) }); }));
  M({ method: 'GET/POST/DELETE', path: '/rcs/1/senders/{senderName}/test-numbers', title: 'RCS test numbers', level: 'full', vonage: 'Channel Manager /v1/channel-manager/rcs/agents/{id}/test-devices', notes: 'Adds a tester (the person gets an invitation to accept on their phone), lists testers and removes one. The "primary" flag has no meaning on Vonage.' });
  const tView = (t) => ({ testNumber: t.phone || t.msisdn || t.number, status: /ACCEPT|APPROV|VERIFIED/i.test(t.status || t.state || '') ? 'APPROVED' : /PEND|INVIT|WAIT/i.test(t.status || t.state || '') ? 'WAITING_FOR_TESTER_ACCEPTANCE' : up(t.status || t.state || 'PENDING'), updatedAt: ibDate(t.updated_at || t.created_at || Date.now()), primary: false });
  api.get('/rcs/1/senders/:name/test-numbers', wrap(async (req, res) => { const a = await agentBy(req.conn, req.params.name); res.json(page((a.test_devices || []).map(tView), req.query)); }));
  api.get('/rcs/1/senders/:name/test-numbers/:num', wrap(async (req, res) => { const a = await agentBy(req.conn, req.params.name); const t = (a.test_devices || []).find((x) => digits(x.phone || x.msisdn || x.number) === digits(req.params.num)); if (!t) throw notFound('Test number not found'); res.json(tView(t)); }));
  api.post('/rcs/1/senders/:name/test-numbers', wrap(async (req, res) => { const c = req.conn; const num = digits((req.body || {}).testNumber); if (num.length < 7) throw bad('Bad request', { testNumber: ['must be a phone number in international format'] }); if (req.dry) return res.json(core.dryView([{ request: { authentication: 'API key and secret', method: 'POST', url: `${CM}/rcs/agents/<agent id of ${req.params.name}>/test-devices`, body: { phone: '+' + num } } }])); const a = await agentBy(c, req.params.name); const r = await vonage(c, { url: `${CM}/rcs/agents/${a.id}/test-devices`, auth: 'basic', body: { phone: '+' + num } }); if (!r.ok) throw vfail(r, 'Could not add the test number'); res.status(202).json({ senderName: (a.basic_info || {}).sender_id, testNumber: '+' + num, status: 'PENDING' }); }));
  api.delete('/rcs/1/senders/:name/test-numbers/:num', wrap(async (req, res) => { const c = req.conn; const a = await agentBy(c, req.params.name); const t = (a.test_devices || []).find((x) => digits(x.phone || x.msisdn || x.number) === digits(req.params.num)); if (!t) throw notFound('Test number not found'); const r = await vonage(c, { method: 'DELETE', url: `${CM}/rcs/agents/${a.id}/test-devices/${t.id}`, auth: 'basic' }); if (!r.ok) throw vfail(r, 'Could not remove the test number'); res.status(204).end(); }));
  const CM2 = `${API}/v2/channel-manager/rcs`;
  const cmErr = (r, dflt) => new IbError(400, 'BAD_REQUEST', dflt + ': ' + ((r.data && ((r.data.invalid_parameters || []).map((p) => `${p.name}: ${p.reason}`).join('; ') || r.data.detail || r.data.title)) || r.status));
  async function agentBody(c, b, cur, dry) { // Infobip sender -> Vonage agent
    const v = b.vonage || {}; const opt = ((c.options || {}).rcs) || {}; const bi = (cur && cur.basic_info) || {}, vd = (cur && cur.visual_design) || {};
    let brandId = v.brandId || bi.brand_id || opt.brandId;
    if (!brandId && dry) brandId = `<Vonage brand named "${(b.brand && b.brand.brandName) || ''}">`;
    if (!brandId) {
      const r = await vonage(c, { method: 'GET', url: `${CM2}/brands`, auth: 'basic' }); const brands = (r.ok && r.data.brands) || []; const want = String((b.brand && b.brand.brandName) || '').toLowerCase();
      const hit = brands.find((x) => String(x.display_name || '').toLowerCase() === want) || (brands.length === 1 ? brands[0] : null);
      if (!hit) throw new IbError(400, 'BAD_REQUEST', `No Vonage RCS brand matches "${(b.brand && b.brand.brandName) || ''}". Brands on this account: ${brands.map((x) => x.display_name).join(', ') || 'none'}. Register the brand with Vonage first, or set a default brand on the connection.`);
      brandId = hit.id;
    }
    let carriers = v.carriers || (cur && (cur.carriers || []).map((k) => (typeof k === 'string' ? k : k.id || k.name))) || opt.carriers;
    if (!carriers || !carriers.length) {
      const countries = [].concat(v.countries || opt.countries || []).map(up);
      if (countries.length && dry) carriers = countries.map((x) => `<carriers of ${x}>`);
      else if (countries.length) { const r = await vonage(c, { method: 'GET', url: `${CM2}/metadata/carriers`, auth: 'basic' }); carriers = ((r.ok && r.data.carriers) || []).filter((k) => countries.includes(up(k.country_letter_code))).map((k) => k.id); }
    }
    if (!carriers || !carriers.length) throw new IbError(400, 'BAD_REQUEST', 'Vonage needs to know where the sender will run. Add "vonage": { "countries": ["GB"] } (or "carriers": [...]) to the request, or set default RCS countries on the connection.');
    const url = (u) => { const x = u && (u.url || u); return x ? (/^https?:\/\//i.test(x) ? x : 'https://' + x) : undefined; };
    const body = {
      basic_info: clean({ display_name: String(b.displayName || bi.display_name || b.senderName || '').slice(0, 40), sender_id: String(b.senderName || bi.sender_id || '').toLowerCase().replace(/[^a-z0-9\-_.]/g, ''), hosting_region: up(b.hostingRegion || bi.hosting_region || 'EUROPE'), agent_purpose: up(b.useCase || bi.agent_purpose || 'TRANSACTIONAL'), billing_category: up(b.billingCategory || bi.billing_category || 'NON_CONVERSATIONAL'), brand_id: brandId, account_manager_email: v.accountManagerEmail || bi.account_manager_email || opt.accountManagerEmail }),
      visual_design: clean({ tagline: String(b.description || vd.tagline || b.displayName || '').slice(0, 100), brand_color: b.color || vd.brand_color || '#131415', logo_image: b.logoUrl || vd.logo_image, banner_image: b.bannerUrl || vd.banner_image,
        phone: b.phones ? b.phones.map((p) => ({ number: '+' + digits(p.phoneNumber), label: p.label || 'Phone' })) : vd.phone, email: b.emails ? b.emails.map((p) => ({ address: p.address, label: p.label || 'Email' })) : vd.email, website: b.websites ? b.websites.map((p) => ({ url: url(p), label: p.label || 'Website' })) : vd.website,
        privacy_policy: b.privacy ? url(b.privacy) : vd.privacy_policy, terms_of_service: b.termsOfService ? url(b.termsOfService) : vd.terms_of_service }),
      carriers };
    if (c.vonage.appId) body.application_settings = { application_id: (cur && cur.application_settings && cur.application_settings.application_id) || c.vonage.appId };
    const rep = v.representative || (cur && cur.representative) || opt.representative; if (rep) body.representative = rep;
    const cr = v.carrierRequirements || v.carrier_requirements || (cur && cur.carrier_requirements); if (cr) body.carrier_requirements = cr;
    return body;
  }
  M({ method: 'POST', path: '/rcs/1/senders', title: 'Create an RCS sender', level: 'full', vonage: 'Channel Manager POST /v2/channel-manager/rcs/agents', notes: 'Creates the agent on Vonage as a draft from the Infobip fields (name, use case, billing category, region, description, colour, logo, banner, phones, emails, websites, privacy and terms). Vonage requires the logo and the banner. The brand is matched by name. Vonage also needs the countries or carriers: add "vonage": { "countries": ["GB"] } or set defaults on the connection. Carrier compliance details (consent, opt-out, samples) can be passed in "vonage.carrierRequirements" now, or added before launch.' });
  api.post('/rcs/1/senders', wrap(async (req, res) => {
    const c = req.conn; const b = req.body || {}; if (!b.senderName) throw bad('Bad request', { senderName: ['must not be blank'] });
    const body = await agentBody(c, b, null, req.dry);
    if (req.dry) return res.json(core.dryView([{ request: { authentication: 'API key and secret', method: 'POST', url: `${CM2}/agents`, body } }]));
    const r = await vonage(c, { url: `${CM2}/agents`, auth: 'basic', body }); if (!r.ok) throw cmErr(r, 'Vonage did not accept the sender');
    core.activity(c, { kind: 'rcs sender', dir: 'send', ok: true, note: 'created ' + body.basic_info.sender_id }); res.status(202).json({ senderName: body.basic_info.sender_id, senderStatus: 'PENDING', googleAgentId: r.data.id });
  }));
  M({ method: 'PUT', path: '/rcs/1/senders/{senderName}', title: 'Update an RCS sender', level: 'partial', vonage: 'Channel Manager PUT /v2/channel-manager/rcs/agents/{id}', notes: 'Changes the fields sent and keeps the rest. Vonage asks for the contact person of the sender and carrier compliance details on any change, so a sender created without them needs them supplied once in "vonage". Works while the agent is not yet launched.' });
  api.put('/rcs/1/senders/:name', wrap(async (req, res) => {
    const c = req.conn; const cur = await agentBy(c, req.params.name); const full = await vonage(c, { method: 'GET', url: `${CM2}/agents/${cur.id}`, auth: 'basic' });
    const body = await agentBody(c, Object.assign({}, req.body || {}, { senderName: (cur.basic_info || {}).sender_id }), full.ok ? full.data : cur, false);
    if (req.dry) return res.json(core.dryView([{ request: { authentication: 'API key and secret', method: 'PUT', url: `${CM2}/agents/${cur.id}`, body } }]));
    if (!body.representative || !body.carrier_requirements) throw new IbError(400, 'BAD_REQUEST', 'To change a sender, Vonage needs its contact person and carrier compliance details, which this sender does not have yet. Send them once in "vonage": { "representative": { "first_name", "last_name", "email" }, "carrierRequirements": { ... } } (the same details the carriers ask for before launch); later changes then need only the Infobip fields.');
    const r = await vonage(c, { method: 'PUT', url: `${CM2}/agents/${cur.id}`, auth: 'basic', body }); if (!r.ok) throw cmErr(r, 'Vonage did not accept the change');
    res.status(202).json({ senderName: body.basic_info.sender_id, senderStatus: 'PENDING' });
  }));
  M({ method: 'PATCH', path: '/rcs/1/senders/{senderName}/platform-parameters', title: 'Update RCS sender platform parameters', level: 'full', vonage: 'Kept by the bridge', notes: 'Application and entity are Infobip tags; they are stored with the sender.' });
  api.patch('/rcs/1/senders/:name/platform-parameters', wrap(async (req, res) => {
    const c = req.conn; const a = await agentBy(c, req.params.name); const pf = (req.body || {}).platform || {}; const sid = (a.basic_info || {}).sender_id;
    await state.hset(`prov:${c.id}:assoc`, ['RCS_RESOURCE', 'RCS', pf.applicationId || '', pf.entityId || '', sid].join('|'), clean({ resourceType: 'RCS_RESOURCE', channel: 'RCS', applicationId: pf.applicationId, entityId: pf.entityId, resourceId: sid }));
    res.status(202).json({ senderName: sid, senderStatus: 'PENDING' });
  }));

  // WhatsApp business profile
  const VERT = { PROF_SERVICES: 'PROFESSIONAL_SERVICES', EDU: 'EDUCATION', ENTERTAIN: 'ENTERTAINMENT', EVENT_PLAN: 'EVENT_PLANNING', NONPROFIT: 'NON_PROFIT', GOVT: 'GOVERNMENT' }; const VBACK = Object.fromEntries(Object.entries(VERT).map(([a, b]) => [b, a]));
  const prof = async (c, sender) => { const r = await vonage(c, { method: 'GET', url: `${CM}/whatsapp/numbers/${digits(sender)}/profile`, auth: 'basic' }); if (!r.ok) throw vfail(r, 'WhatsApp sender not found on this Vonage account'); return r.data; };
  M({ method: 'GET', path: '/whatsapp/1/senders/{sender}/business-info', title: 'Get business info of WhatsApp sender', level: 'full', vonage: 'Channel Manager GET /v1/channel-manager/whatsapp/numbers/{number}/profile' });
  api.get('/whatsapp/1/senders/:sender/business-info', wrap(async (req, res) => { const p = await prof(req.conn, req.params.sender); res.json(clean({ about: p.about, address: p.address, description: p.description, email: p.email, vertical: VERT[up(p.vertical)] || up(p.vertical) || undefined, websites: p.websites, logoUrl: p.profile_picture_url })); }));
  M({ method: 'PATCH', path: '/whatsapp/1/senders/{sender}/business-info', title: 'Update business info of WhatsApp sender', level: 'full', vonage: 'Channel Manager PATCH /v1/channel-manager/whatsapp/numbers/{number}/profile', notes: 'about, address, description, email, vertical, websites and logoUrl (a square picture at a public address).' });
  api.patch('/whatsapp/1/senders/:sender/business-info', wrap(async (req, res) => { const c = req.conn; const b = req.body || {}; const body = clean({ about: b.about, address: b.address, description: b.description, email: b.email, websites: b.websites, vertical: b.vertical ? (VBACK[up(b.vertical)] || up(b.vertical)) : undefined, profile_picture_url: b.logoUrl }); const rq = { method: 'PATCH', url: `${CM}/whatsapp/numbers/${digits(req.params.sender)}/profile`, auth: 'basic', body }; if (req.dry) return res.json(core.dryView([{ request: { authentication: 'API key and secret', method: 'PATCH', url: rq.url, body } }])); const r = await vonage(c, rq); if (!r.ok) throw vfail(r, 'WhatsApp refused the profile change'); res.status(204).end(); }));
  M({ method: 'GET', path: '/whatsapp/1/senders/{sender}/business-info/logo', title: 'Download business logo of WhatsApp sender', level: 'full', vonage: 'Channel Manager profile picture address' });
  api.get('/whatsapp/1/senders/:sender/business-info/logo', wrap(async (req, res) => { const p = await prof(req.conn, req.params.sender); if (!p.profile_picture_url) throw notFound('The sender has no logo'); const r = await fetch(p.profile_picture_url, { signal: AbortSignal.timeout(30000) }); if (!r.ok) throw notFound('The logo is not available'); res.set('content-type', r.headers.get('content-type') || 'image/jpeg').send(Buffer.from(await r.arrayBuffer())); }));
  M({ method: 'GET', path: '/whatsapp/1/senders/quality', title: 'Get quality information of WhatsApp senders', level: 'partial', vonage: 'Channel Manager WhatsApp accounts and numbers, plus template quality scores', notes: 'status and currentLimit come from Channel Manager. Vonage does not publish the number\'s own quality rating, so qualityRating is taken from the quality scores of the account\'s approved templates (the lowest one), and is UNKNOWN when there are none.' });
  api.get('/whatsapp/1/senders/quality', wrap(async (req, res) => {
    const c = req.conn; const senders = [].concat(req.query.senders || []).flatMap((x) => String(x).split(',')).map(digits).filter(Boolean); if (!senders.length) throw bad('Bad request', { senders: ['must not be empty'] });
    const wr = await vonage(c, { method: 'GET', url: `${CM}/whatsapp/wabas?page_size=100`, auth: 'basic' }); const wabas = (wr.ok && wr.data._embedded && wr.data._embedded.wabas) || []; const numbers = new Map();
    for (const w of wabas.slice(0, 20)) { const nr = await vonage(c, { method: 'GET', url: `${CM}/whatsapp/wabas/${w.waba_id}/numbers`, auth: 'basic' }); for (const n of (nr.ok && nr.data._embedded && nr.data._embedded.numbers) || []) numbers.set(digits(n.phone_number), { n, w }); }
    const LIM = { TIER_50: 'LIMIT_50', TIER_250: 'LIMIT_250', TIER_1K: 'LIMIT_1K', TIER_2K: 'LIMIT_2K', TIER_10K: 'LIMIT_10K', TIER_100K: 'LIMIT_100K', TIER_UNLIMITED: 'UNLIMITED', UNLIMITED: 'UNLIMITED' }; const results = [];
    for (const sdr of senders) {
      const hit = numbers.get(sdr); let wabaId = hit && hit.w.waba_id;
      if (!wabaId) { const ca = await vonage(c, { method: 'GET', url: `${API}/beta/chatapp-accounts/whatsapp/${sdr}`, auth: 'basic' }); wabaId = ca.ok && ca.data.aggregate_id; if (!wabaId) { results.push({ sender: sdr, qualityRating: 'UNKNOWN', status: 'DISCONNECTED', lastUpdated: new Date().toISOString() }); continue; } }
      let rating = 'UNKNOWN';
      try { const tr = await vonage(c, { method: 'GET', url: `${API}/v2/whatsapp-manager/wabas/${wabaId}/templates?limit=100`, auth: 'jwt' }); const scores = ((tr.ok && tr.data.templates) || []).filter((t) => up(t.status) === 'APPROVED').map((t) => up(t.quality_score && t.quality_score.score)).filter((x) => ['GREEN', 'YELLOW', 'RED'].includes(x)); if (scores.length) rating = scores.includes('RED') ? 'LOW' : scores.includes('YELLOW') ? 'MEDIUM' : 'HIGH'; } catch (e) {}
      const tier = up((hit && (hit.n.messaging_limit_tier || hit.w.whatsapp_business_manager_messaging_limit)) || '');
      const status = hit ? (up(hit.w.status) === 'ACTIVE' && up(hit.n.code_verification_status) === 'VERIFIED' ? 'CONNECTED' : up(hit.w.status) === 'BANNED' ? 'BANNED' : 'PENDING') : 'CONNECTED';
      results.push(clean({ sender: sdr, qualityRating: rating, status, currentLimit: LIM[tier] || (tier ? tier.replace('TIER_', 'LIMIT_') : undefined), lastUpdated: new Date().toISOString() }));
    }
    res.json({ results });
  }));
  M({ method: 'POST/PUT', path: '/whatsapp/1/embedded-signup/registrations/...', title: 'WhatsApp sender registration after Embedded Signup', level: 'none', vonage: 'Vonage Embedded Signup (dashboard, or the hosted partner link)', notes: 'Answers 501. On Vonage the number is registered and verified inside the Embedded Signup flow itself.' });
  api.all(/^\/whatsapp\/1\/embedded-signup\/.*/, wrap(async () => { throw notSupported('On Vonage a WhatsApp number is registered and verified inside the Embedded Signup flow (dashboard, or the hosted link for partners), not through this API.'); }));
};
