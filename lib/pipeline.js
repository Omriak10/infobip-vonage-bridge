'use strict';
// The path every outbound message takes, whatever the channel:
//   translate (channel module) -> dispatch (now, scheduled, paced or in the background) -> register -> Vonage
//   Vonage status webhook -> find the message -> build the Infobip-shaped report -> customer's webhook + pull store
module.exports = ({ app, hooks, core }) => {
  const { state, ST, ER, log, ibDate, vonage, IbError } = core;
  const builders = core.reportBuilders = {};   // fmt -> (rec, ev) => Infobip report object (one element of results[])
  const inbound = core.inboundBuilders = {};   // channel -> async (c, vonageInboundBody) => { family, result, url? } | null
  const seenB = core.seenBuilders = {};        // fmt -> (rec, ev) => Infobip seen report element

  // ---- Vonage answers -> { ok, vids, parts, price, network } or { ok:false, status, text }
  const SMS_API_REJECT = { 1: 'REJECTED_FLOODING_FILTER', 2: 'REJECTED_DESTINATION', 3: 'REJECTED_DESTINATION', 5: 'REJECTED_SYSTEM_ERROR', 6: 'REJECTED_DESTINATION', 7: 'REJECTED_DESTINATION', 8: 'REJECTED_SOURCE', 9: 'REJECTED_NOT_ENOUGH_CREDITS', 15: 'REJECTED_SENDER', 22: 'REJECTED_NETWORK', 29: 'REJECTED_DESTINATION', 33: 'REJECTED_DESTINATION' };
  const parsers = {
    smsapi(r) {
      const ms = (r.data && r.data.messages) || [];
      if (!r.ok || !ms.length) return { ok: false, status: 'REJECTED_SYSTEM_ERROR', text: 'Vonage SMS API answered ' + r.status };
      const badm = ms.find((m) => String(m.status) !== '0');
      if (badm) return { ok: false, status: SMS_API_REJECT[Number(badm.status)] || 'REJECTED_NETWORK', text: `${badm['error-text'] || 'Rejected'} (Vonage SMS API status ${badm.status})`, vcode: Number(badm.status) };
      return { ok: true, vids: ms.map((m) => m['message-id']), parts: ms.length, price: ms.reduce((a, m) => a + (Number(m['message-price']) || 0), 0), network: ms[0].network || '' };
    },
    messages(r) {
      if (r.ok && r.data && r.data.message_uuid) return { ok: true, vids: [r.data.message_uuid], parts: 1 };
      const d = r.data || {}; const title = String(d.title || ''); const detail = String(d.detail || d.title || ('HTTP ' + r.status));
      const inv = (d.invalid_parameters || []).map((p) => `${p.name}: ${p.reason}`).join('; ');
      const status = r.status === 402 ? 'REJECTED_NOT_ENOUGH_CREDITS' : r.status === 429 ? 'REJECTED_FLOODING_FILTER' : r.status === 401 || r.status === 403 ? 'REJECTED_SOURCE' : /sender|from/i.test(detail + inv) ? 'REJECTED_SENDER' : r.status === 422 ? 'REJECTED_DESTINATION' : 'REJECTED_NETWORK';
      return { ok: false, status, text: `${detail}${inv ? ' (' + inv + ')' : ''}${title && title !== detail ? ' [' + title + ']' : ''}`.slice(0, 300), vcode: r.status };
    },
  };
  core.parsers = parsers;

  // ---- one message out
  async function deliverOne(c, it) {
    let out;
    try { out = parsers[it.parser || 'messages'](await vonage(c, it.vreq)); } catch (e) { out = { ok: false, status: e instanceof IbError ? 'REJECTED_SOURCE' : 'REJECTED_SYSTEM_ERROR', text: e instanceof IbError ? e.message : 'Could not reach Vonage: ' + String(e.message).slice(0, 80) }; }
    const rec = Object.assign({}, it.rec, { id: it.id, to: it.to, from: it.from, bulkId: it.bulkId, sentAt: Date.now(), vids: out.vids || [], parts: out.parts || it.rec.parts || 1, price: out.price, network: out.network, state: out.ok ? 'PENDING' : 'REJECTED' });
    if (!out.ok) { rec.rejectStatus = out.status; rec.rejectText = out.text; }
    await core.regPut(c, rec);
    core.activity(c, { kind: rec.channel, dir: 'send', ok: out.ok, note: out.ok ? `to ${String(it.to).slice(0, 5)}... accepted` : out.text });
    return { rec, out };
  }
  const statusOf = (out) => out.ok ? ST.PENDING_ACCEPTED : Object.assign({}, ST[out.status] || ST.REJECTED_NETWORK, { description: out.text || (ST[out.status] || {}).description });

  // ---- many messages: decide between now / later / paced, always answer straight away like Infobip does
  // items: [{ id, to, from, bulkId, vreq, parser, rec:{channel, fmt, notifyUrl, notifyContentType, callbackData, intermediate, ...} }]
  async function dispatch(c, items, o = {}) {
    if (o.dry) return { dry: core.dryView(items.map((i) => ({ messageId: i.id, to: i.to, request: redact(i.vreq) }))) };
    // blocklist: a blocked destination never reaches Vonage
    const blocked = [];
    if (core.isBlocked && !o._noBlock) { const keep = []; for (const it of items) { if (await core.isBlocked(c, it.to, it.rec.channel, it.from)) blocked.push({ id: it.id, to: it.to, status: ST.REJECTED_DESTINATION_BLOCKLISTED, parts: 0 }); else keep.push(it); } if (blocked.length) { core.activity(c, { kind: (items[0].rec || {}).channel, dir: 'send', ok: false, note: blocked.length + ' destination(s) on the blocklist' }); if (!keep.length) return { results: blocked }; const rest = await dispatch(c, keep, Object.assign({}, o, { _noBlock: true })); const by = new Map(rest.results.concat(blocked).map((x) => [x.id, x])); return Object.assign(rest, { results: items.map((it) => by.get(it.id)) }); } }
    const now = Date.now(); let at = o.sendAt ? new Date(o.sendAt).getTime() : now;
    if (o.sendAt && isNaN(at)) throw core.bad('sendAt is not a valid date. Use yyyy-MM-ddTHH:mm:ss.SSSZ');
    if (at - now > 180 * 86400000) throw core.bad('sendAt can be at most 180 days in the future');
    at = nextOpen(Math.max(at, now), o.window);
    const spacing = o.speed && o.speed.amount > 0 ? ({ MINUTE: 60e3, HOUR: 3600e3, DAY: 86400e3 }[String(o.speed.timeUnit || 'MINUTE').toUpperCase()] || 60e3) / o.speed.amount : 0;
    const later = at - now > 2000 || spacing > 0 || items.length > 25;
    if (!later) {
      const res = []; let i = 0;
      await Promise.all(Array.from({ length: Math.min(8, items.length) }, async () => { while (i < items.length) { const k = i++; const { rec, out } = await deliverOne(c, items[k]); res[k] = { id: items[k].id, to: items[k].to, status: statusOf(out), parts: rec.parts }; if (!out.ok) rejectReport(c, rec); } }));
      return { results: res };
    }
    const per = spacing ? Math.max(1, Math.min(50, Math.round(1000 / spacing))) : 50;
    for (let k = 0, n = 0; k < items.length; k += per, n++) await core.schedPut(c, { id: core.rid(8), kind: 'send', bulkId: o.bulkId || items[0].bulkId, at: at + (spacing ? Math.round(k * spacing) : n * 1200), status: 'PENDING', window: o.window || null, items: items.slice(k, k + per) });
    return { results: items.map((it) => ({ id: it.id, to: it.to, status: ST.PENDING_ACCEPTED, parts: it.rec.parts || 1 })), scheduled: at - now > 2000 };
  }
  core.dispatch = dispatch;
  core.runners.send = async (c, job) => {
    const open = nextOpen(Date.now(), job.window); if (open - Date.now() > 2000) return core.schedPut(c, Object.assign(job, { at: open })); // window closed meanwhile
    for (const it of job.items) { const { rec, out } = await deliverOne(c, it); if (!out.ok) rejectReport(c, rec); }
  };
  function rejectReport(c, rec) { report(c, rec, { status: ST[rec.rejectStatus] || ST.REJECTED_NETWORK, description: rec.rejectText, final: true }).catch((e) => log('[report]', e.message)); }
  const redact = (v) => { const x = JSON.parse(JSON.stringify(v)); delete x.auth; return Object.assign({ authentication: v.auth === 'jwt' ? 'Bearer <application JWT>' : 'API key and secret' }, x); };
  // Infobip deliveryTimeWindow: { days:[MONDAY..], from:{hour,minute}, to:{hour,minute} } in UTC
  function nextOpen(t, w) {
    if (!w || !Array.isArray(w.days) || !w.days.length) return t;
    const D = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY']; const days = w.days.map((d) => String(d).toUpperCase());
    const f = w.from ? w.from.hour * 60 + (w.from.minute || 0) : 0, u = w.to ? w.to.hour * 60 + (w.to.minute || 0) : 24 * 60;
    for (let i = 0; i < 8 * 24 * 60; i += 1) { const d = new Date(t + i * 60000); const m = d.getUTCHours() * 60 + d.getUTCMinutes(); const inDay = days.includes(D[d.getUTCDay()]); const inTime = f <= u ? (m >= f && m < u) : (m >= f || m < u); if (inDay && inTime) return i === 0 ? t : t + i * 60000 - (t % 60000); }
    return t;
  }
  core.nextOpen = nextOpen;

  // ---- reports back to the customer
  async function report(c, rec, ev) {
    const fmt = builders[rec.fmt]; if (!fmt) return;
    if (ev.final) { if (rec.reported) return; rec.reported = true; rec.state = ev.status.groupName; rec.doneAt = ev.doneAt || Date.now(); rec.final = { status: ev.status, error: ev.error || ER.NO_ERROR, description: ev.description }; if (ev.price != null) rec.price = ev.price; if (ev.mccMnc) rec.network = ev.mccMnc; await core.regSave(rec); }
    else if (!rec.intermediate) return;
    const status = ev.description ? Object.assign({}, ev.status, { description: ev.description }) : ev.status;
    const one = fmt(rec, Object.assign({}, ev, { status, error: ev.error || ER.NO_ERROR }));
    if (rec.notify !== false) { const sub = !rec.notifyUrl && core.subTarget ? core.subTarget(c, rec.channel, 'delivery') : null; const url = rec.notifyUrl || (sub && sub.url) || (c.forward || {}).deliveryUrl; if (url) core.forward(c, url, { results: [one] }, rec.channel + ' report', rec.notifyContentType || (sub && sub.contentType), sub && sub.headers); }
    if (ev.final) { await core.repPut(c, rec.family || rec.channel, one); core.activity(c, { kind: rec.channel, dir: 'report', ok: ev.status.groupId === 3, note: `${ev.status.name}${ev.error && ev.error.id ? ' / ' + ev.error.name : ''}` }); }
  }
  core.report = report;
  const price = (rec, ev) => ({ pricePerMessage: Number(ev.price != null ? ev.price : rec.price) || 0, currency: ev.currency || 'EUR' });
  core.price = price;

  // ---- Vonage Messages API status webhook (SMS over Messages API, WhatsApp, RCS)
  const MSG_ERR = { 1300: ER.ABSENT_SUBSCRIBER, 1310: ER.UNKNOWN_SUBSCRIBER, 1320: ER.UNSPECIFIED, 1330: ER.UNKNOWN_SUBSCRIBER, 1340: ER.UNSPECIFIED, 1350: ER.UNSPECIFIED, 1360: ER.MESSAGE_EXPIRED, 1380: ER.UNSPECIFIED, 1400: ER.CALL_BARRED };
  hooks.post('/messages/status', async (req, res) => {
    res.status(200).end(); const b = req.body || {}, c = req.conn;
    try {
      const rec = await core.regByVonage(b.message_uuid); if (!rec) return;
      const st = String(b.status || '').toLowerCase(); const usage = b.usage || {}; const mcc = (b.destination && b.destination.network_code) || rec.network || '';
      const code = Number(String((b.error && (b.error.title || b.error.type)) || '').match(/(\d{3,4})\s*$/)?.[1]) || 0;
      const detail = b.error ? [b.error.detail, b.error.reason].filter(Boolean).join(' - ').slice(0, 300) : '';
      const base = { doneAt: b.timestamp, price: usage.price, currency: usage.currency, mccMnc: mcc };
      if (st === 'submitted') return report(c, rec, Object.assign(base, { status: ST.PENDING_ENROUTE }));
      if (st === 'delivered') return report(c, rec, Object.assign(base, { status: ST.DELIVERED_TO_HANDSET, final: true }));
      if (st === 'read') { await report(c, rec, Object.assign(base, { status: ST.DELIVERED_TO_HANDSET, final: true })); const sb = seenB[rec.fmt]; if (sb && !rec.seen) { rec.seen = true; await core.regSave(rec); const sub = !rec.seenUrl && core.subTarget ? core.subTarget(c, rec.channel, 'seen') : null; const url = rec.seenUrl || (sub && sub.url) || (c.forward || {}).seenUrl; const one = sb(rec, b); if (url) core.forward(c, url, { results: [one] }, rec.channel + ' seen', null, sub && sub.headers); await core.repPut(c, rec.channel + ':seen', one); } return; }
      if (st === 'rejected') return report(c, rec, Object.assign(base, { status: code === 1360 ? ST.EXPIRED_EXPIRED : ST.UNDELIVERABLE_REJECTED_OPERATOR, error: Object.assign({}, MSG_ERR[code] || ER.UNSPECIFIED, detail ? { description: `${detail} (Vonage ${code || 'error'})` } : {}), final: true }));
      if (st === 'undeliverable') return report(c, rec, Object.assign(base, { status: ST.UNDELIVERABLE_NOT_DELIVERED, error: Object.assign({}, MSG_ERR[code] || ER.UNSPECIFIED, detail ? { description: `${detail} (Vonage ${code || 'error'})` } : {}), final: true }));
    } catch (e) { log('[hook status]', e.message); }
  });
  // ---- Vonage Messages API inbound webhook
  hooks.post('/messages/inbound', async (req, res) => {
    res.status(200).end(); const b = req.body || {}, c = req.conn;
    try {
      const fn = inbound[String(b.channel || '').toLowerCase()]; if (!fn) return;
      const out = await fn(c, b); if (!out) return;
      core.activity(c, { kind: b.channel, dir: 'inbound', ok: true, note: 'from ' + String(b.from).slice(0, 5) + '...' });
      const sub = core.subTarget ? core.subTarget(c, String(b.channel).toLowerCase(), 'inbound') : null; const num = (c.numfwd || {})[String(b.to).replace(/\D/g, '')]; const url = out.url || (num && num.url) || (sub && sub.url) || (c.forward || {}).inboundUrl; const payload = out.payload || { results: [out.result], messageCount: 1, pendingMessageCount: 0 };
      if (url) core.forward(c, url, payload, b.channel + ' inbound', null, sub && !(num && num.url) ? sub.headers : null);
      await core.repPut(c, out.family, out.result);
    } catch (e) { log('[hook inbound]', e.message); }
  });

  // ---- bulks (scheduled sends): shared by SMS and the other channels that expose /bulks
  core.bulk = {
    async get(c, bulkId) { const jobs = await core.schedByBulk(c, bulkId); if (!jobs.length) throw core.notFound('Bulk not found or already sent'); return { bulkId, sendAt: ibDate(Math.min(...jobs.map((j) => j.at))) }; },
    async move(c, bulkId, sendAt) { const t = new Date(sendAt).getTime(); if (isNaN(t)) throw core.bad('sendAt is not a valid date'); const jobs = await core.schedByBulk(c, bulkId); if (!jobs.length) throw core.notFound('Bulk not found or already sent'); const first = Math.min(...jobs.map((j) => j.at)); for (const j of jobs) { j.at = t + (j.at - first); await core.schedSave(j); } return { bulkId, sendAt: ibDate(t) }; },
    async status(c, bulkId) { const jobs = await core.schedByBulk(c, bulkId); if (!jobs.length) { const done = (await core.regRecent(c, 3)).some((r) => r.bulkId === bulkId); if (!done) throw core.notFound('Bulk not found'); return { bulkId, status: 'FINISHED' }; } return { bulkId, status: jobs.some((j) => j.status === 'PAUSED') ? 'PAUSED' : 'PENDING' }; },
    async setStatus(c, bulkId, status) {
      const s = String(status || '').toUpperCase(); if (!['PENDING', 'PAUSED', 'CANCELED'].includes(s)) throw core.bad('status can be set to PENDING, PAUSED or CANCELED');
      const jobs = await core.schedByBulk(c, bulkId); if (!jobs.length) throw core.notFound('Bulk not found or already sent');
      for (const j of jobs) { if (s === 'CANCELED') await state.hdel('sched', j.id); else { j.status = s; if (s === 'PENDING' && j.at < Date.now()) j.at = Date.now() + 500; await core.schedSave(j); } }
      return { bulkId, status: s };
    },
  };
};
