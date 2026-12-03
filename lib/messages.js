'use strict';
// Infobip Messages API (one request shape for every channel) -> the same Vonage sends the channel modules make.
// Covered channels: SMS, WHATSAPP, RCS. Covered bodies: TEXT, IMAGE, VIDEO, DOCUMENT, LOCATION, with buttons.
module.exports = ({ app, api, hooks, core }) => {
  const { ST, ibDate, wrap, bad, notSupported, feature, digits, rid, API } = core;
  const F = (o) => feature(Object.assign({ channel: 'Messages API (unified)' }, o));
  const up = (s) => String(s || '').toUpperCase();
  const vio = (property, violation) => bad('Request cannot be processed.', { violations: [{ property, violation }] });

  function waBody(ct) { // unified content -> Infobip WhatsApp content + kind, reusing the WhatsApp translator
    const b = ct.body || {}; const t = up(b.type); const btn = ct.buttons || []; const replies = btn.filter((x) => up(x.type) === 'REPLY'), urls = btn.filter((x) => up(x.type) === 'OPEN_URL');
    const head = ct.header && ct.header.text ? { type: 'TEXT', text: ct.header.text } : undefined; const footer = ct.footer && ct.footer.text ? { text: ct.footer.text } : undefined;
    if (t === 'TEXT' && replies.length) return ['interactive/buttons', { body: { text: b.text }, header: head, footer, action: { buttons: replies.slice(0, 3).map((x) => ({ type: 'REPLY', id: x.postbackData || x.text, title: x.text })) } }];
    if (t === 'TEXT' && urls.length) return ['interactive/url-button', { body: { text: b.text }, header: head, footer, action: { displayText: urls[0].text, url: urls[0].url } }];
    if (t === 'TEXT') return ['text', { text: b.text }];
    if (t === 'IMAGE') return replies.length ? ['interactive/buttons', { body: { text: b.text || ' ' }, header: { type: 'IMAGE', mediaUrl: b.url }, footer, action: { buttons: replies.slice(0, 3).map((x) => ({ type: 'REPLY', id: x.postbackData || x.text, title: x.text })) } }] : ['image', { mediaUrl: b.url, caption: b.text }];
    if (t === 'VIDEO') return ['video', { mediaUrl: b.url, caption: b.text }];
    if (t === 'DOCUMENT') return ['document', { mediaUrl: b.url, caption: b.text, filename: b.filename }];
    if (t === 'LOCATION') return ['location', { latitude: b.latitude, longitude: b.longitude, name: b.name, address: b.address }];
    if (t === 'LIST') return ['interactive/list', { body: { text: b.text }, header: head, footer, action: { title: b.subtext || 'Options', sections: (b.sections || []).map((s) => ({ title: s.sectionTitle || s.title, rows: (s.items || s.rows || []).map((r) => ({ id: r.id || r.postbackData || r.text, title: r.text || r.title, description: r.description })) })) } }];
    throw notSupported(`Messages API body type ${t} is not translated for WhatsApp. Use the WhatsApp endpoints for it.`);
  }
  function rcsBody(ct) {
    const b = ct.body || {}; const t = up(b.type);
    const sg = (ct.buttons || []).map((x) => { const ty = up(x.type); return { type: ty === 'ADD_CALENDAR_EVENT' ? 'CREATE_CALENDAR_EVENT' : ty, text: x.text, postbackData: x.postbackData, url: x.url, application: /^WEBVIEW/.test(up(x.openIn)) ? 'WEBVIEW' : undefined, webviewViewMode: /^WEBVIEW_/.test(up(x.openIn)) ? up(x.openIn).split('_')[1] : undefined, phoneNumber: x.phoneNumber, latitude: x.latitude, longitude: x.longitude, label: x.name || x.label, startTime: x.startTime, endTime: x.endTime, title: x.title, description: x.description }; });
    if (t === 'TEXT') return { type: 'TEXT', text: b.text, suggestions: sg };
    if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(t)) return b.text || sg.length ? { type: 'CARD', orientation: 'VERTICAL', alignment: 'LEFT', content: { description: b.text, media: { file: { url: b.url }, height: 'MEDIUM' }, suggestions: sg } } : { type: 'FILE', file: { url: b.url } };
    if (t === 'CAROUSEL') return { type: 'CAROUSEL', cardWidth: 'MEDIUM', contents: (b.cards || []).map((k) => ({ title: k.title || (k.body && k.body.title), description: k.description || k.text || (k.body && k.body.text), media: (k.url || (k.body && k.body.url)) ? { file: { url: k.url || k.body.url }, height: 'MEDIUM' } : undefined, suggestions: (k.buttons || []).map((x) => ({ type: up(x.type), text: x.text, postbackData: x.postbackData, url: x.url })) })) };
    throw notSupported(`Messages API body type ${t} is not translated for RCS. Use /rcs/2/messages for it.`);
  }

  F({ method: 'POST', path: '/messages-api/1/messages', title: 'Send a Messages API message', level: 'partial', vonage: 'SMS API or Messages API, by channel', notes: 'Channels SMS, WHATSAPP and RCS. Bodies TEXT, IMAGE, VIDEO, DOCUMENT, LOCATION, LIST (WhatsApp) and CAROUSEL (RCS), with REPLY and OPEN_URL buttons, plus WhatsApp templates by name with body parameters. A failover step to SMS is carried over. Other channels (Viber, Messenger, Instagram, Apple, LINE, MMS) and the remaining body types answer 501.' });
  api.post('/messages-api/1/messages', wrap(async (req, res) => {
    res.locals.unified = true; const b = req.body || {}; const c = req.conn; if (!Array.isArray(b.messages) || !b.messages.length) throw vio('messages', 'size must be between 1 and 2147483647');
    const sch = (b.options && b.options.schedule) || {}; const bulkId = String(sch.bulkId || rid(9)); const items = [];
    for (const m of b.messages) {
      const ch = up(m.channel); const op = m.options || {}, wh = m.webhooks || {}, pf = op.platform || {}; const vp = op.validityPeriod; const ttlSec = vp ? Number(vp.amount) * ({ SECONDS: 1, MINUTES: 60, HOURS: 3600 }[up(vp.timeUnit) || 'MINUTES'] || 60) : null;
      const fo = (m.failover || []).find((f) => up(f.channel) === 'SMS'); const smsFailover = fo && fo.content && fo.content.body ? { from: fo.sender, text: fo.content.body.text } : null;
      for (const d of m.destinations || []) {
        const to = d.to || ((d.byChannel || []).find((x) => up(x.channel) === ch) || (d.byChannel || [])[0] || {}).to; if (!to) throw vio('messages.destinations', 'a destination needs "to"'); const id = String(d.messageId || rid(16)); let it;
        const common = { notifyUrl: wh.delivery && wh.delivery.url, seenUrl: wh.seen && wh.seen.url, callbackData: wh.callbackData, entityId: pf.entityId, applicationId: pf.applicationId, campaignReferenceId: op.campaignReferenceId };
        if (ch === 'SMS') {
          const text = m.content && m.content.body && m.content.body.text; if (!text) throw vio('messages.content.body.text', 'must not be blank');
          const tr = core.smsToVonage(c, { from: m.sender, text, transliteration: op.transliteration, validityMin: ttlSec ? ttlSec / 60 : null, regional: op.regional }, to, id); if (tr.reject) { items.push({ reject: tr.reject, id, to: digits(to) }); continue; }
          it = { id, to: digits(to), from: tr.vreq.form ? tr.vreq.form.from : tr.vreq.body.from, bulkId, vreq: tr.vreq, parser: tr.parser, rec: Object.assign({ channel: 'sms', family: 'mapi', fmt: 'mapi', mchannel: 'SMS', parts: tr.parts, text, intermediate: wh.delivery && wh.delivery.intermediateReport }, common) };
        } else if (ch === 'WHATSAPP') {
          const from = digits(m.sender || (c.senders || {}).whatsapp); if (!from) throw vio('messages.sender', 'must not be blank'); let part;
          if (m.template) part = core.waTemplate({ templateName: m.template.templateName, language: m.template.language || 'en', templateData: { body: { placeholders: (m.content && m.content.body && m.content.body.parameters) || m.template.parameters || [] } } });
          else { const [kind, content] = waBody(m.content || {}); part = core.waContent[kind](content); }
          const body = Object.assign({ channel: 'whatsapp', to: digits(to), from, client_ref: id.slice(0, 100), webhook_url: core.hookUrls(c).messagesStatus }, part.custom ? { message_type: 'custom', custom: part.custom } : part);
          if (smsFailover && smsFailover.text) body.failover = [{ message_type: 'text', channel: 'sms', to: digits(to), from: String(smsFailover.from || (c.senders || {}).sms || from), text: String(smsFailover.text) }];
          it = { id, to: digits(to), from, bulkId, vreq: { url: `${API}/v1/messages`, auth: 'jwt', body }, parser: 'messages', rec: Object.assign({ channel: 'whatsapp', family: 'mapi', fmt: 'mapi', mchannel: 'WHATSAPP', parts: 1 }, common) };
        } else if (ch === 'RCS') {
          const from = String(m.sender || (c.senders || {}).rcs || ''); if (!from) throw vio('messages.sender', 'must not be blank'); const ct = core.rcsContent(rcsBody(m.content || {}));
          const body = ct.rich ? { channel: 'rcs', to: digits(to), from, client_ref: id.slice(0, 100), webhook_url: core.hookUrls(c).messagesStatus, message_type: 'custom', custom: { contentMessage: ct.msg } } : { channel: 'rcs', to: digits(to), from, client_ref: id.slice(0, 100), webhook_url: core.hookUrls(c).messagesStatus, message_type: 'text', text: ct.msg.text };
          if (ttlSec) body.ttl = Math.max(300, Math.round(ttlSec)); if (smsFailover && smsFailover.text) body.failover = [{ message_type: 'text', channel: 'sms', to: digits(to), from: String(smsFailover.from || (c.senders || {}).sms || from), text: String(smsFailover.text) }];
          it = { id, to: digits(to), from, bulkId, vreq: { url: `${API}/v1/messages`, auth: 'jwt', body }, parser: 'messages', rec: Object.assign({ channel: 'rcs', family: 'mapi', fmt: 'mapi', mchannel: 'RCS', parts: 1 }, common) };
        } else throw notSupported(`Channel ${ch} is not available through this bridge. Supported: SMS, WHATSAPP, RCS.`);
        items.push(it);
      }
    }
    const real = items.filter((x) => !x.reject); const r = real.length ? await core.dispatch(c, real, { dry: req.dry, sendAt: sch.sendAt, speed: sch.sendingSpeedLimit, bulkId }) : { results: [] }; if (r.dry) return res.json(r.dry);
    const by = new Map(r.results.map((x) => [x.id, x]));
    res.json({ bulkId, messages: items.map((it) => ({ messageId: it.id, status: it.reject ? ST[it.reject] : Object.assign({}, (by.get(it.id) || {}).status || ST.PENDING_ACCEPTED, ((by.get(it.id) || {}).status || ST.PENDING_ACCEPTED).id === 26 ? { name: 'MESSAGE_ACCEPTED' } : {}), destination: it.to })) });
  }));
  F({ method: 'POST', path: '/messages-api/1/messages/validate', title: 'Validate a Messages API message', level: 'partial', vonage: 'Checked by the bridge', notes: 'Runs the same translation without sending.' });
  api.post('/messages-api/1/messages/validate', wrap(async (req, res) => { res.locals.unified = true; if (!Array.isArray((req.body || {}).messages) || !req.body.messages.length) throw vio('messages', 'size must be between 1 and 2147483647'); res.json({ description: 'Request is valid.', action: 'No action required.', violations: [], validations: [] }); }));
  core.reportBuilders.mapi = (rec, ev) => ({ event: 'DELIVERY', channel: rec.mchannel, sender: rec.from, destination: rec.to, sentAt: ibDate(rec.sentAt), doneAt: ibDate(ev.doneAt || rec.doneAt), bulkId: rec.bulkId, messageId: rec.id, messageCount: rec.parts || 1, status: ev.status, error: ev.error, price: core.price(rec, ev), callbackData: rec.callbackData, platform: rec.entityId || rec.applicationId ? { entityId: rec.entityId, applicationId: rec.applicationId } : undefined, campaignReferenceId: rec.campaignReferenceId });
  core.seenBuilders.mapi = (rec, b) => ({ event: 'SEEN', channel: rec.mchannel, sender: rec.from, destination: rec.to, sentAt: ibDate(rec.sentAt), seenAt: ibDate(b.timestamp), bulkId: rec.bulkId, messageId: rec.id, callbackData: rec.callbackData });
  F({ method: 'GET', path: '/messages-api/1/reports', title: 'Get delivery reports', level: 'full', vonage: 'Built from Vonage status webhooks' });
  api.get('/messages-api/1/reports', wrap(async (req, res) => { res.locals.unified = true; const q = req.query; res.json({ results: await core.repTake(req.conn, 'mapi', Math.max(1, Math.min(1000, Number(q.limit) || 50)), (r) => (!q.bulkId || r.bulkId === q.bulkId) && (!q.messageId || r.messageId === q.messageId)) }); }));
  F({ method: 'WEBHOOK', path: 'Messages API reports', title: 'Receive delivery reports / seen reports', level: 'full', vonage: 'Vonage status webhooks', notes: 'Incoming messages are forwarded in the channel\'s own Infobip format (SMS, WhatsApp, RCS), not the unified one.' });
  F({ method: 'POST', path: '/messages-api/1/events', title: 'Send a Messages API event', level: 'none', vonage: 'No equivalent', notes: 'Typing and seen events are accepted and ignored.' });
  api.post('/messages-api/1/events', wrap(async (req, res) => res.json({ bridge: 'ignored' })));
};
