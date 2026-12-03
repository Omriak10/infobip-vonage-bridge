'use strict';
// Infobip SMS API -> Vonage SMS. Sends go to the Vonage SMS API (or the Messages API when the connection
// is set to it); delivery reports and incoming SMS come back in Infobip's shapes.
const T = require('./text');
module.exports = ({ app, api, hooks, core }) => {
  const { ST, ER, ibDate, wrap, bad, feature, digits, rid, BASE, REST, API } = core;
  const F = (o) => feature(Object.assign({ channel: 'SMS' }, o));

  // ---------- translate one Infobip message+destination into a Vonage request ----------
  // m: normalised message { from, text | binary{hex,dataCoding,esmClass}, flash, transliteration, languageCode, validityMin, regional, entityId, applicationId, campaignReferenceId }
  function toVonage(c, m, to, id) {
    const from = String(m.from || (c.senders || {}).sms || '').trim(); if (!from) throw bad('A sender is required: set "from" in the request or a default SMS sender on the connection');
    const dest = digits(to); if (dest.length < 7 || dest.length > 15) return { reject: 'REJECTED_PREFIX_MISSING' };
    const dlt = (m.regional && m.regional.indiaDlt) || null;
    const ttlMs = m.validityMin ? Math.max(20000, Math.min(604800000, Math.round(m.validityMin * 60000))) : null;
    if (m.binary) {
      let hex = String(m.binary.hex || '').replace(/\s+/g, ''); if (!/^([0-9a-f]{2})+$/i.test(hex)) throw bad('binary.hex must be a hexadecimal string with two digits per byte');
      let udh = ''; if (Number(m.binary.esmClass) & 0x40) { const n = parseInt(hex.slice(0, 2), 16); udh = hex.slice(0, (n + 1) * 2); hex = hex.slice((n + 1) * 2); }
      if (Number(m.binary.dataCoding) === 8 && !udh) { // UCS-2 payload sent as "binary": it is really text
        const text = Buffer.from(hex, 'hex').swap16().toString('utf16le');
        return { parts: T.count(text).parts, vreq: { url: `${REST}/sms/json`, auth: 'form', form: smsForm(c, { from, to: dest, text, type: 'unicode', ttl: ttlMs, id, flash: m.flash, dlt }) }, parser: 'smsapi' };
      }
      return { parts: 1, vreq: { url: `${REST}/sms/json`, auth: 'form', form: smsForm(c, { from, to: dest, type: 'binary', body: hex, udh: udh || undefined, ttl: ttlMs, id, dlt }) }, parser: 'smsapi' };
    }
    let text = String(m.text == null ? '' : m.text); if (!text) throw bad('Message text is required');
    if (m.transliteration) text = T.transliterate(text, m.transliteration);
    const cnt = T.count(text);
    if ((c.options || {}).smsVia === 'messages' && !m.flash) {
      const body = { message_type: 'text', channel: 'sms', to: dest, from, text, client_ref: String(id).slice(0, 100), webhook_url: core.hookUrls(c).messagesStatus };
      if (ttlMs) body.ttl = Math.round(ttlMs / 1000);
      const sms = {}; if (cnt.encoding === 'UCS2') sms.encoding_type = 'unicode'; if (dlt) { if (dlt.principalEntityId) sms.entity_id = dlt.principalEntityId; if (dlt.contentTemplateId) sms.content_id = dlt.contentTemplateId; } if (Object.keys(sms).length) body.sms = sms;
      return { parts: cnt.parts, vreq: { url: `${API}/v1/messages`, auth: 'jwt', body }, parser: 'messages' };
    }
    return { parts: cnt.parts, vreq: { url: `${REST}/sms/json`, auth: 'form', form: smsForm(c, { from, to: dest, text, type: cnt.encoding === 'UCS2' ? 'unicode' : 'text', ttl: ttlMs, id, flash: m.flash, dlt }) }, parser: 'smsapi' };
  }
  // The SMS API refuses callback addresses longer than about 100 characters, so delivery reports use a short route.
  const shortDlr = (c) => { const u = `${BASE}/d/${c.id}${c.hookSecret.slice(0, 10)}`; return u.length <= 100 ? u : null; };
  function smsForm(c, o) {
    const f = { from: o.from, to: o.to, type: o.type, 'status-report-req': 1, 'client-ref': String(o.id).slice(0, 100) };
    if (o.text != null) f.text = o.text; if (o.body) f.body = o.body; if (o.udh) f.udh = o.udh; if (o.ttl) f.ttl = o.ttl; if (o.flash) f['message-class'] = 0;
    const cb = shortDlr(c); if (cb) f.callback = cb;
    if (o.dlt) { if (o.dlt.principalEntityId) f['entity-id'] = o.dlt.principalEntityId; if (o.dlt.contentTemplateId) f['content-id'] = o.dlt.contentTemplateId; }
    return f;
  }
  core.smsToVonage = toVonage;

  // ---------- shared send: builds pipeline items from normalised messages ----------
  // msgs: [{ ...message fields, destinations:[{to,messageId}], notifyUrl, notifyContentType, callbackData, intermediate, notify, sendAt, window }]
  async function send(req, msgs, o) { // o: { v:2|3, bulkId, speed, sendAt, includeCount }
    const c = req.conn; const bulkId = String(o.bulkId || rid(9)); const out = [];
    const groups = new Map(); // messages with the same schedule travel together
    for (const m of msgs) {
      if (!Array.isArray(m.destinations) || !m.destinations.length) throw bad('Each message needs at least one destination', { 'messages[0].destinations': 'size must be between 1 and 2147483647' });
      for (const d of m.destinations) {
        const id = String((d && d.messageId) || rid(16)); const to = d && d.to; const tr = toVonage(c, m, to, id);
        if (tr.reject) { out.push({ id, to: String(to || ''), status: ST[tr.reject], parts: 0 }); continue; }
        const rec = { channel: 'sms', family: 'sms', fmt: o.v === 3 ? 'sms3' : 'sms2', parts: tr.parts, notifyUrl: m.notifyUrl || '', notifyContentType: m.notifyContentType || '', callbackData: m.callbackData, intermediate: !!m.intermediate, notify: m.notify, text: m.text, entityId: m.entityId, applicationId: m.applicationId, campaignReferenceId: m.campaignReferenceId };
        const key = JSON.stringify([m.sendAt || o.sendAt || '', m.window || null]);
        if (!groups.has(key)) groups.set(key, { sendAt: m.sendAt || o.sendAt, window: m.window, items: [] });
        groups.get(key).items.push({ id, to: digits(to), from: tr.vreq.form ? tr.vreq.form.from : tr.vreq.body.from, bulkId, vreq: tr.vreq, parser: tr.parser, rec });
        out.push({ id, to: digits(to), pending: true, parts: tr.parts });
      }
    }
    let dry = null; const byId = new Map();
    for (const g of groups.values()) { const r = await core.dispatch(c, g.items, { dry: req.dry, sendAt: g.sendAt, window: g.window, speed: o.speed, bulkId }); if (r.dry) { dry = dry || { bridge: r.dry.bridge, note: r.dry.note, vonageRequests: [] }; dry.vonageRequests.push(...r.dry.vonageRequests); } else for (const x of r.results) byId.set(x.id, x); }
    if (dry) return dry;
    const messages = out.map((x) => { const r = byId.get(x.id) || x; const status = r.status || ST.PENDING_ACCEPTED; const parts = r.parts != null ? r.parts : x.parts;
      return o.v === 3 ? Object.assign({ messageId: x.id, status, destination: x.to }, o.includeCount ? { details: { messageCount: parts } } : {}) : Object.assign({ messageId: x.id, status, to: x.to }, o.includeCount ? { smsCount: parts } : {}); });
    return { bulkId, messages };
  }
  const mins = (vp) => vp == null ? null : typeof vp === 'object' ? Number(vp.amount) * ({ SECONDS: 1 / 60, MINUTES: 1, HOURS: 60 }[String(vp.timeUnit || 'MINUTES').toUpperCase()] || 1) : Number(vp);

  // ---------- POST /sms/3/messages ----------
  F({ method: 'POST', path: '/sms/3/messages', title: 'Send SMS message', level: 'full', vonage: 'SMS API POST /sms/json (or Messages API POST /v1/messages)', notes: 'Text, binary, flash, transliteration, validity period, India DLT ids, scheduling (sendAt), delivery time window and sending speed limit (the last three are run by the bridge). Ignored: URL shortening and click tracking, conversion tracking, national-language shift tables (the text is sent as Unicode instead), Turkey IYS and South Korea fields.' });
  api.post('/sms/3/messages', wrap(async (req, res) => {
    res.locals.unified = true; const b = req.body || {}; if (!Array.isArray(b.messages) || !b.messages.length) throw bad('messages must contain at least one message', { violations: [{ property: 'messages', violation: 'size must be between 1 and 2147483647' }] });
    const sch = (b.options && b.options.schedule) || {};
    const msgs = b.messages.map((m) => { const ct = m.content || {}, op = m.options || {}, wh = m.webhooks || {}, dl = wh.delivery || {}, pf = op.platform || {};
      return { from: m.sender, text: ct.text, binary: ct.hex ? ct : null, flash: !!op.flash, transliteration: ct.transliteration, languageCode: ct.language && ct.language.languageCode, validityMin: mins(op.validityPeriod), regional: op.regional, window: op.deliveryTimeWindow, destinations: m.destinations,
        notifyUrl: dl.url, intermediate: dl.intermediateReport, notify: dl.notify, notifyContentType: wh.contentType, callbackData: wh.callbackData, entityId: pf.entityId, applicationId: pf.applicationId, campaignReferenceId: op.campaignReferenceId }; });
    res.json(await send(req, msgs, { v: 3, bulkId: sch.bulkId, sendAt: sch.sendAt, speed: sch.sendingSpeedLimit, includeCount: !!(b.options && b.options.includeSmsCountInResponse) }));
  }));
  // ---------- POST /sms/2/text/advanced and /sms/2/binary/advanced ----------
  const v2msg = (m) => ({ from: m.from, text: m.text, binary: m.binary || null, flash: !!m.flash, transliteration: m.transliteration, languageCode: m.language && m.language.languageCode, validityMin: mins(m.validityPeriod), regional: m.regional, window: m.deliveryTimeWindow, sendAt: m.sendAt, destinations: m.destinations,
    notifyUrl: m.notifyUrl, intermediate: m.intermediateReport, notifyContentType: m.notifyContentType, callbackData: m.callbackData, entityId: m.entityId, applicationId: m.applicationId, campaignReferenceId: m.campaignReferenceId });
  for (const p of ['/sms/2/text/advanced', '/sms/2/binary/advanced', '/sms/1/text/advanced', '/sms/1/binary/advanced']) {
    F({ method: 'POST', path: p, title: p.includes('binary') ? 'Send binary SMS message' : 'Send SMS message', level: 'full', vonage: 'SMS API POST /sms/json', notes: p.startsWith('/sms/1') ? 'Older path, same body as version 2.' : 'Same coverage as /sms/3/messages, in the version 2 body and response shape (to, smsCount).' });
    api.post(p, wrap(async (req, res) => { const b = req.body || {}; if (!Array.isArray(b.messages) || !b.messages.length) throw bad('Bad request', { validationErrors: { messages: ['size must be between 1 and 2147483647'] } });
      res.json(await send(req, b.messages.map(v2msg), { v: 2, bulkId: b.bulkId, speed: b.sendingSpeedLimit, includeCount: !!b.includeSmsCountInResponse })); }));
  }
  // ---------- legacy single / multi ----------
  for (const p of ['/sms/1/text/single', '/sms/2/text/single']) {
    F({ method: 'POST', path: p, title: 'Send single SMS (legacy)', level: 'full', vonage: 'SMS API POST /sms/json', notes: 'Body { from, to (one number or a list), text }.' });
    api.post(p, wrap(async (req, res) => { const b = req.body || {}; const to = [].concat(b.to || []); if (!to.length) throw bad('to is required'); res.json(await send(req, [{ from: b.from, text: b.text, transliteration: b.transliteration, destinations: to.map((t) => ({ to: t })) }], { v: 2, includeCount: true })); }));
  }
  F({ method: 'POST', path: '/sms/1/text/multi', title: 'Send several SMS (legacy)', level: 'full', vonage: 'SMS API POST /sms/json', notes: 'Body { messages: [{ from, to, text }] }.' });
  api.post('/sms/1/text/multi', wrap(async (req, res) => { const b = req.body || {}; res.json(await send(req, (b.messages || []).map((m) => ({ from: m.from, text: m.text, destinations: [].concat(m.to || []).map((t) => ({ to: t })) })), { v: 2, includeCount: true })); }));
  // ---------- GET query sends ----------
  const qsend = (v) => wrap(async (req, res) => {
    if (v === 3) res.locals.unified = true; const q = req.query; const to = [].concat(q.to || []).flatMap((x) => String(x).split(',')).filter(Boolean); if (!to.length) throw bad('to is required');
    const regional = q.indiaDltPrincipalEntityId ? { indiaDlt: { principalEntityId: q.indiaDltPrincipalEntityId, contentTemplateId: q.indiaDltContentTemplateId } } : null;
    res.json(await send(req, [{ from: q.from, text: q.text, flash: /^true$/i.test(q.flash || ''), transliteration: q.transliteration, validityMin: q.validityPeriod ? Number(q.validityPeriod) : null, sendAt: q.sendAt, regional, destinations: to.map((t) => ({ to: t })), notifyUrl: q.notifyUrl, notifyContentType: q.notifyContentType, callbackData: q.callbackData, intermediate: /^true$/i.test(q.intermediateReport || '') }], { v, bulkId: q.bulkId, includeCount: true }));
  });
  F({ method: 'GET', path: '/sms/3/text/query', title: 'Send SMS message over query parameters', level: 'full', vonage: 'SMS API POST /sms/json' });
  api.get('/sms/3/text/query', qsend(3));
  F({ method: 'GET', path: '/sms/1/text/query', title: 'Send SMS message over query parameters (deprecated)', level: 'full', vonage: 'SMS API POST /sms/json', notes: 'Authenticates with username and password in the query, as Infobip does: put the bridge key in password.' });
  api.get('/sms/1/text/query', qsend(2));

  // ---------- preview ----------
  F({ method: 'POST', path: '/sms/1/preview', title: 'Preview SMS message', level: 'full', vonage: 'Calculated by the bridge', notes: 'Counts GSM-7 and Unicode parts and applies transliteration. National-language shift tables are not modelled.' });
  api.post('/sms/1/preview', wrap(async (req, res) => { const b = req.body || {}; if (!b.text) throw bad('text is required');
    const pv = (text, configuration) => { const c = T.count(text); return { textPreview: text, messageCount: c.parts, charactersRemaining: c.remaining, configuration }; };
    const previews = [pv(String(b.text), {})]; if (b.transliteration) previews.push(pv(T.transliterate(b.text, b.transliteration), { transliteration: b.transliteration })); if (b.languageCode) previews.push(pv(String(b.text), { language: { languageCode: b.languageCode } }));
    res.json({ originalText: String(b.text), previews }); }));

  // ---------- scheduled bulks ----------
  const needBulk = (req) => { const id = String(req.query.bulkId || ''); if (!id) throw bad('bulkId is required'); return id; };
  F({ method: 'GET', path: '/sms/1/bulks', title: 'Get scheduled SMS messages', level: 'full', vonage: 'Bridge scheduler' }); api.get('/sms/1/bulks', wrap(async (req, res) => res.json(await core.bulk.get(req.conn, needBulk(req)))));
  F({ method: 'PUT', path: '/sms/1/bulks', title: 'Reschedule SMS messages', level: 'full', vonage: 'Bridge scheduler' }); api.put('/sms/1/bulks', wrap(async (req, res) => res.json(await core.bulk.move(req.conn, needBulk(req), (req.body || {}).sendAt))));
  F({ method: 'GET', path: '/sms/1/bulks/status', title: 'Get scheduled SMS messages status', level: 'full', vonage: 'Bridge scheduler' }); api.get('/sms/1/bulks/status', wrap(async (req, res) => res.json(await core.bulk.status(req.conn, needBulk(req)))));
  F({ method: 'PUT', path: '/sms/1/bulks/status', title: 'Update scheduled SMS messages status', level: 'full', vonage: 'Bridge scheduler', notes: 'PAUSED, PENDING (resume) and CANCELED.' }); api.put('/sms/1/bulks/status', wrap(async (req, res) => res.json(await core.bulk.setStatus(req.conn, needBulk(req), (req.body || {}).status))));

  // ---------- report builders ----------
  const common = (rec, ev) => ({ bulkId: rec.bulkId, messageId: rec.id, to: rec.to, sentAt: ibDate(rec.sentAt), doneAt: ibDate(ev.doneAt || rec.doneAt), mccMnc: ev.mccMnc || rec.network || undefined, callbackData: rec.callbackData, price: core.price(rec, ev), status: ev.status, error: ev.error });
  core.reportBuilders.sms2 = (rec, ev) => Object.assign(common(rec, ev), { from: rec.from, smsCount: rec.parts || 1, entityId: rec.entityId, applicationId: rec.applicationId, campaignReferenceId: rec.campaignReferenceId });
  core.reportBuilders.sms3 = (rec, ev) => Object.assign(common(rec, ev), { sender: rec.from, messageCount: rec.parts || 1, platform: rec.entityId || rec.applicationId ? { entityId: rec.entityId, applicationId: rec.applicationId } : undefined, campaignReferenceId: rec.campaignReferenceId });

  // ---------- Vonage SMS API delivery receipt -> Infobip report ----------
  const DLR_ERR = { 0: ER.NO_ERROR, 1: ER.UNSPECIFIED, 2: ER.ABSENT_SUBSCRIBER, 3: ER.UNKNOWN_SUBSCRIBER, 4: ER.CALL_BARRED, 5: ER.UNSPECIFIED, 6: ER.ANTI_SPAM, 7: ER.ABSENT_SUBSCRIBER, 8: ER.SYSTEM_FAILURE, 9: ER.ILLEGAL_SUBSCRIBER, 10: ER.UNSPECIFIED, 11: ER.UNSPECIFIED, 12: ER.ABSENT_SUBSCRIBER, 13: ER.CALL_BARRED, 14: ER.CALL_BARRED, 15: ER.UNSPECIFIED, 50: ER.ANTI_SPAM, 51: ER.ANTI_SPAM, 52: ER.ANTI_SPAM, 53: ER.CALL_BARRED, 54: ER.CALL_BARRED, 99: ER.SYSTEM_FAILURE };
  const DLR_TEXT = { 1: 'Unknown', 2: 'Absent subscriber, temporary', 3: 'Absent subscriber, permanent', 4: 'Call barred by user', 5: 'Portability error', 6: 'Anti-spam rejection', 7: 'Handset busy', 8: 'Network error', 9: 'Illegal number', 10: 'Illegal message', 11: 'Unroutable', 12: 'Destination unreachable', 13: 'Subscriber age restriction', 14: 'Number blocked by carrier', 15: 'Prepaid insufficient funds', 50: 'Entity filter', 51: 'Header filter', 52: 'Content filter', 53: 'Consent filter', 54: 'Regulation error', 99: 'General error' };
  async function onDlr(c, b) {
    const vid = b.messageId || b.message_id || b['message-id']; if (!vid) return;
    const rec = await core.regByVonage(vid); if (!rec) { core.log('[sms dlr] receipt for an unknown message', String(vid).slice(0, 8), b.status); return; }
    const st = String(b.status || '').toLowerCase(); const code = Number(b['err-code'] || 0); core.log('[sms dlr]', rec.id.slice(0, 12), st, code || '');
    const ts = b['message-timestamp'] ? b['message-timestamp'].replace(' ', 'T') + 'Z' : Date.now();
    const base = { doneAt: ts, mccMnc: b['network-code'] || rec.network, price: b.price != null && rec.parts > 1 ? Number(b.price) : b.price };
    const err = Object.assign({}, DLR_ERR[code] || ER.UNSPECIFIED, code ? { description: `${DLR_TEXT[code] || 'Error'} (Vonage delivery code ${code})` } : {});
    if (st === 'accepted' || st === 'buffered') return core.report(c, rec, Object.assign(base, { status: st === 'buffered' ? ST.PENDING_WAITING_DELIVERY : ST.PENDING_ENROUTE }));
    if (st === 'delivered') return core.report(c, rec, Object.assign(base, { status: ST.DELIVERED_TO_HANDSET, final: true }));
    if (st === 'expired') return core.report(c, rec, Object.assign(base, { status: ST.EXPIRED_EXPIRED, error: err, final: true }));
    if (st === 'rejected') return core.report(c, rec, Object.assign(base, { status: ST.UNDELIVERABLE_REJECTED_OPERATOR, error: err, final: true }));
    if (st === 'failed' || st === 'unknown') return core.report(c, rec, Object.assign(base, { status: ST.UNDELIVERABLE_NOT_DELIVERED, error: err, final: true }));
  }
  const dlrBody = (req) => Object.assign({}, req.query, req.body);
  hooks.all('/sms/dlr', async (req, res) => { res.status(200).end(); onDlr(req.conn, dlrBody(req)).catch((e) => core.log('[sms dlr]', e.message)); });
  app.all('/d/:tok', async (req, res) => { res.status(200).end(); try { const t = String(req.params.tok); const c = await core.getConn(t.slice(0, 11)); if (c && c.hookSecret.slice(0, 10) === t.slice(11)) await onDlr(c, dlrBody(req)); } catch (e) { core.log('[sms dlr]', e.message); } });

  // ---------- incoming SMS ----------
  const inboundResult = (o) => { const text = String(o.text || ''); const kw = o.keyword ? String(o.keyword) : (text.trim().split(/\s+/)[0] || '').toUpperCase(); const clean = kw && text.trim().toUpperCase().startsWith(kw.toUpperCase()) ? text.trim().slice(kw.length).trim() : text;
    return { messageId: String(o.id), from: digits(o.from) || String(o.from), to: digits(o.to) || String(o.to), text, cleanText: clean, keyword: kw, receivedAt: ibDate(o.at), smsCount: Number(o.parts) || 1, price: { pricePerMessage: 0, currency: 'EUR' } }; };
  hooks.all('/sms/inbound', async (req, res) => { res.status(200).end(); const b = dlrBody(req), c = req.conn; try {
    if (!b.msisdn || b.text == null) return; if (b.concat === 'true' && b['concat-part'] && b['concat-part'] !== b['concat-total']) { await core.state.hset(`cc:${c.id}`, `${b.msisdn}:${b['concat-ref']}:${b['concat-part']}`, { t: b.text, at: Date.now() }); return; }
    let text = b.text; if (b.concat === 'true') { const all = await core.state.hall(`cc:${c.id}`); const pre = `${b.msisdn}:${b['concat-ref']}:`; const keys = Object.keys(all).filter((k) => k.startsWith(pre)).sort((x, y) => Number(x.split(':')[2]) - Number(y.split(':')[2])); text = keys.map((k) => all[k].t).join('') + b.text; if (keys.length) await core.state.hdel(`cc:${c.id}`, keys); }
    const r = inboundResult({ id: b.messageId, from: b.msisdn, to: b.to, text, keyword: b.keyword, at: b['message-timestamp'] ? b['message-timestamp'].replace(' ', 'T') + 'Z' : Date.now(), parts: b['concat-total'] });
    core.activity(c, { kind: 'sms', dir: 'inbound', ok: true, note: 'from ' + String(b.msisdn).slice(0, 5) + '...' });
    const sub = core.subTarget ? core.subTarget(c, 'sms', 'inbound') : null; const num = (c.numfwd || {})[digits(b.to)]; const url = (num && num.url) || (sub && sub.url) || (c.forward || {}).inboundUrl; if (url) core.forward(c, url, { results: [r], messageCount: 1, pendingMessageCount: 0 }, 'sms inbound', null, sub && !(num && num.url) ? sub.headers : null); await core.repPut(c, 'sms:in', r);
  } catch (e) { core.log('[sms inbound]', e.message); } });
  core.inboundBuilders.sms = async (c, b) => ({ family: 'sms:in', result: inboundResult({ id: b.message_uuid, from: b.from, to: b.to, text: b.text, keyword: b.sms && b.sms.keyword, at: b.timestamp, parts: b.sms && b.sms.num_messages }) });

  // ---------- pull: reports, inbox, logs ----------
  const lim = (req, d) => Math.max(1, Math.min(1000, Number(req.query.limit) || d));
  const many = (v) => [].concat(v || []).flatMap((x) => String(x).split(',')).filter(Boolean);
  for (const v of [1, 3]) {
    F({ method: 'GET', path: `/sms/${v}/reports`, title: 'Get outbound SMS message delivery reports', level: 'full', vonage: 'Built from Vonage delivery receipts', notes: 'Each report is returned once, as on Infobip.' });
    api.get(`/sms/${v}/reports`, wrap(async (req, res) => { if (v === 3) res.locals.unified = true; const q = req.query; const want = v === 3 ? 'sender' : 'from';
      res.json({ results: await core.repTake(req.conn, 'sms', lim(req, 50), (r) => (want in r) && (!q.bulkId || r.bulkId === q.bulkId) && (!q.messageId || r.messageId === q.messageId)) }); }));
    F({ method: 'GET', path: `/sms/${v}/logs`, title: 'Get outbound SMS message logs', level: 'partial', vonage: 'Bridge message registry', notes: 'Covers what was sent through the bridge in the last 8 days. Cursor paging is not offered.' });
    api.get(`/sms/${v}/logs`, wrap(async (req, res) => { if (v === 3) res.locals.unified = true; const q = req.query; const ids = many(q.messageId), bulks = many(q.bulkId); const since = q.sentSince ? new Date(q.sentSince).getTime() : 0, until = q.sentUntil ? new Date(q.sentUntil).getTime() : Infinity;
      const rows = (await core.regRecent(req.conn, 8)).filter((r) => r.channel === 'sms' && (!ids.length || ids.includes(r.id)) && (!bulks.length || bulks.includes(r.bulkId)) && (!(q.from || q.sender) || r.from === (q.from || q.sender)) && (!(q.to || q.destination) || r.to === digits(q.to || q.destination)) && r.sentAt >= since && r.sentAt <= until && (!q.generalStatus || (r.state || 'PENDING') === String(q.generalStatus).toUpperCase()))
        .sort((a, b) => b.sentAt - a.sentAt).slice(0, lim(req, 50));
      res.json({ results: rows.map((r) => { const ev = { status: r.final ? r.final.status : r.state === 'REJECTED' ? (ST[r.rejectStatus] || ST.REJECTED_NETWORK) : ST.PENDING_ENROUTE, error: r.final ? r.final.error : ER.NO_ERROR, doneAt: r.doneAt || r.sentAt };
        const o = core.reportBuilders[v === 3 ? 'sms3' : 'sms2'](r, ev); delete o.callbackData; if (v === 3) { o.destination = o.to; delete o.to; o.content = { text: r.text }; } else o.text = r.text; return o; }) }); }));
  }
  F({ method: 'GET', path: '/sms/1/inbox/reports', title: 'Get inbound SMS messages', level: 'full', vonage: 'Built from Vonage inbound webhooks', notes: 'Needs the number linked to the bridge application (or its inbound address pointed at the bridge).' });
  api.get('/sms/1/inbox/reports', wrap(async (req, res) => { const results = await core.repTake(req.conn, 'sms:in', lim(req, 50)); const pending = await core.state.llen(`rep:${req.conn.id}:sms:in`); res.json({ results, messageCount: results.length, pendingMessageCount: pending }); }));
  F({ method: 'POST', path: '/ct/1/log/end/{messageId}', title: 'Confirm conversion', level: 'none', vonage: 'No equivalent', notes: 'Accepted and ignored so existing code does not break.' });
  api.post('/ct/1/log/end/:messageId', wrap(async (req, res) => res.json({ processKey: String(req.params.messageId) })));
};
