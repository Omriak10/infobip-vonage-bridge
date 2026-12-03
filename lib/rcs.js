'use strict';
// Infobip RCS API -> Vonage Messages API (RCS channel). Content travels as Google RBM "contentMessage" objects
// through Vonage's custom message type, which carries text, files, rich cards, carousels and every suggestion type.
module.exports = ({ app, api, hooks, core }) => {
  const { ST, ibDate, wrap, bad, notSupported, feature, digits, rid, API } = core;
  const F = (o) => feature(Object.assign({ channel: 'RCS' }, o));
  const up = (s) => String(s || '').toUpperCase();
  function clean(o) { for (const k of Object.keys(o)) { const v = o[k]; if (v == null || (Array.isArray(v) && !v.length)) delete o[k]; } return o; }
  const need = (v, name) => { if (v == null || v === '') throw bad('Bad request', { [name]: ['must not be blank'] }); return v; };

  // ---------- Infobip suggestion -> RBM suggestion ----------
  function suggestion(s) {
    const t = up(s.type); const text = String(need(s.text, 'suggestions.text')).slice(0, 25); const postbackData = String(s.postbackData == null ? text : s.postbackData);
    if (t === 'REPLY') return { reply: { text, postbackData } };
    const action = { text, postbackData };
    if (t === 'OPEN_URL') { action.openUrlAction = clean({ url: /^https?:\/\//i.test(s.url || '') ? s.url : 'https://' + need(s.url, 'suggestions.url'), application: up(s.application) === 'WEBVIEW' ? 'WEBVIEW' : undefined, webviewViewMode: up(s.application) === 'WEBVIEW' ? (up(s.webviewViewMode) || 'FULL') : undefined }); }
    else if (t === 'DIAL_PHONE') action.dialAction = { phoneNumber: '+' + digits(need(s.phoneNumber, 'suggestions.phoneNumber')) };
    else if (t === 'SHOW_LOCATION') action.viewLocationAction = clean({ latLong: { latitude: Number(s.latitude), longitude: Number(s.longitude) }, label: s.label });
    else if (t === 'REQUEST_LOCATION') action.shareLocationAction = {};
    else if (t === 'CREATE_CALENDAR_EVENT') action.createCalendarEventAction = clean({ startTime: s.startTime, endTime: s.endTime, title: s.title, description: s.description });
    else throw bad('Bad request', { 'suggestions.type': ['must be one of REPLY, OPEN_URL, DIAL_PHONE, SHOW_LOCATION, REQUEST_LOCATION, CREATE_CALENDAR_EVENT'] });
    return { action };
  }
  const sugg = (list) => (Array.isArray(list) && list.length ? list.map(suggestion) : undefined);
  const cardContent = (c) => clean({
    title: c.title, description: c.description,
    media: c.media && c.media.file ? { height: up(c.media.height) || 'MEDIUM', contentInfo: clean({ fileUrl: c.media.file.url, thumbnailUrl: c.media.thumbnail && c.media.thumbnail.url, forceRefresh: false }) } : undefined,
    suggestions: sugg(c.suggestions),
  });
  function content(c) {
    const t = up(c.type) || (c.text != null ? 'TEXT' : c.file ? 'FILE' : c.contents ? 'CAROUSEL' : c.content ? 'CARD' : '');
    if (t === 'TEXT') return { rich: !!(c.suggestions && c.suggestions.length), msg: clean({ text: String(need(c.text, 'content.text')), suggestions: sugg(c.suggestions) }) };
    if (t === 'FILE') return { rich: true, msg: clean({ contentInfo: clean({ fileUrl: need(c.file && c.file.url, 'content.file.url'), thumbnailUrl: c.thumbnail && c.thumbnail.url, forceRefresh: false }), suggestions: sugg(c.suggestions) }) };
    if (t === 'CARD') return { rich: true, msg: { richCard: { standaloneCard: { cardOrientation: up(c.orientation) || 'VERTICAL', thumbnailImageAlignment: up(c.alignment) || 'LEFT', cardContent: cardContent(need(c.content, 'content.content')) } } } };
    if (t === 'CAROUSEL') return { rich: true, msg: { richCard: { carouselCard: { cardWidth: up(c.cardWidth) || 'MEDIUM', cardContents: need(c.contents, 'content.contents').map(cardContent) } } } };
    if (t === 'PROVIDER_TEMPLATE') throw notSupported('Provider templates are registered with Infobip\'s RCS provider and do not exist on Vonage. Send the content itself instead.');
    throw bad('Bad request', { 'content.type': ['must be one of TEXT, FILE, CARD, CAROUSEL'] });
  }
  core.rcsContent = content;

  // m: normalised { from, to, messageId, content, ttlSec, smsFailover{from,text}, notifyUrl, seenUrl, callbackData, entityId, applicationId, campaignReferenceId, fmt }
  function item(c, m, bulkId) {
    const from = String(m.from || (c.senders || {}).rcs || '').trim(); if (!from) throw bad('Bad request', { sender: ['must not be blank: set it in the request or a default RCS agent on the connection'] });
    const to = digits(need(m.to, 'to')); const id = String(m.messageId || rid(16)); const ct = content(m.content || {});
    const body = { channel: 'rcs', to, from, client_ref: id.slice(0, 100), webhook_url: core.hookUrls(c).messagesStatus, message_type: 'custom', custom: { contentMessage: ct.msg } };
    if (!ct.rich) { body.message_type = 'text'; body.text = ct.msg.text; delete body.custom; }
    if (m.ttlSec) body.ttl = Math.max(300, Math.min(2592000, Math.round(m.ttlSec)));
    const fo = m.smsFailover; if (fo && fo.text) body.failover = [{ message_type: 'text', channel: 'sms', to, from: String(fo.from || fo.sender || (c.senders || {}).sms || from), text: String(fo.text) }];
    return { id, to, from, bulkId, vreq: { url: `${API}/v1/messages`, auth: 'jwt', body }, parser: 'messages', rec: { channel: 'rcs', family: 'rcs', fmt: m.fmt || 'rcs2', parts: 1, notifyUrl: m.notifyUrl || '', seenUrl: m.seenUrl || '', callbackData: m.callbackData, entityId: m.entityId, applicationId: m.applicationId, campaignReferenceId: m.campaignReferenceId, rich: ct.rich, notifyContentType: m.notifyContentType } };
  }
  const secs = (amount, unit) => amount == null ? null : Number(amount) * ({ SECONDS: 1, MINUTES: 60, HOURS: 3600, DAYS: 86400 }[up(unit) || 'MINUTES'] || 60);

  // ---------- POST /rcs/2/messages ----------
  F({ method: 'POST', path: '/rcs/2/messages', title: 'Send RCS messages', level: 'full', vonage: 'Messages API POST /v1/messages (channel rcs)', notes: 'TEXT, FILE, CARD and CAROUSEL with all six suggestion types, validity period, SMS failover, scheduling, delivery time window and speed limit. Not available: PROVIDER_TEMPLATE and MMS failover.' });
  api.post('/rcs/2/messages', wrap(async (req, res) => {
    res.locals.unified = true; const b = req.body || {}; if (!Array.isArray(b.messages) || !b.messages.length) throw bad('Request cannot be processed.', { violations: [{ property: 'messages', violation: 'size must be between 1 and 2147483647' }] });
    const sch = (b.options && b.options.schedule) || {}; const bulkId = String(sch.bulkId || rid(9)); const groups = new Map(); const order = [];
    for (const m of b.messages) {
      const op = m.options || {}, wh = m.webhooks || {}, pf = op.platform || {};
      for (const d of need(m.destinations, 'destinations')) {
        const it = item(req.conn, { from: m.sender, to: d.to, messageId: d.messageId, content: m.content, ttlSec: op.validityPeriod ? secs(op.validityPeriod.amount, op.validityPeriod.timeUnit) : null, smsFailover: op.smsFailover, notifyUrl: wh.delivery && wh.delivery.url, seenUrl: wh.seen && wh.seen.url, notifyContentType: wh.contentType, callbackData: wh.callbackData, entityId: pf.entityId, applicationId: pf.applicationId, campaignReferenceId: op.campaignReferenceId, fmt: 'rcs2' }, bulkId);
        const key = JSON.stringify(op.deliveryTimeWindow || null); if (!groups.has(key)) groups.set(key, { window: op.deliveryTimeWindow, items: [] }); groups.get(key).items.push(it); order.push(it);
      }
    }
    const by = new Map(); let dry = null;
    for (const g of groups.values()) { const r = await core.dispatch(req.conn, g.items, { dry: req.dry, sendAt: sch.sendAt, window: g.window, speed: sch.sendingSpeedLimit, bulkId }); if (r.dry) { dry = dry || { bridge: r.dry.bridge, note: r.dry.note, vonageRequests: [] }; dry.vonageRequests.push(...r.dry.vonageRequests); } else for (const x of r.results) by.set(x.id, x); }
    if (dry) return res.json(dry);
    res.json({ bulkId, messages: order.map((it) => ({ messageId: it.id, status: (by.get(it.id) || {}).status || ST.PENDING_ACCEPTED, destination: it.to })) });
  }));

  // ---------- legacy /ott/rcs/1/message (+ bulk) ----------
  const legacy = (m) => ({ from: m.from, to: m.to, messageId: m.messageId, content: m.content, ttlSec: secs(m.validityPeriod, m.validityPeriodTimeUnit), smsFailover: m.smsFailover, notifyUrl: m.notifyUrl, callbackData: m.callbackData, entityId: m.entityId, applicationId: m.applicationId, fmt: 'rcs1' });
  const legacyOut = (it, x) => ({ to: it.to, messageCount: 1, messageId: it.id, status: x.status.groupId === 1 ? ST.PENDING_ENROUTE : x.status });
  F({ method: 'POST', path: '/ott/rcs/1/message', title: 'Send RCS message (deprecated)', level: 'full', vonage: 'Messages API POST /v1/messages (channel rcs)', notes: 'Older flat body; same content coverage as /rcs/2/messages.' });
  api.post('/ott/rcs/1/message', wrap(async (req, res) => { const it = item(req.conn, legacy(req.body || {}), ''); const r = await core.dispatch(req.conn, [it], { dry: req.dry }); if (r.dry) return res.json(r.dry); res.json({ messages: [legacyOut(it, r.results[0])] }); }));
  F({ method: 'POST', path: '/ott/rcs/1/message/bulk', title: 'Send bulk RCS message (deprecated)', level: 'full', vonage: 'Messages API POST /v1/messages (channel rcs)' });
  api.post('/ott/rcs/1/message/bulk', wrap(async (req, res) => { const list = (req.body && req.body.messages) || []; if (!list.length) throw bad('Bad request', { messages: ['size must be between 1 and 2147483647'] }); const items = list.map((m) => item(req.conn, legacy(m), '')); const r = await core.dispatch(req.conn, items, { dry: req.dry }); if (r.dry) return res.json(r.dry); res.json({ messages: items.map((it, i) => legacyOut(it, r.results[i])) }); }));
  for (const p of ['/ott/rcs/1/message/template', '/ott/rcs/1/message/template/bulk']) { F({ method: 'POST', path: p, title: 'Send RCS template message (deprecated)', level: 'none', vonage: 'No equivalent', notes: 'Provider templates do not exist on Vonage. Answers 501.' }); api.post(p, wrap(async () => { throw notSupported('RCS provider templates do not exist on Vonage. Send the content itself with /rcs/2/messages.'); })); }

  // ---------- reports ----------
  const rcsReport = (rec, ev) => ({ bulkId: rec.bulkId || '', price: Object.assign({ trafficType: rec.rich ? 'RICH_MEDIA' : 'BASIC' }, core.price(rec, ev)), status: ev.status, error: ev.error, messageId: rec.id, doneAt: ibDate(ev.doneAt || rec.doneAt), interactionType: rec.rich ? 'RICH_MEDIA_MESSAGE' : 'BASIC_MESSAGE', messageCount: 1, sentAt: ibDate(rec.sentAt), mccMnc: ev.mccMnc || rec.network || undefined, callbackData: rec.callbackData, to: rec.to, sender: rec.from, platform: rec.entityId || rec.applicationId ? { entityId: rec.entityId, applicationId: rec.applicationId } : undefined, campaignReferenceId: rec.campaignReferenceId });
  core.reportBuilders.rcs2 = rcsReport; core.reportBuilders.rcs1 = rcsReport;
  const rcsSeen = (rec, b) => ({ messageId: rec.id, from: rec.from, to: rec.to, sentAt: ibDate(rec.sentAt), seenAt: ibDate(b.timestamp), callbackData: rec.callbackData });
  core.seenBuilders.rcs2 = rcsSeen; core.seenBuilders.rcs1 = rcsSeen;
  F({ method: 'WEBHOOK', path: 'Delivery and seen reports', title: 'Receive RCS delivery reports / seen reports', level: 'full', vonage: 'Messages API status webhook', notes: 'Delivery reports go to webhooks.delivery.url (or notifyUrl), seen reports to webhooks.seen.url; both fall back to the addresses on the connection.' });
  F({ method: 'GET', path: '/rcs/2/reports', title: 'Get RCS delivery reports', level: 'full', vonage: 'Built from Vonage status webhooks', notes: 'Each report is returned once.' });
  api.get('/rcs/2/reports', wrap(async (req, res) => { res.locals.unified = true; const q = req.query; res.json({ results: await core.repTake(req.conn, 'rcs', Math.max(1, Math.min(1000, Number(q.limit) || 50)), (r) => (!q.bulkId || r.bulkId === q.bulkId) && (!q.messageId || r.messageId === q.messageId)) }); }));
  F({ method: 'GET', path: '/rcs/2/logs', title: 'Get RCS message logs', level: 'partial', vonage: 'Bridge message registry', notes: 'Covers what was sent through the bridge in the last 8 days.' });
  api.get('/rcs/2/logs', wrap(async (req, res) => { res.locals.unified = true; const q = req.query; const rows = (await core.regRecent(req.conn, 8)).filter((r) => r.channel === 'rcs' && (!q.messageId || r.id === q.messageId) && (!q.bulkId || r.bulkId === q.bulkId) && (!q.destination || r.to === digits(q.destination)) && (!q.sender || r.from === q.sender)).sort((a, b) => b.sentAt - a.sentAt).slice(0, Math.max(1, Math.min(1000, Number(q.limit) || 50)));
    res.json({ results: rows.map((r) => rcsReport(r, { status: r.final ? r.final.status : r.state === 'REJECTED' ? (ST[r.rejectStatus] || ST.REJECTED_NETWORK) : ST.PENDING_ENROUTE, error: r.final ? r.final.error : core.ER.NO_ERROR, doneAt: r.doneAt || r.sentAt })) }); }));

  // ---------- inbound ----------
  core.inboundBuilders.rcs = async (c, b) => {
    const t = String(b.message_type || '').toLowerCase(); let message, event = false;
    if (t === 'text') message = { text: b.text, type: 'TEXT' };
    else if (t === 'reply' || t === 'button') { const r = b.reply || b.button || {}; message = { text: r.title || r.text, postbackData: r.id || r.payload, type: 'SUGGESTION' }; }
    else if (t === 'location') message = { latitude: b.location && (b.location.lat != null ? b.location.lat : b.location.latitude), longitude: b.location && (b.location.long != null ? b.location.long : b.location.longitude), type: 'LOCATION' };
    else if (['image', 'video', 'audio', 'file', 'vcard'].includes(t)) { const m = b[t] || {}; message = clean({ url: m.url, name: m.name, contentType: m.type || t, type: 'FILE' }); }
    else message = { type: 'UNSUPPORTED' };
    const result = { sender: digits(b.from), to: String(b.to), integrationType: 'RCS', receivedAt: ibDate(b.timestamp), interactionType: event ? 'EVENT' : 'BASIC_MESSAGE', rcsCount: 1, messageId: b.message_uuid, message, price: { trafficType: 'BASIC', pricePerMessage: 0, currency: 'EUR' } };
    if (b.context && b.context.message_uuid) { const ref = await core.regByVonage(b.context.message_uuid); if (ref) { result.pairedMessageId = ref.id; if (ref.callbackData) result.callbackData = ref.callbackData; } }
    return { family: 'rcs:in', result };
  };
  F({ method: 'WEBHOOK', path: 'Inbound messages', title: 'Receive RCS inbound message', level: 'full', vonage: 'Messages API inbound webhook', notes: 'TEXT, SUGGESTION (with postbackData), LOCATION and FILE. Typing and conversation-started events are not sent by Vonage.' });

  // ---------- things Vonage has no API for ----------
  F({ method: 'POST', path: '/rcs/2/capability-check/query', title: 'Check RCS capability', level: 'none', vonage: 'No public equivalent', notes: 'Answers 501. Use SMS failover on the message instead: it is delivered by SMS when RCS is not possible.' });
  for (const p of ['/rcs/2/capability-check/query', '/rcs/2/capability-check/notify']) api.post(p, wrap(async (req) => { req.res.locals.unified = true; throw notSupported('Vonage has no public RCS capability check. Add smsFailover to the message: it is delivered by SMS when RCS is not possible.'); }));
  F({ method: 'POST', path: '/rcs/1/events', title: 'Send RCS events (typing, seen)', level: 'none', vonage: 'No equivalent', notes: 'Accepted and ignored so existing code does not break.' });
  api.post('/rcs/1/events', wrap(async (req, res) => res.json({ bridge: 'ignored', note: 'RCS events are not available through Vonage.' })));
  F({ method: 'ANY', path: '/rcs/1/senders...', title: 'RCS senders, test numbers and templates', level: 'none', vonage: 'Vonage RCS agents are registered through Vonage (dashboard or onboarding tool)', notes: 'Agent registration and carrier launch follow a different process on Vonage.' });
};
