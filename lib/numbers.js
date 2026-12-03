'use strict';
// Infobip Numbers API and account balance -> Vonage Numbers API and Account API.
// A numberKey is the country code followed by the number, for example GB447700900000.
module.exports = ({ app, api, hooks, core }) => {
  const { wrap, bad, notFound, feature, digits, REST, vonage, IbError, state } = core;
  const F = (o) => feature(Object.assign({ channel: 'Numbers and account' }, o));
  const COUNTRY = { GB: 'United Kingdom', US: 'United States', CA: 'Canada', DE: 'Germany', FR: 'France', ES: 'Spain', IT: 'Italy', NL: 'Netherlands', SE: 'Sweden', IL: 'Israel', IE: 'Ireland', PL: 'Poland', BE: 'Belgium', AT: 'Austria', CH: 'Switzerland', DK: 'Denmark', NO: 'Norway', FI: 'Finland', PT: 'Portugal', AU: 'Australia' };
  const key = (n) => `${String(n.country || '').toUpperCase()}${n.msisdn}`;
  const unkey = (k) => { const m = String(k || '').match(/^([A-Za-z]{2})(\d{5,15})$/); if (!m) throw notFound('Number not found'); return { country: m[1].toUpperCase(), msisdn: m[2] }; };
  const caps = (f) => (f || []).map((x) => String(x).toUpperCase()).filter((x) => ['SMS', 'VOICE', 'MMS'].includes(x));
  const view = (n, owned) => { const o = { numberKey: key(n), number: String(n.msisdn), country: String(n.country || '').toUpperCase(), countryName: COUNTRY[String(n.country || '').toUpperCase()], type: 'VIRTUAL_LONG_NUMBER', capabilities: caps(n.features), shared: false }; if (n.cost != null) o.price = { pricePerMonth: Number(n.cost), setupPrice: Number(n.initial_price || 0), currency: 'EUR' }; if (owned) { o.additionalSetupRequired = false; o.editPermissions = { canEditNumber: true, canEditConfiguration: true }; if (n.app_id) o.applicationId = n.app_id; } return o; };
  const rest = (c, method, path, params) => method === 'GET' ? vonage(c, { method, url: `${REST}${path}`, auth: 'query', query: params || {} }) : vonage(c, { method, url: `${REST}${path}`, auth: 'form', form: params || {} });
  const fail = (r, dflt) => new IbError(r.status === 401 ? 401 : 400, r.status === 401 ? 'UNAUTHORIZED' : 'BAD_REQUEST', (r.data && (r.data['error-code-label'] || r.data.error_text || r.data.detail)) || dflt);

  F({ method: 'GET', path: '/numbers/1/numbers/available', title: 'Get available numbers', level: 'full', vonage: 'Numbers API GET /number/search', notes: 'country is required on Vonage. capabilities (SMS, VOICE, MMS), number (as a pattern) and limit are passed on. US fields (state, npa, nxx, lata, rateCenter) are not.' });
  api.get('/numbers/1/numbers/available', wrap(async (req, res) => {
    const q = req.query; const country = String(q.country || '').toUpperCase(); if (!/^[A-Z]{2}$/.test(country)) throw bad('Bad request', { country: ['is required on Vonage: give a two letter country code, for example GB'] });
    const feats = [].concat(q.capabilities || []).flatMap((x) => String(x).split(',')).map((x) => x.trim().toUpperCase()).filter((x) => ['SMS', 'VOICE', 'MMS'].includes(x));
    const params = { country, size: Math.max(1, Math.min(100, Number(q.limit) || 10)), features: feats.join(',') || undefined, pattern: q.number ? digits(q.number) : undefined, search_pattern: q.number ? 1 : undefined };
    if (req.dry) return res.json(core.dryView([{ request: { authentication: 'API key and secret', method: 'GET', url: `${REST}/number/search`, query: params } }]));
    const r = await rest(req.conn, 'GET', '/number/search', params); if (!r.ok) throw fail(r, 'Could not search numbers');
    const list = (r.data.numbers || []).map((n) => view(n)); res.json({ numbers: list, numberCount: Number(r.data.count) || list.length });
  }));
  F({ method: 'POST', path: '/numbers/1/numbers', title: 'Purchase number', level: 'full', vonage: 'Numbers API POST /number/buy', notes: 'Takes numberKey (from the search) or number. The number is then linked to the connection\'s Vonage application so its messages and calls reach the bridge.' });
  api.post('/numbers/1/numbers', wrap(async (req, res) => {
    const b = req.body || {}; const c = req.conn; let n;
    if (b.numberKey) n = unkey(b.numberKey); else if (b.number) { const d = digits(b.number); n = { country: String(b.country || (d.startsWith('1') ? 'US' : d.startsWith('44') ? 'GB' : '')).toUpperCase(), msisdn: d }; if (!n.country) throw bad('Bad request', { numberKey: ['use the numberKey returned by the search'] }); } else throw bad('Bad request', { numberKey: ['must not be blank'] });
    if (req.dry) return res.json(core.dryView([{ request: { authentication: 'API key and secret', method: 'POST', url: `${REST}/number/buy`, form: n } }, { request: { authentication: 'API key and secret', method: 'POST', url: `${REST}/number/update`, form: Object.assign({}, n, { app_id: c.vonage.appId || '<application>' }) } }]));
    const r = await rest(c, 'POST', '/number/buy', n); if (!r.ok || String(r.data['error-code']) !== '200') throw fail(r, 'Vonage would not sell this number');
    if (c.vonage.appId && !c.vonage.ownApp) await rest(c, 'POST', '/number/update', Object.assign({}, n, { app_id: c.vonage.appId })).catch(() => {});
    core.activity(c, { kind: 'number', dir: 'send', ok: true, note: 'bought ' + n.msisdn });
    const own = await rest(c, 'GET', '/account/numbers', { pattern: n.msisdn, search_pattern: 1 }); const found = own.ok && (own.data.numbers || []).find((x) => String(x.msisdn) === n.msisdn);
    res.json(view(found || Object.assign({ features: [] }, n), true));
  }));
  F({ method: 'GET', path: '/numbers/1/numbers', title: 'List owned numbers', level: 'full', vonage: 'Numbers API GET /account/numbers' });
  api.get('/numbers/1/numbers', wrap(async (req, res) => { const q = req.query; const size = Math.max(1, Math.min(100, Number(q.limit) || 50)); const r = await rest(req.conn, 'GET', '/account/numbers', { size, index: (Number(q.page) || 0) + 1, pattern: q.number ? digits(q.number) : undefined, search_pattern: q.number ? 1 : undefined }); if (!r.ok) throw fail(r, 'Could not list numbers'); const list = (r.data.numbers || []).map((n) => view(n, true)); res.json({ numbers: list, numberCount: Number(r.data.count) || list.length }); }));
  const one = async (c, k) => { const n = unkey(k); const r = await rest(c, 'GET', '/account/numbers', { pattern: n.msisdn, search_pattern: 1 }); const f = r.ok && (r.data.numbers || []).find((x) => String(x.msisdn) === n.msisdn); if (!f) throw notFound('Number not found'); return f; };
  F({ method: 'GET', path: '/numbers/1/numbers/{numberKey}', title: 'Get single owned number', level: 'full', vonage: 'Numbers API GET /account/numbers' });
  api.get('/numbers/1/numbers/:key', wrap(async (req, res) => res.json(view(await one(req.conn, req.params.key), true))));
  F({ method: 'DELETE', path: '/numbers/1/numbers/{numberKey}', title: 'Cancel number', level: 'full', vonage: 'Numbers API POST /number/cancel' });
  api.delete('/numbers/1/numbers/:key', wrap(async (req, res) => { const n = unkey(req.params.key); const r = await rest(req.conn, 'POST', '/number/cancel', n); if (!r.ok || String(r.data['error-code']) !== '200') throw fail(r, 'Could not cancel the number'); res.status(204).end(); }));
  F({ method: 'PUT', path: '/numbers/1/numbers/{numberKey}', title: 'Update owned number', level: 'partial', vonage: 'Numbers API POST /number/update', notes: 'Links the number to the connection\'s application. Notes and keywords are not stored on Vonage.' });
  api.put('/numbers/1/numbers/:key', wrap(async (req, res) => { const c = req.conn; const n = unkey(req.params.key); if (c.vonage.appId) { const r = await rest(c, 'POST', '/number/update', Object.assign({}, n, { app_id: c.vonage.appId })); if (!r.ok) throw fail(r, 'Could not update the number'); } res.json(view(await one(c, req.params.key), true)); }));

  // per-number inbound SMS forwarding (Infobip "number configuration")
  const cfgView = (k, x) => ({ key: k, keyword: x.keyword || '', action: { type: 'HTTP_FORWARD', url: x.url, httpMethod: 'POST', contentType: 'JSON' }, useConversation: { enabled: false } });
  F({ method: 'GET/POST/PUT/DELETE', path: '/numbers/2/numbers/{numberKey}/sms', title: 'Number configuration (inbound SMS forwarding)', level: 'partial', vonage: 'Number linked to the bridge application; forwarding address kept by the bridge', notes: 'HTTP_FORWARD only: incoming SMS for that number are sent to the given address in Infobip\'s format. One configuration per number; keyword routing, mail and SMPP forwarding are not available.' });
  const setCfg = wrap(async (req, res) => { const c = req.conn; const n = unkey(req.params.key); const b = req.body || {}; const a = b.action || {}; if (String(a.type || '').toUpperCase() !== 'HTTP_FORWARD' || !/^https?:\/\//i.test(a.url || '')) throw bad('Bad request', { 'action.type': ['only HTTP_FORWARD with a url is available through this bridge'] });
    c.numfwd = c.numfwd || {}; c.numfwd[n.msisdn] = { url: a.url, keyword: b.keyword || '' }; await core.saveConn(c);
    if (c.vonage.appId && !c.vonage.ownApp) await rest(c, 'POST', '/number/update', Object.assign({}, n, { app_id: c.vonage.appId, moHttpUrl: core.hookUrls(c).smsInbound })).catch(() => {});
    res.json(cfgView(n.msisdn, c.numfwd[n.msisdn])); });
  api.post('/numbers/2/numbers/:key/sms', setCfg); api.put('/numbers/2/numbers/:key/sms', setCfg);
  api.get('/numbers/2/numbers/:key/sms', wrap(async (req, res) => { const n = unkey(req.params.key); const x = (req.conn.numfwd || {})[n.msisdn]; res.json({ configurations: x ? [cfgView(n.msisdn, x)] : [], totalCount: x ? 1 : 0 }); }));
  api.get('/numbers/2/numbers/:key/sms/:cfg', wrap(async (req, res) => { const n = unkey(req.params.key); const x = (req.conn.numfwd || {})[n.msisdn]; if (!x) throw notFound('Configuration not found'); res.json(cfgView(n.msisdn, x)); }));
  api.delete('/numbers/2/numbers/:key/sms/:cfg', wrap(async (req, res) => { const c = req.conn; const n = unkey(req.params.key); if (c.numfwd) { delete c.numfwd[n.msisdn]; await core.saveConn(c); } res.status(204).end(); }));
  F({ method: 'GET/POST/PUT/DELETE', path: '/numbers/2/numbers/{numberKey}/voice', title: 'Voice setup on number', level: 'partial', vonage: 'Numbers API POST /number/update', notes: 'FORWARD_TO_PSTN forwards calls to a phone number. FORWARD_TO_SUBSCRIPTION and CALL_FORWARD_TO_APPLICATION link the number to the connection\'s application, so calls arrive as Calls API events. IVR, masking, WebRTC and CNAM are not available.' });
  const setVoice = wrap(async (req, res) => { const c = req.conn; const n = unkey(req.params.key); const a = (req.body || {}).action || {}; const t = String(a.type || '').toUpperCase(); let p;
    if (t === 'FORWARD_TO_PSTN') p = { voiceCallbackType: 'tel', voiceCallbackValue: digits(a.pstnNumber) }; else if (['FORWARD_TO_SUBSCRIPTION', 'CALL_FORWARD_TO_APPLICATION'].includes(t)) p = { app_id: c.vonage.appId }; else throw bad('Bad request', { 'action.type': ['this voice action is not available through the bridge'] });
    const r = await rest(c, 'POST', '/number/update', Object.assign({}, n, p)); if (!r.ok) throw fail(r, 'Could not update the number'); res.json({ action: a, channel: 'VOICE' }); });
  api.post('/numbers/2/numbers/:key/voice', setVoice); api.put('/numbers/2/numbers/:key/voice', setVoice);
  api.get('/numbers/2/numbers/:key/voice', wrap(async (req, res) => { const n = await one(req.conn, req.params.key); res.json(n.voiceCallbackType === 'tel' ? { action: { type: 'FORWARD_TO_PSTN', pstnNumber: String(n.voiceCallbackValue) }, channel: 'VOICE' } : n.app_id ? { action: { type: 'FORWARD_TO_SUBSCRIPTION', callsConfigurationId: n.app_id }, channel: 'VOICE' } : {}); }));
  // per-number inbound address wins over the connection-wide one
  core.inboundUrlFor = (c, to) => { const x = (c.numfwd || {})[digits(to)]; return (x && x.url) || (c.forward || {}).inboundUrl || ''; };

  // ---------- account ----------
  const balance = async (c) => { const r = await rest(c, 'GET', '/account/get-balance', {}); if (!r.ok) throw fail(r, 'Could not read the balance'); return { balance: Number(r.data.value), currency: 'EUR' }; };
  F({ method: 'GET', path: '/account/1/balance', title: 'Get account balance', level: 'full', vonage: 'Account API GET /account/get-balance' });
  api.get('/account/1/balance', wrap(async (req, res) => res.json(await balance(req.conn))));
  F({ method: 'GET', path: '/account/1/total-balance', title: 'Get account total balance', level: 'full', vonage: 'Account API GET /account/get-balance' });
  api.get('/account/1/total-balance', wrap(async (req, res) => res.json(Object.assign(await balance(req.conn), { freeMessages: {} }))));
  F({ method: 'GET', path: '/account/1/free-messages', title: 'Get free messages count', level: 'none', vonage: 'No equivalent', notes: 'Answers an empty list.' });
  api.get('/account/1/free-messages', wrap(async (req, res) => res.json({ freeMessages: [] })));
  for (const [p, why] of [['/2fa/2/...', 'Use the Vonage Verify API; its flow (start a request, check a code) differs from Infobip\'s applications and message templates'], ['/number/1/query', 'Use Vonage Number Insight or Identity Insights'], ['/subscriptions/1/...', 'Webhook addresses are set per connection in the bridge console, and per message with notifyUrl'], ['/platform/1/blocklists', 'Keep opt-outs in your own system, or use the Vonage opt-out tools'], ['/settings/2/api-keys', 'Bridge API keys are made in the bridge console']])
    F({ method: 'ANY', path: p, title: p.split('/').slice(1, 2)[0], level: 'none', vonage: 'Different product on Vonage', notes: why + '.' });
};
