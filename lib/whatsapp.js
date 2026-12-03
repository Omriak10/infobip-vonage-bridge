'use strict';
// Infobip WhatsApp API -> Vonage Messages API (WhatsApp channel) and Vonage WhatsApp template management.
// Simple types use Vonage's own message types; everything else travels as a Meta-native "custom" object.
module.exports = ({ app, api, hooks, core }) => {
  const { ST, ibDate, wrap, bad, notSupported, feature, digits, rid, BASE, API, vonage, IbError } = core;
  const F = (o) => feature(Object.assign({ channel: 'WhatsApp' }, o));
  const up = (s) => String(s || '').toUpperCase();
  const val = (name, msg) => bad('Bad request', { validationErrors: { [name]: [msg] } });
  function clean(o) { for (const k of Object.keys(o)) { const v = o[k]; if (v == null || (Array.isArray(v) && !v.length)) delete o[k]; } return o; }
  const need = (v, name) => { if (v == null || v === '') throw val(name, 'must not be blank'); return v; };

  // ---------- Infobip content -> Meta-native pieces ----------
  function header(h) {
    if (!h) return undefined; const t = up(h.type);
    if (t === 'TEXT') return { type: 'text', text: String(h.text || '') };
    if (t === 'IMAGE') return { type: 'image', image: { link: h.mediaUrl || h.url } };
    if (t === 'VIDEO') return { type: 'video', video: { link: h.mediaUrl || h.url } };
    if (t === 'DOCUMENT') return { type: 'document', document: Object.assign({ link: h.mediaUrl || h.url }, h.filename ? { filename: h.filename } : {}) };
    throw val('content.header.type', 'must be one of TEXT, IMAGE, VIDEO, DOCUMENT');
  }
  const frame = (type, c, action) => {
    const ix = { type }; const h = header(c.header); if (h) ix.header = h;
    if (c.body && c.body.text != null) ix.body = { text: String(c.body.text) };
    if (c.footer && c.footer.text) ix.footer = { text: String(c.footer.text) };
    if (action) ix.action = action;
    return { type: 'interactive', interactive: ix };
  };
  const media = (type, key) => (c) => ({ message_type: type, [type]: Object.assign({ url: need(c.mediaUrl, 'content.mediaUrl') }, c.caption && key !== 'nocap' ? { caption: c.caption } : {}) });
  const CONTENT = {
    text: (c) => c.previewUrl ? { custom: { type: 'text', text: { body: String(need(c.text, 'content.text')), preview_url: true } } } : { message_type: 'text', text: String(need(c.text, 'content.text')) },
    image: media('image'),
    video: media('video'),
    document: (c) => ({ message_type: 'file', file: Object.assign({ url: need(c.mediaUrl, 'content.mediaUrl') }, c.caption ? { caption: c.caption } : {}, c.filename ? { name: c.filename } : {}) }),
    audio: media('audio', 'nocap'),
    sticker: media('sticker', 'nocap'),
    location: (c) => ({ custom: { type: 'location', location: clean({ latitude: need(c.latitude, 'content.latitude'), longitude: need(c.longitude, 'content.longitude'), name: c.name, address: c.address }) } }),
    contact: (c) => ({ custom: { type: 'contacts', contacts: need(c.contacts, 'content.contacts').map((k) => clean({
      addresses: (k.addresses || []).map((a) => clean({ street: a.street, city: a.city, state: a.state, zip: a.zip, country: a.country, country_code: a.countryCode, type: a.type })),
      birthday: k.birthday,
      emails: (k.emails || []).map((e) => clean({ email: e.email, type: e.type })),
      name: clean({ first_name: k.name && k.name.firstName, last_name: k.name && k.name.lastName, middle_name: k.name && k.name.middleName, suffix: k.name && k.name.nameSuffix, prefix: k.name && k.name.namePrefix, formatted_name: k.name && k.name.formattedName }),
      org: k.org ? clean({ company: k.org.company, department: k.org.department, title: k.org.title }) : undefined,
      phones: (k.phones || []).map((p) => clean({ phone: p.phone, type: p.type, wa_id: p.waId })),
      urls: (k.urls || []).map((u) => clean({ url: u.url, type: u.type })),
    })) } }),
    'interactive/buttons': (c) => ({ custom: frame('button', c, { buttons: need(c.action && c.action.buttons, 'content.action.buttons').map((b) => ({ type: 'reply', reply: { id: String(b.id), title: String(b.title) } })) }) }),
    'interactive/list': (c) => ({ custom: frame('list', c, { button: String(need(c.action && c.action.title, 'content.action.title')), sections: need(c.action.sections, 'content.action.sections').map((s) => clean({ title: s.title, rows: (s.rows || []).map((r) => clean({ id: String(r.id), title: String(r.title), description: r.description })) })) }) }),
    'interactive/url-button': (c) => ({ custom: frame('cta_url', c, { name: 'cta_url', parameters: { display_text: String(need(c.action && c.action.displayText, 'content.action.displayText')), url: String(need(c.action.url, 'content.action.url')) } }) }),
    'interactive/location-request': (c) => ({ custom: frame('location_request_message', c, { name: 'send_location' }) }),
    'interactive/product': (c) => ({ custom: frame('product', c, { catalog_id: String(need(c.action && c.action.catalogId, 'content.action.catalogId')), product_retailer_id: String(need(c.action.productRetailerId, 'content.action.productRetailerId')) }) }),
    'interactive/multi-product': (c) => ({ custom: frame('product_list', c, { catalog_id: String(need(c.action && c.action.catalogId, 'content.action.catalogId')), sections: need(c.action.sections, 'content.action.sections').map((s) => clean({ title: s.title, product_items: (s.productRetailerIds || []).map((id) => ({ product_retailer_id: String(id) })) })) }) }),
    'interactive/flow': (c) => {
      const a = c.action || {};
      return { custom: frame('flow', c, { name: 'flow', parameters: clean({
        flow_message_version: String(a.flowMessageVersion || 3), flow_token: String(need(a.flowToken, 'content.action.flowToken')), flow_id: String(need(a.flowId, 'content.action.flowId')),
        flow_cta: String(need(a.callToActionButton, 'content.action.callToActionButton')), mode: a.mode ? String(a.mode).toLowerCase() : undefined, flow_action: String(a.flowAction || 'NAVIGATE').toLowerCase(),
        flow_action_payload: a.flowActionPayload ? clean({ screen: a.flowActionPayload.screen, data: a.flowActionPayload.data }) : undefined }) }) };
    },
    'interactive/media-carousel': (c) => {
      const a = need(c.action, 'content.action'); const url = up(a.type) === 'URL';
      const cards = need(a.cards, 'content.action.cards').map((k, i) => {
        const ht = up(k.header && k.header.type) === 'VIDEO' ? 'video' : 'image';
        const card = { card_index: i, type: url ? 'cta_url' : 'button', header: { type: ht, [ht]: { link: k.header.url || k.header.mediaUrl } }, body: { text: String((k.body && k.body.text) || '') } };
        card.action = url ? { name: 'cta_url', parameters: { display_text: String(k.button.displayText), url: String(k.button.url) } } : { buttons: (k.buttons || []).map((b) => ({ type: 'quick_reply', quick_reply: { id: String(b.id), title: String(b.title) } })) };
        return card;
      });
      return { custom: { type: 'interactive', interactive: { type: 'carousel', body: { text: String(need(c.body && c.body.text, 'content.body.text')) }, action: { cards } } } };
    },
    'interactive/voice-button': (c) => { const a = c.action || {}; return { custom: frame('voice_call', c, { name: 'voice_call', parameters: clean({ display_text: a.buttonDisplayText, ttl_minutes: a.callValidityPeriod, payload: a.callContextPayload }) }) }; },
    'interactive/call-permission-request': (c) => ({ custom: frame('call_permission_request', c || {}, { name: 'call_permission_request' }) }),
  };

  // ---------- template message ----------
  function tplHeader(h) {
    const t = up(h.type);
    if (t === 'TEXT') return [{ type: 'text', text: String(h.placeholder == null ? '' : h.placeholder) }];
    if (t === 'TEXT_NAMED_PARAMETERS') return [{ type: 'text', parameter_name: h.parameterName, text: String(h.text || '') }];
    if (t === 'IMAGE') return [{ type: 'image', image: { link: h.mediaUrl } }];
    if (t === 'VIDEO' || t === 'GIF') return [{ type: 'video', video: { link: h.mediaUrl } }];
    if (t === 'DOCUMENT') return [{ type: 'document', document: Object.assign({ link: h.mediaUrl }, h.filename ? { filename: h.filename } : {}) }];
    if (t === 'LOCATION') return [{ type: 'location', location: clean({ latitude: String(h.latitude), longitude: String(h.longitude), name: h.name, address: h.address }) }];
    throw val('templateData.header.type', 'unsupported header type ' + h.type);
  }
  function tplBody(b) {
    if (!b) return null;
    if (up(b.type) === 'NAMED_PARAMETERS' || b.namedParameters) return (b.namedParameters || []).map((p) => ({ type: 'text', parameter_name: p.parameterName, text: String(p.text) }));
    return (b.placeholders || []).map((p) => ({ type: 'text', text: String(p) }));
  }
  function tplButton(b, i) {
    const t = up(b.type); const base = { type: 'button', index: String(i) };
    if (t === 'QUICK_REPLY') return Object.assign(base, { sub_type: 'quick_reply', parameters: [{ type: 'payload', payload: String(b.parameter == null ? '' : b.parameter) }] });
    if (t === 'URL') return Object.assign(base, { sub_type: 'url', parameters: [{ type: 'text', text: String(b.parameter == null ? '' : b.parameter) }] });
    if (t === 'COPY_CODE') return Object.assign(base, { sub_type: 'copy_code', parameters: [{ type: 'coupon_code', coupon_code: String(b.parameter || '') }] });
    if (t === 'FLOW') return Object.assign(base, { sub_type: 'flow', parameters: [{ type: 'action', action: clean({ flow_token: b.flowToken, flow_action_data: b.data }) }] });
    if (t === 'CATALOG') return Object.assign(base, { sub_type: 'catalog', parameters: [{ type: 'action', action: clean({ thumbnail_product_retailer_id: b.thumbnailProductRetailerId }) }] });
    if (t === 'MULTI_PRODUCT') return Object.assign(base, { sub_type: 'mpm', parameters: [{ type: 'action', action: clean({ thumbnail_product_retailer_id: b.thumbnailProductRetailerId, sections: (b.sections || []).map((s) => ({ title: s.title, product_items: (s.productRetailerIds || []).map((id) => ({ product_retailer_id: String(id) })) })) }) }] });
    if (t === 'VOICE_CALL') return Object.assign(base, { sub_type: 'voice_call', parameters: [b.callValidityPeriod ? { type: 'ttl_minutes', ttl_minutes: b.callValidityPeriod } : null, b.callContextPayload ? { type: 'payload', payload: b.callContextPayload } : null].filter(Boolean) });
    throw notSupported(`Template button type ${b.type} (payments and order details) has no Vonage equivalent yet`);
  }
  function template(c) {
    const d = c.templateData || {}; const comps = [];
    if (d.header) comps.push({ type: 'header', parameters: tplHeader(d.header) });
    const bp = tplBody(d.body); if (bp && bp.length) comps.push({ type: 'body', parameters: bp });
    (d.buttons || []).forEach((b, i) => comps.push(tplButton(b, i)));
    if (d.carousel && Array.isArray(d.carousel.cards)) {
      comps.push({ type: 'carousel', cards: d.carousel.cards.map((k, i) => {
        const cc = []; if (k.header) cc.push({ type: 'header', parameters: tplHeader(k.header) });
        const kb = tplBody(k.body); if (kb && kb.length) cc.push({ type: 'body', parameters: kb });
        (k.buttons || []).forEach((b, j) => cc.push(tplButton(b, j)));
        return { card_index: i, components: cc };
      }) });
    }
    if (d.limitedTimeOffer && d.limitedTimeOffer.expirationTime) comps.push({ type: 'limited_time_offer', parameters: [{ type: 'limited_time_offer', limited_time_offer: { expiration_time_ms: new Date(d.limitedTimeOffer.expirationTime).getTime() } }] });
    if (d.orderStatus) throw notSupported('Order status templates (payments) have no Vonage equivalent yet');
    const t = { name: String(need(c.templateName, 'content.templateName')), language: { policy: 'deterministic', code: String(need(c.language, 'content.language')) } };
    if (comps.length) t.components = comps;
    return { custom: { type: 'template', template: t } };
  }
  core.waContent = CONTENT; core.waTemplate = template;

  // ---------- build one pipeline item ----------
  function item(c, m, kind, bulkId) {
    const from = digits(m.from || (c.senders || {}).whatsapp); if (!from) throw val('from', 'must not be blank');
    const to = digits(need(m.to, 'to')); if (to.length < 7) throw val('to', 'must be a valid phone number in international format');
    const id = String(m.messageId || rid(16));
    const part = kind === 'template' ? template(m.content || {}) : CONTENT[kind](m.content || {});
    // webhook_url is set per message so reports reach the bridge even when the application's own webhook points elsewhere
    const body = Object.assign({ channel: 'whatsapp', to, from, client_ref: id.slice(0, 100), webhook_url: core.hookUrls(c).messagesStatus }, part.custom ? { message_type: 'custom', custom: part.custom } : part);
    if (m.context && m.context.replyToMessageId) body.context = { message_uuid: String(m.context.replyToMessageId) };
    const fo = m.smsFailover;
    if (fo && fo.text) body.failover = [{ message_type: 'text', channel: 'sms', to, from: String(fo.from || (c.senders || {}).sms || from), text: String(fo.text) }];
    return { id, to, from, bulkId, vreq: { url: `${API}/v1/messages`, auth: 'jwt', body }, parser: 'messages', rec: { channel: 'whatsapp', family: 'whatsapp', fmt: 'wa', parts: 1, notifyUrl: m.notifyUrl || '', callbackData: m.callbackData, entityId: m.entityId, applicationId: m.applicationId, kind } };
  }
  const PARTIAL = {
    'interactive/media-carousel': 'Sent as Meta\'s interactive carousel object through Vonage\'s custom message type.',
    'interactive/voice-button': 'Needs WhatsApp Business Calling enabled on the number (beta on Vonage).',
    'interactive/call-permission-request': 'Needs WhatsApp Business Calling enabled on the number (beta on Vonage).',
  };
  const pretty = (k) => k.replace('interactive/', 'interactive ').replace(/-/g, ' ');
  const sentStatus = (s) => s.groupId === 1 ? ST.PENDING_ENROUTE : s;
  for (const kind of Object.keys(CONTENT)) {
    F({ method: 'POST', path: '/whatsapp/1/message/' + kind, title: 'Send WhatsApp ' + pretty(kind) + ' message', level: PARTIAL[kind] ? 'partial' : 'full', vonage: 'Messages API POST /v1/messages (channel whatsapp)', notes: PARTIAL[kind] || (kind === 'text' ? 'URL shortening and click tracking options are ignored.' : '') });
    api.post('/whatsapp/1/message/' + kind, wrap(async (req, res) => {
      const m = req.body || {}; if (!m.content && kind !== 'interactive/call-permission-request') throw val('content', 'must not be null');
      const it = item(req.conn, m, kind, '');
      const r = await core.dispatch(req.conn, [it], { dry: req.dry }); if (r.dry) return res.json(r.dry);
      res.json({ to: it.to, messageCount: 1, messageId: it.id, status: sentStatus(r.results[0].status) });
    }));
  }
  F({ method: 'POST', path: '/whatsapp/1/message/template', title: 'Send WhatsApp template message', level: 'full', vonage: 'Messages API POST /v1/messages (custom template object)', notes: 'Body placeholders (positional and named), every header type, quick reply / URL / copy code / flow / catalog / multi-product buttons, carousels, limited time offers and SMS failover. Not available: payment (order details, order status) buttons.' });
  api.post('/whatsapp/1/message/template', wrap(async (req, res) => {
    const b = req.body || {}; if (!Array.isArray(b.messages) || !b.messages.length) throw val('messages', 'size must be between 1 and 2147483647');
    const bulkId = String(b.bulkId || rid(9)); const items = b.messages.map((m) => item(req.conn, m, 'template', bulkId));
    const r = await core.dispatch(req.conn, items, { dry: req.dry, bulkId }); if (r.dry) return res.json(r.dry);
    res.json({ messages: r.results.map((x) => ({ to: x.to, messageCount: 1, messageId: x.id, status: sentStatus(x.status) })), bulkId });
  }));
  for (const k of ['interactive/order-details', 'interactive/order-status', 'interactive/in-thread-authentication-request', 'interactive/request-contact-info']) {
    F({ method: 'POST', path: '/whatsapp/1/message/' + k, title: 'Send WhatsApp ' + pretty(k) + ' message', level: 'none', vonage: 'No equivalent', notes: 'Answers 501 with an explanation.' });
    api.post('/whatsapp/1/message/' + k, wrap(async () => { throw notSupported('This WhatsApp message type is not available through Vonage yet, so the bridge cannot translate it.'); }));
  }

  // ---------- reports ----------
  core.reportBuilders.wa = (rec, ev) => ({ bulkId: rec.bulkId || '', price: core.price(rec, ev), status: ev.status, error: ev.error, messageId: rec.id, doneAt: ibDate(ev.doneAt || rec.doneAt), messageCount: 1, sentAt: ibDate(rec.sentAt), to: rec.to, callbackData: rec.callbackData, entityId: rec.entityId, applicationId: rec.applicationId });
  core.seenBuilders.wa = (rec, b) => ({ messageId: rec.id, from: rec.from, to: rec.to, sentAt: ibDate(rec.sentAt), seenAt: ibDate(b.timestamp), entityId: rec.entityId, applicationId: rec.applicationId });
  F({ method: 'WEBHOOK', path: 'Delivery reports', title: 'Receive delivery reports', level: 'full', vonage: 'Messages API status webhook', notes: 'Sent to notifyUrl, or to the delivery address set on the connection.' });
  F({ method: 'WEBHOOK', path: 'Seen reports', title: 'Receive seen reports', level: 'full', vonage: 'Messages API status webhook (read)', notes: 'Sent to the seen address set on the connection.' });

  // ---------- inbound ----------
  async function mediaUrl(c, to, url) {
    if (!url) return undefined; const id = core.sha(url).slice(0, 32);
    await core.state.hset(`media:${c.id}`, id, { url, at: Date.now() });
    return `${BASE}/whatsapp/1/senders/${digits(to)}/media/${id}`;
  }
  core.inboundBuilders.whatsapp = async (c, b) => {
    const t = String(b.message_type || '').toLowerCase(); let message;
    if (t === 'text') message = { type: 'TEXT', text: b.text };
    else if (t === 'image') message = { type: 'IMAGE', url: await mediaUrl(c, b.to, b.image && b.image.url), caption: b.image && b.image.caption };
    else if (t === 'video') message = { type: 'VIDEO', url: await mediaUrl(c, b.to, b.video && b.video.url), caption: b.video && b.video.caption };
    else if (t === 'file') message = { type: 'DOCUMENT', url: await mediaUrl(c, b.to, b.file && b.file.url), caption: (b.file && (b.file.caption || b.file.name)) || undefined };
    else if (t === 'audio') message = { type: 'AUDIO', url: await mediaUrl(c, b.to, b.audio && b.audio.url) };
    else if (t === 'sticker') message = { type: 'STICKER', url: await mediaUrl(c, b.to, b.sticker && b.sticker.url) };
    else if (t === 'location') message = { type: 'LOCATION', latitude: b.location && b.location.lat, longitude: b.location && b.location.long, name: b.location && b.location.name, address: b.location && b.location.address };
    else if (t === 'button') message = { type: 'BUTTON', text: b.button && b.button.text, payload: b.button && b.button.payload };
    else if (t === 'reply') message = b.reply && b.reply.description != null ? { type: 'INTERACTIVE_LIST_REPLY', id: b.reply.id, title: b.reply.title, description: b.reply.description } : { type: 'INTERACTIVE_BUTTON_REPLY', id: b.reply && b.reply.id, title: b.reply && b.reply.title };
    else if (t === 'order') message = { type: 'ORDER', catalogId: b.order && b.order.catalog_id, productItems: ((b.order && b.order.product_items) || []).map((p) => ({ productRetailerId: p.product_retailer_id, quantity: Number(p.quantity), itemPrice: Number(p.item_price), currency: p.currency })), text: b.text };
    else if (t === 'reaction') message = { type: 'REACTION', emoji: b.reaction && b.reaction.emoji, action: b.reaction && b.reaction.action === 'unreact' ? 'REMOVED' : 'ADDED' };
    else if (t === 'contact' || t === 'contacts') message = { type: 'CONTACT', contacts: b.contacts || (b.contact ? [b.contact] : []) };
    else message = { type: 'UNSUPPORTED' };
    if (b.context && b.context.message_uuid) { const ref = await core.regByVonage(b.context.message_uuid); message.context = { from: digits(b.context.message_from || b.to), id: ref ? ref.id : b.context.message_uuid }; }
    const rf = b.whatsapp && b.whatsapp.referral;
    if (rf) message.referral = clean({ sourceType: up(rf.source_type) || 'UNKNOWN', sourceId: rf.source_id, sourceUrl: rf.source_url, headline: rf.headline, body: rf.body, ctwaClickId: rf.ctwa_clid });
    const name = (b.profile && b.profile.name) || undefined;
    return { family: 'whatsapp:in', result: { from: digits(b.from), to: digits(b.to), integrationType: 'WHATSAPP', receivedAt: ibDate(b.timestamp), messageId: b.message_uuid, message: clean(message), contact: clean({ name, phoneNumber: digits(b.from) }), price: { pricePerMessage: 0, currency: 'EUR' } } };
  };
  F({ method: 'WEBHOOK', path: 'Inbound messages', title: 'Receive WhatsApp inbound message', level: 'full', vonage: 'Messages API inbound webhook', notes: 'TEXT, IMAGE, VIDEO, DOCUMENT, AUDIO, STICKER, LOCATION, CONTACT, BUTTON, INTERACTIVE_BUTTON_REPLY, INTERACTIVE_LIST_REPLY, ORDER, REACTION, with reply context and ad referral. Voice notes arrive as AUDIO.' });

  // ---------- media, mark as read, typing ----------
  const mediaRoute = (head) => wrap(async (req, res) => {
    const m = await core.state.hget(`media:${req.conn.id}`, String(req.params.mediaId)); if (!m) throw core.notFound('Media not found');
    const r = await fetch(m.url, { method: head ? 'HEAD' : 'GET', headers: { Authorization: 'Bearer ' + core.appJwt(req.conn) }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw core.notFound('Media is no longer available');
    for (const h of ['content-type', 'content-length']) if (r.headers.get(h)) res.set(h, r.headers.get(h));
    if (head) return res.status(200).end();
    res.send(Buffer.from(await r.arrayBuffer()));
  });
  F({ method: 'GET', path: '/whatsapp/1/senders/{sender}/media/{mediaId}', title: 'Download inbound media', level: 'full', vonage: 'Vonage media URL, fetched with the application JWT' });
  api.get('/whatsapp/1/senders/:sender/media/:mediaId', mediaRoute(false));
  F({ method: 'HEAD', path: '/whatsapp/1/senders/{sender}/media/{mediaId}', title: 'Get media metadata', level: 'full', vonage: 'Vonage media URL' });
  api.head('/whatsapp/1/senders/:sender/media/:mediaId', mediaRoute(true));
  F({ method: 'POST', path: '/whatsapp/1/senders/{sender}/message/{messageId}/read', title: 'Mark as read', level: 'full', vonage: 'Messages API PATCH /v1/messages/{uuid} (status read)' });
  api.post('/whatsapp/1/senders/:sender/message/:messageId/read', wrap(async (req, res) => {
    const rq = { method: 'PATCH', url: `${API}/v1/messages/${encodeURIComponent(req.params.messageId)}`, auth: 'jwt', body: { status: 'read' } };
    if (req.dry) return res.json(core.dryView([{ request: { method: rq.method, url: rq.url, body: rq.body } }]));
    const r = await vonage(req.conn, rq);
    if (!r.ok && r.status !== 404) throw new IbError(400, 'BAD_REQUEST', (r.data && (r.data.detail || r.data.title)) || 'Could not mark the message as read');
    res.status(200).json({});
  }));
  F({ method: 'POST', path: '/whatsapp/1/events', title: 'Send WhatsApp events (typing indicator)', level: 'none', vonage: 'No equivalent', notes: 'Accepted and ignored so existing code does not break.' });
  api.post('/whatsapp/1/events', wrap(async (req, res) => res.json({ bridge: 'ignored', note: 'Typing indicators are not available through Vonage.' })));

  // ---------- template management ----------
  async function waba(c, sender) {
    const n = digits(sender || (c.senders || {}).whatsapp); if (!n) throw val('sender', 'must not be blank');
    c.wabas = c.wabas || {}; if (c.wabas[n]) return c.wabas[n];
    const r = await vonage(c, { method: 'GET', url: `${API}/beta/chatapp-accounts/whatsapp/${n}`, auth: 'basic' });
    const id = r.ok && r.data && r.data.aggregate_id; if (!id) throw core.notFound(`WhatsApp sender ${n} was not found on this Vonage account`);
    c.wabas[n] = String(id); await core.saveConn(c); return c.wabas[n];
  }
  function fromVonageTpl(t, wabaId) { // Vonage/Meta template -> Infobip structure
    const comp = (list, type) => (list || []).find((x) => up(x.type) === type); const st = {};
    const hd = (h) => { const f = up(h.format || 'TEXT'); const o = { format: f }; if (f === 'TEXT') { o.text = h.text; const ex = h.example && h.example.header_text; if (ex && ex[0]) o.example = ex[0]; } else { const ex = h.example && h.example.header_handle; if (ex && ex[0]) o.example = ex[0]; } return o; };
    const bd = (b) => { const o = { text: b.text }; const ex = b.example && b.example.body_text; if (ex && ex[0]) o.examples = ex[0]; return o; };
    const bt = (x) => { const ty = up(x.type); const o = { type: ty === 'MPM' ? 'MULTI_PRODUCT' : ty, text: x.text }; if (x.url) o.url = x.url; if (x.phone_number) o.phoneNumber = x.phone_number; if (x.example) o.example = Array.isArray(x.example) ? x.example[0] : x.example; return o; };
    const h = comp(t.components, 'HEADER'); if (h) st.header = hd(h);
    const b = comp(t.components, 'BODY'); if (b) st.body = bd(b);
    const f = comp(t.components, 'FOOTER'); if (f) st.footer = { text: f.text };
    const btn = comp(t.components, 'BUTTONS'); if (btn) st.buttons = (btn.buttons || []).map(bt);
    const car = comp(t.components, 'CAROUSEL');
    if (car) st.carousel = { cards: (car.cards || []).map((k) => { const o = {}; const kh = comp(k.components, 'HEADER'), kb = comp(k.components, 'BODY'), kbt = comp(k.components, 'BUTTONS'); if (kh) o.header = hd(kh); if (kb) o.body = bd(kb); if (kbt) o.buttons = (kbt.buttons || []).map(bt); return o; }) };
    st.type = h && up(h.format) !== 'TEXT' ? 'MEDIA' : 'TEXT';
    return clean({ id: String(t.id || ''), businessAccountId: Number(wabaId) || wabaId, name: t.name, language: t.language, status: up(t.status), category: up(t.category), structure: st, quality: t.quality_score && t.quality_score.score ? up(t.quality_score.score) : undefined, rejectionReason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : undefined });
  }
  async function handle(c, url) { // Infobip gives a sample media URL; WhatsApp wants an uploaded handle
    const mr = await fetch(url, { signal: AbortSignal.timeout(30000) }); if (!mr.ok) throw val('structure.header.example', 'could not download the example media (' + mr.status + ')');
    const buf = Buffer.from(await mr.arrayBuffer()); let ft = (mr.headers.get('content-type') || 'image/jpeg').split(';')[0].trim(); if (!/^(image|video|application)\//.test(ft)) ft = 'image/jpeg';
    const boundary = '----ibb' + rid(8);
    const body = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="mediafile"; filename="media.${ft.split('/')[1] || 'jpg'}"\r\nContent-Type: ${ft}\r\n\r\n`), buf, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const r = await fetch(`${API}/v2/whatsapp-manager/media/uploads?file_type=${encodeURIComponent(ft)}`, { method: 'POST', headers: { Authorization: 'Bearer ' + core.appJwt(c), 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body, signal: AbortSignal.timeout(60000) });
    const j = await r.json().catch(() => ({})); if (!j.h) throw new IbError(400, 'BAD_REQUEST', 'The example media could not be uploaded to WhatsApp'); return j.h;
  }
  async function toVonageTpl(c, b, dry) {
    const s = b.structure || {}; const comps = [];
    const hd = async (h) => {
      const f = up(h.format || 'TEXT');
      if (f === 'TEXT') return clean({ type: 'HEADER', format: 'TEXT', text: h.text, example: h.example ? { header_text: [h.example] } : undefined });
      if (f === 'LOCATION') return { type: 'HEADER', format: 'LOCATION' };
      return { type: 'HEADER', format: f === 'GIF' ? 'VIDEO' : f, example: { header_handle: [h.example ? (dry ? '<uploaded handle of ' + h.example + '>' : await handle(c, h.example)) : ''] } };
    };
    const bd = (x) => clean({ type: 'BODY', text: x.text, example: x.examples && x.examples.length ? { body_text: [x.examples] } : undefined });
    const bt = (x) => {
      const ty = up(x.type);
      if (ty === 'PHONE_NUMBER') return { type: 'PHONE_NUMBER', text: x.text, phone_number: x.phoneNumber };
      if (ty === 'URL') return clean({ type: 'URL', text: x.text, url: x.url, example: x.example ? [x.example] : undefined });
      if (ty === 'QUICK_REPLY') return { type: 'QUICK_REPLY', text: x.text };
      if (ty === 'COPY_CODE') return { type: 'COPY_CODE', example: x.example };
      if (ty === 'FLOW') return clean({ type: 'FLOW', text: x.text, flow_id: String(x.flowId), flow_action: x.flowAction ? String(x.flowAction).toLowerCase() : undefined, navigate_screen: x.navigateScreen });
      if (ty === 'CATALOG') return { type: 'CATALOG', text: x.text };
      if (ty === 'MULTI_PRODUCT') return { type: 'MPM', text: x.text };
      throw notSupported(`Template button type ${x.type} has no Vonage equivalent yet`);
    };
    if (s.header) comps.push(await hd(s.header));
    if (s.body) comps.push(bd(s.body));
    if (s.footer && s.footer.text) comps.push({ type: 'FOOTER', text: s.footer.text });
    if (s.buttons && s.buttons.length) comps.push({ type: 'BUTTONS', buttons: s.buttons.map(bt) });
    if (s.carousel && s.carousel.cards) {
      const cards = [];
      for (const k of s.carousel.cards) { const cc = []; if (k.header) cc.push(await hd(k.header)); if (k.body) cc.push(bd(k.body)); if (k.buttons && k.buttons.length) cc.push({ type: 'BUTTONS', buttons: k.buttons.map(bt) }); cards.push({ components: cc }); }
      comps.push({ type: 'CAROUSEL', cards });
    }
    if (s.limitedTimeOffer) comps.push({ type: 'LIMITED_TIME_OFFER', limited_time_offer: { text: s.limitedTimeOffer.text, has_expiration: !!s.limitedTimeOffer.hasExpiration } });
    return clean({ name: String(need(b.name, 'name')), language: String(need(b.language, 'language')), category: up(need(b.category, 'category')), allow_category_change: b.allowCategoryChange, parameter_format: /\{\{[a-z_]+\}\}/.test(JSON.stringify(s)) ? 'NAMED' : 'POSITIONAL', components: comps });
  }
  const vErr = (r, dflt) => (r.data && (r.data.detail || r.data.title)) || dflt;
  async function allTemplates(c, wabaId) {
    const out = []; let url = `${API}/v2/whatsapp-manager/wabas/${wabaId}/templates?limit=100`;
    for (let p = 0; p < 30 && url; p++) {
      const r = await vonage(c, { method: 'GET', url, auth: 'jwt' }); if (!r.ok) throw new IbError(r.status === 404 ? 404 : 400, 'BAD_REQUEST', vErr(r, 'Could not read templates'));
      const items = r.data.templates || r.data.data || (r.data._embedded && r.data._embedded.templates) || []; out.push(...items);
      const next = (r.data._links && r.data._links.next && r.data._links.next.href) || (r.data.paging && r.data.paging.next) || null; url = next ? (next.startsWith('http') ? next : API + next) : null;
      if (!items.length) break;
    }
    return out;
  }
  for (const v of [2, 1]) {
    F({ method: 'GET', path: `/whatsapp/${v}/senders/{sender}/templates`, title: 'Get WhatsApp Templates', level: 'full', vonage: 'GET /v2/whatsapp-manager/wabas/{waba}/templates', notes: 'The WhatsApp Business Account is looked up from the sender number.' });
    api.get(`/whatsapp/${v}/senders/:sender/templates`, wrap(async (req, res) => { const w = await waba(req.conn, req.params.sender); res.json({ templates: (await allTemplates(req.conn, w)).map((t) => fromVonageTpl(t, w)) }); }));
    F({ method: 'POST', path: `/whatsapp/${v}/senders/{sender}/templates`, title: 'Create WhatsApp Template', level: 'full', vonage: 'POST /v2/whatsapp-manager/wabas/{waba}/templates', notes: 'Example media addresses are downloaded and uploaded to WhatsApp for you. Text, media and location headers, body, footer, all common buttons and carousels.' });
    api.post(`/whatsapp/${v}/senders/:sender/templates`, wrap(async (req, res) => {
      const c = req.conn; const body = await toVonageTpl(c, req.body || {}, req.dry);
      if (req.dry) return res.json(core.dryView([{ request: { authentication: 'Bearer <application JWT>', url: `${API}/v2/whatsapp-manager/wabas/<waba of ${digits(req.params.sender)}>/templates`, body } }]));
      const w = await waba(c, req.params.sender);
      const r = await vonage(c, { url: `${API}/v2/whatsapp-manager/wabas/${w}/templates`, auth: 'jwt', body }); if (!r.ok) throw new IbError(400, 'BAD_REQUEST', vErr(r, 'WhatsApp refused the template'));
      res.status(201).json(clean({ id: String(r.data.id || ''), businessAccountId: Number(w) || w, name: body.name, language: body.language, status: up(r.data.status || 'PENDING'), category: up(r.data.category || body.category), structure: (req.body || {}).structure }));
    }));
  }
  const findTpl = async (c, w, key) => (await allTemplates(c, w)).find((x) => String(x.id) === key || x.name === key);
  F({ method: 'GET', path: '/whatsapp/2/senders/{sender}/templates/{id}', title: 'Get WhatsApp Template', level: 'full', vonage: 'GET /v2/whatsapp-manager/wabas/{waba}/templates' });
  api.get('/whatsapp/2/senders/:sender/templates/:id', wrap(async (req, res) => { const w = await waba(req.conn, req.params.sender); const t = await findTpl(req.conn, w, req.params.id); if (!t) throw core.notFound('Template not found'); res.json(fromVonageTpl(t, w)); }));
  F({ method: 'DELETE', path: '/whatsapp/2/senders/{sender}/templates/{templateName}', title: 'Delete WhatsApp Template', level: 'full', vonage: 'DELETE /v2/whatsapp-manager/wabas/{waba}/templates/{name}' });
  api.delete('/whatsapp/2/senders/:sender/templates/:name', wrap(async (req, res) => {
    const w = await waba(req.conn, req.params.sender);
    const r = await vonage(req.conn, { method: 'DELETE', url: `${API}/v2/whatsapp-manager/wabas/${w}/templates/${encodeURIComponent(req.params.name)}`, auth: 'jwt' });
    if (r.status === 404) throw core.notFound('Template not found'); if (!r.ok) throw new IbError(400, 'BAD_REQUEST', vErr(r, 'Could not delete the template'));
    res.status(204).end();
  }));
  F({ method: 'PATCH', path: '/whatsapp/2/senders/{sender}/templates/{id}', title: 'Edit WhatsApp Template', level: 'partial', vonage: 'PUT /v2/whatsapp-manager/wabas/{waba}/templates/{id}', notes: 'The new structure replaces the old one.' });
  api.patch('/whatsapp/2/senders/:sender/templates/:id', wrap(async (req, res) => {
    const c = req.conn; const w = await waba(c, req.params.sender); const cur = await findTpl(c, w, req.params.id); if (!cur) throw core.notFound('Template not found');
    const body = await toVonageTpl(c, Object.assign({ name: cur.name, language: cur.language, category: cur.category }, req.body || {}), false);
    const r = await vonage(c, { method: 'PUT', url: `${API}/v2/whatsapp-manager/wabas/${w}/templates/${cur.id}`, auth: 'jwt', body: { category: body.category, components: body.components } }); if (!r.ok) throw new IbError(400, 'BAD_REQUEST', vErr(r, 'WhatsApp refused the change'));
    res.json(fromVonageTpl(Object.assign({}, cur, { components: body.components, status: 'PENDING' }), w));
  }));
  F({ method: 'GET', path: '/whatsapp/1/templates', title: 'Get account WhatsApp templates', level: 'partial', vonage: 'GET /v2/whatsapp-manager/wabas/{waba}/templates', notes: 'Lists the templates of the connection\'s default WhatsApp number.' });
  api.get('/whatsapp/1/templates', wrap(async (req, res) => { const w = await waba(req.conn, req.query.sender); res.json({ templates: (await allTemplates(req.conn, w)).map((t) => fromVonageTpl(t, w)) }); }));

  for (const [grp, why] of [['flows', 'WhatsApp Flows are managed in Meta\'s tools on Vonage'], ['payments', 'WhatsApp payments are not available through Vonage'], ['calls', 'WhatsApp calling is switched on by Vonage (beta), not through this API'], ['business-info', 'The business profile is edited in the Vonage dashboard'], ['public-key', 'The Flows public key is set in Meta\'s tools'], ['quality', 'Quality is shown in the Vonage dashboard']])
    F({ method: 'ANY', path: `/whatsapp/1/senders/.../${grp}`, title: grp.charAt(0).toUpperCase() + grp.slice(1).replace('-', ' '), level: 'none', vonage: 'No equivalent', notes: why + '.' });
};
