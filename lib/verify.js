'use strict';
// Infobip 2FA -> Vonage Verify (v2), and Infobip Number Lookup -> Vonage Number Insight.
// 2FA applications and message templates are Infobip concepts: they are kept by the bridge and shape each request.
// Two ways to run a PIN, chosen per request so the customer's settings are always honoured:
//   verify - Vonage Verify sends and checks the code. Used when Verify can do what the template asks: the wording
//            is carried by a Verify custom template (needs that feature on the Vonage account), at most 3 attempts,
//            validity up to 15 minutes, no placeholders other than the PIN.
//   exact  - the bridge makes the PIN, sends the customer's exact text through the Vonage SMS or Voice API and
//            checks the code itself. Any wording, any placeholders, any number of attempts, any validity.
// Connection option twoFa: 'auto' (default: verify when it fits, otherwise exact), 'verify' or 'exact'.
module.exports = ({ app, api, hooks, core }) => {
  const { ST, ER, ibDate, wrap, bad, notFound, notSupported, feature, digits, rid, API, vonage, IbError, state } = core;
  const F = (o) => feature(Object.assign({ channel: '2FA (Vonage Verify)' }, o));
  const up = (s) => String(s || '').toUpperCase();
  function clean(o) { for (const k of Object.keys(o)) if (o[k] == null) delete o[k]; return o; }
  const A = (c) => `tfa:${c.id}:apps`, T = (c) => `tfa:${c.id}:tpl`, P = (c) => `tfa:${c.id}:pins`;
  const DEF = { pinAttempts: 10, allowMultiplePinVerifications: true, pinTimeToLive: '15m', verifyPinLimit: '1/3s', sendPinPerApplicationLimit: '10000/1d', sendPinPerPhoneNumberLimit: '3/1d' };
  const secs = (s, d) => { const m = String(s || '').match(/^(\d+)\s*(ms|s|m|h|d)$/i); if (!m) return d; return Number(m[1]) * ({ ms: 0.001, s: 1, m: 60, h: 3600, d: 86400 }[m[2].toLowerCase()]); };

  // ---------- applications ----------
  const appView = (a) => ({ applicationId: a.applicationId, name: a.name, configuration: a.configuration, enabled: a.enabled !== false });
  F({ method: 'GET/POST/PUT', path: '/2fa/2/applications', title: '2FA applications', level: 'full', vonage: 'Kept by the bridge; shapes each Verify request', notes: 'Every setting is honoured: pinAttempts, pinTimeToLive, allowMultiplePinVerifications and the send limits. When a setting is beyond what Vonage Verify offers (more than 3 attempts, validity over 15 minutes) the bridge runs that PIN itself over Vonage SMS or voice.' });
  api.get('/2fa/2/applications', wrap(async (req, res) => res.json(Object.values(await state.hall(A(req.conn))).map(appView))));
  api.post('/2fa/2/applications', wrap(async (req, res) => { const b = req.body || {}; if (!b.name) throw bad('Bad request', { name: ['must not be blank'] }); const a = { applicationId: rid(16).toUpperCase(), name: String(b.name), configuration: Object.assign({}, DEF, b.configuration || {}), enabled: b.enabled !== false }; await state.hset(A(req.conn), a.applicationId, a); res.status(201).json(appView(a)); }));
  const getApp = async (c, id) => { const a = await state.hget(A(c), String(id)); if (!a) throw notFound('2FA application not found'); return a; };
  api.get('/2fa/2/applications/:appId', wrap(async (req, res) => res.json(appView(await getApp(req.conn, req.params.appId)))));
  api.put('/2fa/2/applications/:appId', wrap(async (req, res) => { const a = await getApp(req.conn, req.params.appId); const b = req.body || {}; if (b.name) a.name = String(b.name); if (b.enabled != null) a.enabled = !!b.enabled; if (b.configuration) a.configuration = Object.assign({}, a.configuration, b.configuration); await state.hset(A(req.conn), a.applicationId, a); res.json(appView(a)); }));

  // ---------- message templates ----------
  const tplView = (t) => clean({ messageId: t.messageId, applicationId: t.applicationId, pinPlaceholder: '{{pin}}', messageText: t.messageText, pinLength: t.pinLength, pinType: t.pinType, language: t.language, voiceName: t.voiceName, senderId: t.senderId, repeatDTMF: t.repeatDTMF, speechRate: t.speechRate, from: t.from });
  F({ method: 'GET/POST/PUT', path: '/2fa/2/applications/{appId}/messages', title: '2FA message templates', level: 'full', vonage: 'Verify custom template, or sent by the bridge over the SMS / Voice API', notes: 'Your messageText is what the user receives, placeholders included. On accounts with Verify custom templates the wording is carried inside Verify; otherwise the bridge sends the text itself and checks the code.' });
  api.get('/2fa/2/applications/:appId/messages', wrap(async (req, res) => { await getApp(req.conn, req.params.appId); res.json(Object.values(await state.hall(T(req.conn))).filter((t) => t.applicationId === req.params.appId).map(tplView)); }));
  const saveTpl = (email) => wrap(async (req, res) => {
    const c = req.conn; await getApp(c, req.params.appId); const b = req.body || {}; const cur = req.params.msgId ? await state.hget(T(c), req.params.msgId) : null; if (req.params.msgId && !cur) throw notFound('2FA message template not found');
    const t = Object.assign({}, cur || { messageId: rid(16).toUpperCase(), applicationId: req.params.appId }, clean({ messageText: b.messageText, pinLength: b.pinLength, pinType: b.pinType ? up(b.pinType) : undefined, language: b.language, voiceName: b.voiceName, senderId: b.senderId, repeatDTMF: b.repeatDTMF, speechRate: b.speechRate, from: b.from, email: email || undefined }));
    t.pinLength = Number(t.pinLength) || 4; t.pinType = t.pinType || 'NUMERIC'; if (!email && !t.messageText) throw bad('Bad request', { messageText: ['must not be blank'] });
    await state.hset(T(c), t.messageId, t); res.json(tplView(t));
  });
  api.post('/2fa/2/applications/:appId/messages', saveTpl(false)); api.put('/2fa/2/applications/:appId/messages/:msgId', saveTpl(false));
  api.get('/2fa/2/applications/:appId/messages/:msgId', wrap(async (req, res) => { const t = await state.hget(T(req.conn), req.params.msgId); if (!t || t.applicationId !== req.params.appId) throw notFound('2FA message template not found'); res.json(tplView(t)); }));
  F({ method: 'POST/PUT', path: '/2fa/2/applications/{appId}/email/messages', title: '2FA Email message template', level: 'partial', vonage: 'Kept by the bridge; Verify email channel', notes: 'pinLength, pinType and from are applied. Infobip email templates and landing pages are not.' });
  api.post('/2fa/2/applications/:appId/email/messages', saveTpl(true)); api.put('/2fa/2/applications/:appId/email/messages/:msgId', saveTpl(true));

  // ---------- send / resend ----------
  const ALPHA = { ALPHA: 'ABCDEFGHJKLMNPQRSTUVWXYZ', HEX: '0123456789ABCDEF', ALPHANUMERIC: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' };
  const LOCALES = ['en-us', 'en-gb', 'es-es', 'es-mx', 'es-us', 'it-it', 'fr-fr', 'de-de', 'ru-ru', 'hi-in', 'pt-br', 'pt-pt', 'id-id', 'ja-jp', 'he-il', 'ar-ar', 'tr-tr', 'nl-nl', 'pl-pl', 'sv-se', 'ko-kr', 'zh-cn'];
  const locale = (l) => { const k = String(l || 'en').toLowerCase().replace('_', '-'); return LOCALES.find((x) => x === k) || LOCALES.find((x) => x.startsWith(k.split('-')[0] + '-')) || 'en-us'; };
  function verifyBody(a, t, to, channel, from) {
    const len = Math.max(4, Math.min(10, Number(t.pinLength) || 4)); const ttl = Math.max(15, Math.min(900, Math.round(secs(a.configuration.pinTimeToLive, 300))));
    const step = channel === 'voice' ? { channel: 'voice', to: digits(to) } : channel === 'email' ? clean({ channel: 'email', to: String(to), from: from || t.from }) : clean({ channel: 'sms', to: digits(to), from: from || t.senderId || undefined });
    const body = { brand: String(a.name).replace(/[^\w .'-]/g, '').slice(0, 16) || 'Verification', workflow: [step], locale: locale(t.language), channel_timeout: ttl, code_length: len };
    const set = ALPHA[up(t.pinType)]; if (set) { let code = ''; const rnd = require('crypto').randomBytes(len); for (let i = 0; i < len; i++) code += set[rnd[i] % set.length]; body.code = code; delete body.code_length; }
    if (step.channel === 'sms' && step.from && !/^[A-Za-z0-9 ]{1,15}$/.test(step.from)) delete step.from;
    return body;
  }
  const windowOf = (limit) => { const m = String(limit || '').match(/^(\d+)\/(\d+)\s*(ms|s|m|h|d)$/i); return m ? { n: Number(m[1]), ms: Number(m[2]) * ({ ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[3].toLowerCase()]) } : null; };
  // Why a template cannot run on Vonage Verify as it is (empty list = it can)
  function exactReasons(a, t, channel) {
    const why = []; const ttl = secs(a.configuration.pinTimeToLive, 300);
    if (/\{\{(?!\s*pin\s*\}\})[^}]+\}\}/i.test(t.messageText || '')) why.push('placeholders other than the PIN');
    if (Number(a.configuration.pinAttempts) > 3) why.push('more than 3 attempts');
    if (ttl > 900 || ttl < 15) why.push('validity outside 15 seconds to 15 minutes');
    if (Number(t.pinLength) < 4 || Number(t.pinLength) > 10) why.push('PIN length outside 4 to 10');
    if (channel === 'voice' && (t.repeatDTMF || (t.speechRate && Number(t.speechRate) !== 1))) why.push('voice repeat key or speech rate');
    return why;
  }
  // A Verify custom template that carries the customer's wording. Returns its id, or null when the account cannot have one.
  async function verifyTemplate(c, t, channel) {
    if (channel === 'email' || !t.messageText) return null; const text = String(t.messageText).replace(/\{\{\s*pin\s*\}\}/gi, '${code}'); const loc = locale(t.language); const sig = core.sha(text + '|' + loc).slice(0, 12);
    t.vt = t.vt || {}; if (t.vt.sig === sig && t.vt.id && t.vt[channel]) return t.vt.id;
    if (c.verifyTemplatesOff && Date.now() - c.verifyTemplatesOff < 86400000) return null;
    try {
      if (t.vt.sig !== sig || !t.vt.id) { const r = await vonage(c, { url: `${API}/v2/verify/templates`, auth: 'jwt', body: { name: 'ibb_' + String(t.messageId).toLowerCase().slice(0, 20) + '_' + sig.slice(0, 4) } }); if (!r.ok || !r.data.template_id) { if (r.status === 403) { c.verifyTemplatesOff = Date.now(); await core.saveConn(c); } return null; } t.vt = { sig, id: r.data.template_id }; }
      const f = await vonage(c, { url: `${API}/v2/verify/templates/${t.vt.id}/template_fragments`, auth: 'jwt', body: { channel, locale: loc, text } }); if (!f.ok) return null;
      t.vt[channel] = true; await state.hset(T(c), t.messageId, t); return t.vt.id;
    } catch (e) { return null; }
  }
  const makePin = (t) => { const len = Math.max(1, Math.min(32, Number(t.pinLength) || 4)); const set = ALPHA[up(t.pinType)] || '0123456789'; const rnd = require('crypto').randomBytes(len); let p = ''; for (let i = 0; i < len; i++) p += set[rnd[i] % set.length]; return p; };
  const fill = (text, pin, ph) => String(text || 'Your PIN is {{pin}}').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, k) => k.toLowerCase() === 'pin' ? pin : (ph && ph[k] != null ? String(ph[k]) : ''));
  async function sendExact(c, a, t, rec, channel, placeholders) {
    const pin = makePin(t); const text = fill(t.messageText, pin, placeholders); rec.mode = 'exact'; rec.pinHash = core.sha(rec.pinId + ':' + pin.toUpperCase());
    if (channel === 'voice') {
      const from = digits(rec.from || (c.senders || {}).voice); if (!from) throw new IbError(400, 'BAD_REQUEST', 'A voice caller number is needed: send "from" as a number or set a default voice number on the connection');
      const spoken = fill(t.messageText, pin.split('').join(', '), placeholders); const say = { action: 'talk', text: core.voiceSpeech(spoken, 0, t.speechRate), language: core.voiceLang(t.language), loop: 2 };
      const r = await vonage(c, { url: `${API}/v1/calls`, auth: 'jwt', body: { to: [{ type: 'phone', number: rec.to }], from: { type: 'phone', number: from }, ncco: [say] } }); if (!r.ok) throw new IbError(400, 'BAD_REQUEST', (r.data && (r.data.detail || r.data.title)) || 'Vonage refused the call');
      return;
    }
    if (channel === 'email') throw notSupported('2FA by email with a custom template is not available through the bridge. Use the SMS or voice channel, or set the connection to Verify for email codes.');
    const tr = core.smsToVonage(c, { from: rec.from || t.senderId, text }, rec.to, 'tfa-' + rec.pinId); if (tr.reject) throw bad('Bad request', { to: ['must be a phone number in international format'] });
    if (tr.vreq.form) delete tr.vreq.form.callback; const out = core.parsers[tr.parser](await vonage(c, tr.vreq)); if (!out.ok) throw new IbError(400, 'BAD_REQUEST', out.text || 'Vonage refused the message');
  }
  async function start(req, res, channel, resendOf) {
    const c = req.conn; const b = req.body || {}; let pin = null, a, t, to, from;
    if (resendOf) { pin = await state.hget(P(c), resendOf); if (!pin) throw notFound('PIN not found'); a = await getApp(c, pin.applicationId); t = await state.hget(T(c), pin.messageId) || {}; to = pin.to; from = pin.from; }
    else { a = await getApp(c, b.applicationId); t = await state.hget(T(c), String(b.messageId)); if (!t || t.applicationId !== a.applicationId) throw notFound('2FA message template not found'); to = b.to; from = b.from; if (!to) throw bad('Bad request', { to: ['must not be blank'] }); }
    if (a.enabled === false) throw new IbError(400, 'BAD_REQUEST', 'The 2FA application is disabled');
    const dest = channel === 'email' ? String(to) : digits(to); const opt = (c.options || {}).twoFa || 'auto'; const why = exactReasons(a, t, channel);
    let mode = opt === 'exact' ? 'exact' : opt === 'verify' ? 'verify' : (why.length ? 'exact' : 'verify'); if (channel === 'email') mode = 'verify';
    const body = verifyBody(a, t, to, channel, from);
    if (req.dry) {
      if (mode === 'exact') return res.json(Object.assign(core.dryView([{ request: channel === 'voice' ? { authentication: 'Bearer <application JWT>', method: 'POST', url: `${API}/v1/calls`, body: { to: [{ type: 'phone', number: dest }], ncco: [{ action: 'talk', text: fill(t.messageText, '<pin, read digit by digit>', b.placeholders), language: core.voiceLang(t.language), loop: 2 }] } } : { authentication: 'API key and secret', method: 'POST', url: `${core.REST}/sms/json`, form: { from: from || t.senderId || (c.senders || {}).sms, to: dest, text: fill(t.messageText, '<pin>', b.placeholders) } } }]), { mode: 'exact', because: opt === 'exact' ? ['connection is set to exact'] : why }));
      return res.json(Object.assign(core.dryView([{ request: { authentication: 'Bearer <application JWT>', method: 'POST', url: `${API}/v2/verify`, body: Object.assign({}, body, t.messageText ? { template_id: '<Verify custom template carrying your wording, when the account has that feature>' } : {}) } }]), { mode: 'verify' }));
    }
    // Infobip's send limits, kept by the bridge
    const now = Date.now(); const all = Object.values(await state.hall(P(c))).filter((p) => p.applicationId === a.applicationId);
    for (const [lim, list, msg] of [[windowOf(a.configuration.sendPinPerPhoneNumberLimit), all.filter((p) => p.to === dest), 'Too many PINs were sent to this number'], [windowOf(a.configuration.sendPinPerApplicationLimit), all, 'Too many PINs were sent for this application']]) if (lim && list.reduce((n, p) => n + (p.sends || []).filter((x) => now - x < lim.ms).length, 0) >= lim.n) throw new IbError(429, 'TOO_MANY_REQUESTS', msg);
    const rec = pin || { pinId: rid(16).toUpperCase(), applicationId: a.applicationId, messageId: t.messageId, to: dest, from, channel, sentAt: now, sends: [], attempts: 0, verified: false };
    if (pin && pin.requestId && !pin.verified && pin.mode !== 'exact') await vonage(c, { method: 'DELETE', url: `${API}/v2/verify/${pin.requestId}`, auth: 'jwt' }).catch(() => {});
    if (mode === 'verify') {
      // keep the customer's wording inside Verify when the account allows custom templates; in auto mode fall back to exact when it does not
      const tid = await verifyTemplate(c, t, channel); if (tid) body.template_id = tid; else if (opt === 'auto' && t.messageText && channel !== 'email') mode = 'exact';
    }
    if (mode === 'verify') {
      const r = await vonage(c, { url: `${API}/v2/verify`, auth: 'jwt', body });
      if (!r.ok || !r.data.request_id) { const d = (r.data && (r.data.detail || r.data.title)) || 'Vonage Verify refused the request'; throw new IbError(r.status === 429 ? 429 : 400, 'BAD_REQUEST', r.status === 409 ? 'A verification for this number is already in progress. Use resend, or wait for it to expire.' : d); }
      rec.mode = 'verify'; rec.requestId = r.data.request_id; rec.expiresAt = now + body.channel_timeout * 1000; rec.max = Math.min(3, Number(a.configuration.pinAttempts) || 3);
    } else {
      await sendExact(c, a, t, rec, channel, resendOf ? Object.assign({}, pin.placeholders, b.placeholders) : b.placeholders);
      rec.requestId = null; rec.expiresAt = now + Math.max(1, secs(a.configuration.pinTimeToLive, 900)) * 1000; rec.max = Math.max(1, Number(a.configuration.pinAttempts) || 10); rec.placeholders = Object.assign({}, rec.placeholders, b.placeholders);
    }
    rec.sends = (rec.sends || []).concat(now).slice(-50); rec.attempts = 0; rec.verified = false;
    await state.hset(P(c), rec.pinId, rec); core.activity(c, { kind: '2fa', dir: 'send', ok: true, note: `${channel} code to ${dest.slice(0, 5)}... (${rec.mode})` });
    if (channel === 'voice') return res.json({ pinId: rec.pinId, to: dest, callStatus: 'PENDING_ACCEPTED' });
    if (channel === 'email') return res.json({ pinId: rec.pinId, to: dest, emailStatus: { name: 'PENDING_ACCEPTED', description: 'Message accepted, pending for delivery.' } });
    res.json({ pinId: rec.pinId, to: dest, ncStatus: 'NC_NOT_CONFIGURED', smsStatus: 'MESSAGE_SENT' });
  }
  for (const [path, ch, title] of [['/2fa/2/pin', 'sms', 'Send 2FA PIN code over SMS'], ['/2fa/2/pin/voice', 'voice', 'Send 2FA PIN code over Voice'], ['/2fa/2/pin/email', 'email', 'Send 2FA PIN code over Email']]) {
    F({ method: 'POST', path, title, level: ch === 'email' ? 'partial' : 'full', vonage: ch === 'email' ? 'Verify API POST /v2/verify (email channel)' : `Verify API POST /v2/verify, or the ${ch === 'sms' ? 'SMS' : 'Voice'} API when the bridge runs the PIN`, notes: ch === 'sms' ? 'Your template text and placeholders are sent as written. Add X-Bridge-Dry-Run to see which way a request will run and why. Number check before sending (ncNeeded) is not done.' : ch === 'voice' ? 'The text is read out with the PIN digit by digit, in the template language, twice. A named voice is not available.' : 'Sends the code by email through Verify; Infobip email templates and landing pages are not used.' });
    api.post(path, wrap((req, res) => start(req, res, ch, null)));
  }
  for (const [path, ch, title] of [['/2fa/2/pin/:pinId/resend', 'sms', 'Resend 2FA PIN code over SMS'], ['/2fa/2/pin/:pinId/resend/voice', 'voice', 'Resend 2FA PIN code over Voice'], ['/2fa/2/pin/:pinId/resend/email', 'email', 'Resend 2FA PIN code over Email']]) {
    F({ method: 'POST', path: path.replace(':pinId', '{pinId}'), title, level: 'full', vonage: 'Verify API: cancel the request, start a new one', notes: 'The pinId stays the same; a new code is sent.' });
    api.post(path, wrap((req, res) => start(req, res, ch, req.params.pinId)));
  }
  // ---------- verify ----------
  F({ method: 'POST', path: '/2fa/2/pin/{pinId}/verify', title: 'Verify a PIN', level: 'full', vonage: 'Verify API POST /v2/verify/{request_id}', notes: 'Answers verified true or false with attemptsRemaining, and pinError (WRONG_PIN, TTL_EXPIRED, NO_MORE_PIN_ATTEMPTS) when it fails. Checked by Vonage Verify, or by the bridge for PINs it sent itself.' });
  api.post('/2fa/2/pin/:pinId/verify', wrap(async (req, res) => {
    const c = req.conn; const p = await state.hget(P(c), req.params.pinId); if (!p) throw notFound('PIN not found'); const code = String((req.body || {}).pin || ''); if (!code) throw bad('Bad request', { pin: ['must not be blank'] });
    if (req.dry) return res.json(core.dryView([{ request: { authentication: 'Bearer <application JWT>', method: 'POST', url: `${API}/v2/verify/${p.requestId}`, body: { code } } }]));
    const a = await state.hget(A(c), p.applicationId) || { configuration: DEF }; const out = (verified, extra) => res.json(Object.assign({ pinId: p.pinId, msisdn: p.to, verified, attemptsRemaining: Math.max(0, (p.max || 3) - (p.attempts || 0)) }, extra || {}));
    if (p.verified) return a.configuration.allowMultiplePinVerifications === false ? out(false, { pinError: 'PIN_ALREADY_VERIFIED' }) : (code === p.okCode ? out(true) : out(false, { pinError: 'WRONG_PIN' }));
    if (Date.now() > (p.expiresAt || 0)) return out(false, { pinError: 'TTL_EXPIRED' });
    if ((p.attempts || 0) >= (p.max || 3)) return out(false, { pinError: 'NO_MORE_PIN_ATTEMPTS' });
    if (p.mode === 'exact') {
      if (core.sha(p.pinId + ':' + code.toUpperCase()) === p.pinHash) { p.verified = true; p.verifiedAt = Date.now(); p.okCode = code; await state.hset(P(c), p.pinId, p); core.activity(c, { kind: '2fa', dir: 'report', ok: true, note: 'code verified' }); return out(true); }
      p.attempts = (p.attempts || 0) + 1; await state.hset(P(c), p.pinId, p); return out(false, { pinError: p.attempts >= (p.max || 3) ? 'NO_MORE_PIN_ATTEMPTS' : 'WRONG_PIN' });
    }
    const r = await vonage(c, { url: `${API}/v2/verify/${p.requestId}`, auth: 'jwt', body: { code } });
    if (r.ok) { p.verified = true; p.verifiedAt = Date.now(); p.okCode = code; await state.hset(P(c), p.pinId, p); core.activity(c, { kind: '2fa', dir: 'report', ok: true, note: 'code verified' }); return out(true); }
    p.attempts = (p.attempts || 0) + 1; await state.hset(P(c), p.pinId, p);
    if (r.status === 410) return out(false, { pinError: 'NO_MORE_PIN_ATTEMPTS' }); if (r.status === 404) return out(false, { pinError: 'TTL_EXPIRED' });
    return out(false, { pinError: 'WRONG_PIN' });
  }));
  F({ method: 'GET', path: '/2fa/2/applications/{appId}/verifications', title: 'Get 2FA verification status', level: 'full', vonage: 'Kept by the bridge' });
  api.get('/2fa/2/applications/:appId/verifications', wrap(async (req, res) => { const q = req.query; const d = digits(q.msisdn); if (!d) throw bad('Bad request', { msisdn: ['must not be blank'] }); let list = Object.values(await state.hall(P(req.conn))).filter((p) => p.applicationId === req.params.appId && p.to === d); if (q.verified != null) list = list.filter((p) => String(!!p.verified) === String(q.verified)); res.json({ verifications: list.sort((a, b) => b.sentAt - a.sentAt).map((p) => clean({ msisdn: p.to, verified: !!p.verified, verifiedAt: p.verifiedAt ? Math.floor(p.verifiedAt / 1000) : undefined, sentAt: Math.floor(p.sentAt / 1000) })) }); }));

  // =====================================================================================================
  // Number Lookup -> Number Insight
  // =====================================================================================================
  const L = (o) => feature(Object.assign({ channel: 'Number lookup (Number Insight)' }, o));
  async function lookup(c, number, level) {
    const r = await vonage(c, { method: 'GET', url: `${API}/ni/${level}/json`, auth: 'query', query: { number: digits(number) } }); const d = r.data || {}; const ok = r.ok && Number(d.status) === 0; const net = d.current_carrier || d.original_carrier || {}; const orig = d.original_carrier || {};
    const out = { to: digits(number), mccMnc: net.network_code || undefined, originalNetwork: clean({ networkName: orig.name, networkPrefix: undefined, countryName: d.country_name, countryPrefix: d.country_prefix }), ported: d.ported ? /^ported$/i.test(d.ported) : undefined, roaming: d.roaming && typeof d.roaming === 'object' ? /^roaming$/i.test(d.roaming.status || '') : undefined,
      status: ok ? Object.assign({}, ST.DELIVERED_TO_HANDSET, { description: 'Message delivered to handset' }) : ST.UNDELIVERABLE_NOT_DELIVERED, error: ok ? ER.NO_ERROR : Object.assign({}, d.reachable === 'absent' ? ER.ABSENT_SUBSCRIBER : ER.UNKNOWN_SUBSCRIBER, { description: d.status_message || 'Number could not be looked up' }) };
    if (ok && /^(unknown|undeliverable|absent|bad_number|blacklisted)$/i.test(d.reachable || '') ) { out.status = ST.UNDELIVERABLE_NOT_DELIVERED; out.error = /absent/i.test(d.reachable) ? ER.ABSENT_SUBSCRIBER : ER.UNKNOWN_SUBSCRIBER; }
    return clean(out);
  }
  const level = (c) => ((c.options || {}).lookup === 'advanced' ? 'advanced' : 'standard');
  L({ method: 'POST', path: '/number/1/query', title: 'Number Context lookup', level: 'partial', vonage: 'Number Insight GET /ni/standard/json', notes: 'Returns network (mccMnc), original network name, country and ported flag. Roaming and reachability need Number Insight Advanced (connection option). IMSI and serving MSC are not available. Each number is one paid lookup.' });
  api.post('/number/1/query', wrap(async (req, res) => { const c = req.conn; const to = [].concat((req.body || {}).to || []); if (!to.length) throw bad('Bad request', { to: ['must not be empty'] }); if (to.length > 100) throw bad('Bad request', { to: ['at most 100 numbers per request'] });
    if (req.dry) return res.json(core.dryView(to.map((n) => ({ request: { authentication: 'API key and secret', method: 'GET', url: `${API}/ni/${level(c)}/json`, query: { number: digits(n) } } }))));
    const results = []; for (const n of to) results.push(await lookup(c, n, level(c))); res.json({ bulkId: rid(9), results }); }));
  L({ method: 'POST', path: '/number/1/notify', title: 'Number Context lookup (async)', level: 'partial', vonage: 'Number Insight, result posted to notifyUrl', notes: 'Same data as the synchronous lookup, sent to notifyUrl.' });
  api.post('/number/1/notify', wrap(async (req, res) => { const c = req.conn; const b = req.body || {}; const to = [].concat(b.to || []); if (!to.length) throw bad('Bad request', { to: ['must not be empty'] }); if (!/^https?:\/\//i.test(b.notifyUrl || '')) throw bad('Bad request', { notifyUrl: ['must be a valid URL'] });
    const bulkId = rid(9); const ids = to.map(() => rid(16)); res.json({ bulkId, results: to.map((n, i) => ({ to: digits(n), status: ST.PENDING_WAITING_DELIVERY, messageId: ids[i] })) });
    (async () => { const results = []; for (let i = 0; i < to.length; i++) results.push(Object.assign(await lookup(c, to[i], level(c)), { messageId: ids[i], bulkId })); core.forward(c, b.notifyUrl, { results }, 'number lookup', b.notifyContentType); })().catch((e) => core.log('[lookup]', e.message)); }));
  L({ method: 'GET', path: '/number/1/logs', title: 'Get Number Context logs', level: 'none', vonage: 'No equivalent', notes: 'Answers an empty list.' });
  api.get('/number/1/logs', wrap(async (req, res) => res.json({ results: [] })));
};
