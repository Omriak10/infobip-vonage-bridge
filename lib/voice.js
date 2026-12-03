'use strict';
// Infobip Voice messages (text-to-speech / audio file calls) and Click-to-call -> Vonage Voice API.
// Each message becomes one outbound call whose NCCO speaks the text or plays the file, collects keys,
// repeats or transfers as the request asked; the call's events become Infobip voice delivery reports.
module.exports = ({ app, api, hooks, core }) => {
  const { ST, ibDate, wrap, bad, feature, digits, rid, API, BASE } = core;
  const F = (o) => feature(Object.assign({ channel: 'Voice' }, o));

  // ---------- language: Infobip codes -> Vonage BCP-47 ----------
  const LANG = { en: 'en-US', 'en-gb': 'en-GB', 'en-au': 'en-AU', 'en-in': 'en-IN', 'en-ca': 'en-CA', 'en-ie': 'en-IE', de: 'de-DE', fr: 'fr-FR', 'fr-ca': 'fr-CA', es: 'es-ES', 'es-mx': 'es-MX', 'es-us': 'es-US', it: 'it-IT', pt: 'pt-PT', 'pt-pt': 'pt-PT', 'pt-br': 'pt-BR', nl: 'nl-NL', pl: 'pl-PL', sv: 'sv-SE', da: 'da-DK', nb: 'no-NO', 'nb-no': 'no-NO', no: 'no-NO', fi: 'fi-FI', ru: 'ru-RU', tr: 'tr-TR', ar: 'ar', he: 'he-IL', hi: 'hi-IN', ja: 'ja-JP', ko: 'ko-KR', zh: 'cmn-CN', 'zh-cn': 'cmn-CN', 'cmn-cn': 'cmn-CN', 'zh-tw': 'cmn-TW', el: 'el-GR', cs: 'cs-CZ', hu: 'hu-HU', ro: 'ro-RO', uk: 'uk-UA', id: 'id-ID', th: 'th-TH', vi: 'vi-VN', ca: 'ca-ES', sk: 'sk-SK', bg: 'bg-BG', hr: 'hr-HR' };
  const lang = (l) => { const k = String(l || 'en').toLowerCase().replace('_', '-'); if (LANG[k]) return LANG[k]; const [a, b] = k.split('-'); return b ? `${a}-${b.toUpperCase()}` : (LANG[a] || 'en-US'); };
  core.voiceLang = lang;
  const xml = (s) => String(s).replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[ch]));
  // talk text with optional pause before it and a speaking rate (Infobip speechRate 0.5 - 2.0)
  function speech(text, pause, rate) {
    const p = Number(pause) > 0 ? `<break time='${Math.min(10, Number(pause))}s'/>` : ''; const r = Number(rate) && Number(rate) !== 1 ? Math.round(Math.max(0.5, Math.min(2, Number(rate))) * 100) + '%' : '';
    if (!p && !r) return String(text);
    return `<speak>${p}${r ? `<prosody rate='${r}'>` : ''}${xml(text)}${r ? '</prosody>' : ''}</speak>`;
  }
  core.voiceSpeech = speech;
  const hook = (c, p, q) => `${BASE}/hooks/${c.id}/${c.hookSecret}/voice/${p}${q ? '?' + new URLSearchParams(q) : ''}`;

  // ---------- NCCO for one voice message ----------
  function ncco(c, m, id) {
    const wantKeys = Number(m.maxDtmf) > 0 || (m.callTransfers && m.callTransfers.length) || !!m.repeatDtmf; const out = [];
    if (m.audioFileUrl) { if (Number(m.pause) > 0) out.push({ action: 'talk', text: speech('', m.pause), language: lang(m.language) }); out.push({ action: 'stream', streamUrl: [String(m.audioFileUrl)], bargeIn: !!wantKeys }); }
    else out.push({ action: 'talk', text: speech(m.text || '', m.pause, m.speechRate), language: lang(m.language), bargeIn: !!wantKeys });
    if (wantKeys) out.push({ action: 'input', type: ['dtmf'], dtmf: { maxDigits: Math.max(1, Math.min(20, Number(m.maxDtmf) || 1)), timeOut: Math.max(1, Math.min(10, Number(m.dtmfTimeout) || 10)), submitOnHash: true }, eventUrl: [hook(c, 'input', { m: id })], eventMethod: 'POST' });
    return out;
  }
  core.voiceNcco = ncco;
  function callItem(c, m, to, id, bulkId, fmt, kind) {
    const from = digits(m.from || (c.senders || {}).voice); if (!from) throw bad('Bad request', { from: ['must not be blank: set it in the request or a default voice number on the connection'] });
    const dest = digits(to); if (dest.length < 7) throw bad('Bad request', { to: ['must be a phone number in international format'] });
    if (kind !== 'ctc' && !m.text && !m.audioFileUrl) throw bad('Bad request', { text: ['text or audioFileUrl is required'] });
    const body = { to: [{ type: 'phone', number: dest }], from: { type: 'phone', number: from }, ncco: m.ncco || ncco(c, m, id), event_url: [hook(c, 'event', { m: id })], event_method: 'POST' };
    const md = String(m.machineDetection || '').toLowerCase(); if (md === 'hangup' || md === 'continue') body.machine_detection = md;
    if (m.ringTimeout) body.ringing_timer = Math.max(1, Math.min(120, Number(m.ringTimeout))); if (m.callTimeout || m.maxDuration) body.length_timer = Math.max(1, Math.min(7200, Number(m.callTimeout || m.maxDuration)));
    const keep = { text: m.text, audioFileUrl: m.audioFileUrl, language: m.language, speechRate: m.speechRate, pause: 0, maxDtmf: m.maxDtmf, dtmfTimeout: m.dtmfTimeout, repeatDtmf: m.repeatDtmf, callTransfers: m.callTransfers };
    return { id, to: dest, from, bulkId, vreq: { url: `${API}/v1/calls`, auth: 'jwt', body }, parser: 'voice', rec: { channel: 'voice', family: 'voice', fmt, parts: 1, notifyUrl: m.notifyUrl || '', notifyContentType: m.notifyContentType, callbackData: m.callbackData, kind: kind || 'tts', tts: keep, retry: m.retry || null, tries: 0, feature: kind === 'ctc' ? 'Click-to-call' : 'Voice-message' } };
  }
  core.parsers.voice = (r) => r.ok && r.data && r.data.uuid ? { ok: true, vids: [r.data.uuid], parts: 1 } : { ok: false, status: r.status === 402 ? 'REJECTED_NOT_ENOUGH_CREDITS' : r.status === 401 || r.status === 403 ? 'REJECTED_SOURCE' : 'REJECTED_DESTINATION', text: `${(r.data && (r.data.detail || r.data.title || r.data.error_title)) || 'Vonage refused the call'} (HTTP ${r.status})` };

  async function sendMany(req, msgs, o) { // msgs: [{...fields, destinations:[{to,messageId}], sendAt, window}]
    const c = req.conn; const bulkId = String(o.bulkId || rid(9)); const groups = new Map(); const order = [];
    for (const m of msgs) for (const d of m.destinations) {
      const id = String((d && d.messageId) || rid(16)); const it = callItem(c, m, d.to, id, bulkId, Number(m.notifyContentVersion) === 1 ? 'voice1' : 'voice2', o.kind);
      const key = JSON.stringify([m.sendAt || '', m.deliveryTimeWindow || null]); if (!groups.has(key)) groups.set(key, { sendAt: m.sendAt, window: m.deliveryTimeWindow, speed: m.sendingSpeed ? { amount: m.sendingSpeed.speed, timeUnit: m.sendingSpeed.timeUnit } : null, items: [] }); groups.get(key).items.push(it); order.push(it);
    }
    const by = new Map(); let dry = null;
    for (const g of groups.values()) { const r = await core.dispatch(c, g.items, { dry: req.dry, sendAt: g.sendAt, window: g.window, speed: g.speed, bulkId }); if (r.dry) { dry = dry || { bridge: r.dry.bridge, note: r.dry.note, vonageRequests: [] }; dry.vonageRequests.push(...r.dry.vonageRequests); } else for (const x of r.results) by.set(x.id, x); }
    if (dry) return dry;
    return { bulkId, messages: order.map((it) => ({ to: it.to, status: Object.assign({}, (by.get(it.id) || {}).status || ST.PENDING_ACCEPTED, ((by.get(it.id) || {}).status || ST.PENDING_ACCEPTED).id === 26 ? { description: 'Message accepted, pending for delivery.' } : {}), messageId: it.id })) };
  }
  const dests = (to) => [].concat(to || []).map((t) => ({ to: t }));
  F({ method: 'POST', path: '/tts/3/single', title: 'Send single voice message', level: 'full', vonage: 'Voice API POST /v1/calls with an NCCO', notes: 'Text-to-speech or an audio file, language, speaking rate.' });
  api.post('/tts/3/single', wrap(async (req, res) => { const b = req.body || {}; if (!b.to) throw bad('Bad request', { to: ['must not be blank'] }); res.json(await sendMany(req, [Object.assign({}, b, { destinations: dests(b.to) })], {})); }));
  F({ method: 'POST', path: '/tts/3/multi', title: 'Send multiple voice messages', level: 'full', vonage: 'Voice API POST /v1/calls with an NCCO' });
  api.post('/tts/3/multi', wrap(async (req, res) => { const b = req.body || {}; if (!Array.isArray(b.messages) || !b.messages.length) throw bad('Bad request', { messages: ['size must be between 1 and 2147483647'] }); res.json(await sendMany(req, b.messages.map((m) => Object.assign({}, m, { destinations: dests(m.to) })), {})); }));
  F({ method: 'POST', path: '/tts/3/advanced', title: 'Send advanced voice message', level: 'full', vonage: 'Voice API POST /v1/calls with an NCCO', notes: 'Key collection (maxDtmf, dtmfTimeout), repeat on a key, call transfers on a key, answering machine detection, ring and call time limits, pause before speaking, retries, scheduling, delivery time window and sending speed. A voice name cannot be chosen: Vonage picks the voice from the language.' });
  api.post('/tts/3/advanced', wrap(async (req, res) => { const b = req.body || {}; if (!Array.isArray(b.messages) || !b.messages.length) throw bad('Bad request', { messages: ['size must be between 1 and 2147483647'] }); for (const m of b.messages) if (!Array.isArray(m.destinations) || !m.destinations.length) throw bad('Bad request', { 'messages.destinations': ['size must be between 1 and 2147483647'] }); res.json(await sendMany(req, b.messages, { bulkId: b.bulkId })); }));

  // ---------- click-to-call ----------
  F({ method: 'POST', path: '/voice/ctc/1/send', title: 'Send click-to-call message', level: 'full', vonage: 'Voice API POST /v1/calls (talk + connect)', notes: 'Calls destinationA, optionally speaks a message, then connects destinationB. maxDuration limits the connected call. Number anonymisation is done with the "fromB" number you provide.' });
  api.post('/voice/ctc/1/send', wrap(async (req, res) => {
    const b = req.body || {}; if (!Array.isArray(b.messages) || !b.messages.length) throw bad('Bad request', { messages: ['size must be between 1 and 2147483647'] });
    res.json(await sendMany(req, b.messages.map((m) => {
      const steps = []; if (m.audioFileUrl) steps.push({ action: 'stream', streamUrl: [m.audioFileUrl] }); else if (m.text) steps.push({ action: 'talk', text: String(m.text), language: lang(m.language) });
      steps.push(Object.assign({ action: 'connect', from: digits(m.fromB || m.from || (req.conn.senders || {}).voice), endpoint: [{ type: 'phone', number: digits(m.destinationB) }] }, m.maxDuration ? { limit: Number(m.maxDuration) } : {}));
      if (!digits(m.destinationB)) throw bad('Bad request', { destinationB: ['must not be blank'] });
      return Object.assign({}, m, { ncco: steps, destinations: [{ to: m.destinationA, messageId: m.messageId }] });
    }), { bulkId: b.bulkId, kind: 'ctc' }));
  }));

  // ---------- keys pressed during a voice message ----------
  hooks.post('/voice/input', async (req, res) => {
    const c = req.conn; const b = req.body || {}; let out = [];
    try {
      const rec = await core.regGet(c, String(req.query.m || '')); const d = (b.dtmf && b.dtmf.digits) || '';
      if (rec) {
        rec.dtmf = (rec.dtmf || '') + d; const t = rec.tts || {};
        const tr = (t.callTransfers || []).find((x) => String(x.if || '').toLowerCase() === 'anydtmf' ? !!d : String(x.equals) === d);
        if (d && t.repeatDtmf && d === String(t.repeatDtmf) && (rec.repeats || 0) < 5) { rec.repeats = (rec.repeats || 0) + 1; out = ncco(c, t, rec.id); }
        else if (tr) out = [Object.assign({ action: 'connect', from: rec.from, endpoint: [{ type: 'phone', number: digits(tr.transferTo) }] }, tr.callTransferMaxDuration ? { limit: Number(tr.callTransferMaxDuration) } : {})];
        await core.regSave(rec);
      }
    } catch (e) { core.log('[voice input]', e.message); }
    res.json(out);
  });

  // ---------- call events -> voice delivery report ----------
  const VERR = {
    ANSWERED: { groupId: 0, groupName: 'OK', id: 5000, name: 'VOICE_ANSWERED', description: 'Call answered by human', permanent: true },
    MACHINE: { groupId: 0, groupName: 'OK', id: 5001, name: 'VOICE_ANSWERED_MACHINE', description: 'Call answered by machine', permanent: true },
    BUSY: { groupId: 2, groupName: 'USER_ERRORS', id: 5002, name: 'EC_VOICE_USER_BUSY', description: 'User was busy during call attempt', permanent: true },
    NO_ANSWER: { groupId: 2, groupName: 'USER_ERRORS', id: 5003, name: 'EC_VOICE_NO_ANSWER', description: 'User was notified, but did not answer call', permanent: true },
    REJECTED: { groupId: 2, groupName: 'USER_ERRORS', id: 5603, name: 'EC_DECLINE', description: 'The call was declined by the recipient', permanent: false },
    CANCELLED: { groupId: 2, groupName: 'USER_ERRORS', id: 5487, name: 'EC_VOICE_ERROR_REQUEST_TERMINATED', description: 'The call was cancelled before it was answered', permanent: false },
    FAILED: { groupId: 3, groupName: 'OPERATOR_ERRORS', id: 5480, name: 'EC_VOICE_ERROR_TEMPORARILY_NOT_AVAILABLE', description: 'The call could not be completed', permanent: false },
  };
  core.VERR = VERR;
  const perSec = (rec, ev) => ({ pricePerSecond: Number(ev.rate != null ? ev.rate : rec.rate) ? Math.round(Number(ev.rate != null ? ev.rate : rec.rate) / 60 * 1e6) / 1e6 : 0, currency: 'EUR' });
  core.reportBuilders.voice2 = (rec, ev) => ({ bulkId: rec.bulkId, messageId: rec.id, from: rec.from, to: rec.to, sentAt: ibDate(rec.sentAt), mccMnc: rec.network || undefined, callbackData: rec.callbackData,
    voiceCall: { feature: rec.feature || 'Voice-message', startTime: ibDate(rec.startTime || rec.sentAt), answerTime: rec.answerTime ? ibDate(rec.answerTime) : undefined, endTime: ibDate(ev.doneAt || rec.doneAt), duration: Number(rec.duration) || 0, chargedDuration: Number(rec.duration) || 0, dtmfCodes: rec.dtmf || undefined },
    price: perSec(rec, ev), status: ev.status, error: ev.error });
  core.reportBuilders.voice1 = (rec, ev) => ({ bulkId: rec.bulkId, messageId: rec.id, to: rec.to, sentAt: ibDate(rec.sentAt), doneAt: ibDate(ev.doneAt || rec.doneAt), startTime: new Date(rec.startTime || rec.sentAt).getTime(), endTime: new Date(ev.doneAt || rec.doneAt || Date.now()).getTime(), answerTime: rec.answerTime ? new Date(rec.answerTime).getTime() : undefined, duration: Number(rec.duration) || 0, mccMnc: rec.network || undefined, callbackData: rec.callbackData, dtmfCodes: rec.dtmf || undefined, price: perSec(rec, ev), status: ev.status, error: ev.error });
  async function onEvent(c, id, b) {
    const rec = await core.regGet(c, id); if (!rec) return false; const st = String(b.status || '').toLowerCase();
    if (st === 'started' || st === 'ringing') { if (!rec.startTime) { rec.startTime = b.timestamp || Date.now(); await core.regSave(rec); } return true; }
    if (st === 'answered') { rec.answerTime = b.timestamp || Date.now(); await core.regSave(rec); return true; }
    if (st === 'machine') { rec.machine = true; await core.regSave(rec); return true; }
    if (st === 'human') return true;
    const fin = { completed: 1, busy: 1, timeout: 1, unanswered: 1, failed: 1, rejected: 1, cancelled: 1 }[st]; if (!fin) return true;
    rec.duration = Number(b.duration) || 0; if (b.rate != null) rec.rate = b.rate; if (b.network) rec.network = b.network; if (b.start_time) rec.answerTime = rec.answerTime || b.start_time;
    const okCall = st === 'completed' && (rec.answerTime || rec.duration > 0);
    // retry unanswered / busy calls when the request asked for it
    const rt = rec.retry; if (!okCall && rt && Number(rt.maxCount) > (rec.tries || 0) && ['busy', 'timeout', 'unanswered', 'failed'].includes(st)) {
      rec.tries = (rec.tries || 0) + 1; await core.regSave(rec);
      const wait = Math.max(1, Math.min(Number(rt.maxPeriod) || 5, (Number(rt.minPeriod) || 1) * rec.tries)) * 60000;
      await core.schedPut(c, { id: core.rid(8), kind: 'voiceRetry', bulkId: rec.bulkId, at: Date.now() + wait, status: 'PENDING', recId: rec.id }); return true;
    }
    const ev = { doneAt: b.end_time || b.timestamp || Date.now(), rate: b.rate, final: true };
    if (okCall) Object.assign(ev, { status: ST.DELIVERED_TO_HANDSET, error: rec.machine ? VERR.MACHINE : VERR.ANSWERED });
    else if (st === 'completed' && rec.machine) Object.assign(ev, { status: ST.DELIVERED_TO_HANDSET, error: VERR.MACHINE });
    else Object.assign(ev, { status: ST.UNDELIVERABLE_NOT_DELIVERED, error: st === 'busy' ? VERR.BUSY : st === 'timeout' || st === 'unanswered' || st === 'completed' ? VERR.NO_ANSWER : st === 'rejected' ? VERR.REJECTED : st === 'cancelled' ? VERR.CANCELLED : VERR.FAILED });
    await core.regSave(rec); await core.report(c, rec, ev); return true;
  }
  core.runners.voiceRetry = async (c, job) => {
    const rec = await core.regGet(c, job.recId); if (!rec || rec.reported) return; const t = rec.tts || {};
    const body = { to: [{ type: 'phone', number: rec.to }], from: { type: 'phone', number: rec.from }, ncco: ncco(c, t, rec.id), event_url: [hook(c, 'event', { m: rec.id })], event_method: 'POST' };
    const r = await core.vonage(c, { url: `${API}/v1/calls`, auth: 'jwt', body }); const out = core.parsers.voice(r);
    if (out.ok) { rec.vids = (rec.vids || []).concat(out.vids); rec.answerTime = null; rec.machine = false; await core.regPut(c, rec); }
    else await core.report(c, rec, { status: ST.UNDELIVERABLE_NOT_DELIVERED, error: VERR.FAILED, description: out.text, final: true });
  };
  core.voiceEvents = []; // other modules (Calls API) register handlers: async (c, req) => handled?
  hooks.all('/voice/event', async (req, res) => {
    res.status(200).end(); const c = req.conn; const b = Object.assign({}, req.query, req.body);
    try { if (req.query.m) { await onEvent(c, String(req.query.m), b); return; } for (const h of core.voiceEvents) if (await h(c, req, b)) return; } catch (e) { core.log('[voice event]', e.message); }
  });
  F({ method: 'WEBHOOK', path: 'Voice delivery reports', title: 'Receive Voice Delivery Reports', level: 'full', vonage: 'Voice API event webhook', notes: 'Version 2 (nested voiceCall) by default, version 1 when notifyContentVersion is 1. Carries duration, answer time, keys pressed and whether a machine answered.' });

  // ---------- pull: reports, logs, voices ----------
  const lim = (req) => Math.max(1, Math.min(1000, Number(req.query.limit) || 50));
  F({ method: 'GET', path: '/voice/1/reports', title: 'Get Voice Delivery Reports', level: 'full', vonage: 'Built from Voice API events', notes: 'Each report is returned once.' });
  api.get('/voice/1/reports', wrap(async (req, res) => { const q = req.query; res.json({ results: await core.repTake(req.conn, 'voice', lim(req), (r) => !!r.voiceCall && (!q.bulkId || r.bulkId === q.bulkId) && (!q.messageId || r.messageId === q.messageId)) }); }));
  F({ method: 'GET', path: '/tts/3/reports', title: 'Get Voice Delivery Reports (deprecated)', level: 'full', vonage: 'Built from Voice API events' });
  api.get('/tts/3/reports', wrap(async (req, res) => { const q = req.query; res.json({ results: await core.repTake(req.conn, 'voice', lim(req), (r) => !r.voiceCall && (!q.bulkId || r.bulkId === q.bulkId) && (!q.messageId || r.messageId === q.messageId)) }); }));
  F({ method: 'GET', path: '/tts/3/logs', title: 'Get sent Voice logs', level: 'partial', vonage: 'Bridge message registry', notes: 'Covers what was sent through the bridge in the last 8 days.' });
  api.get('/tts/3/logs', wrap(async (req, res) => { const q = req.query; const rows = (await core.regRecent(req.conn, 8)).filter((r) => r.channel === 'voice' && r.kind !== 'call' && (!q.messageId || r.id === q.messageId) && (!q.bulkId || r.bulkId === q.bulkId) && (!q.to || r.to === digits(q.to))).sort((a, b) => b.sentAt - a.sentAt).slice(0, lim(req));
    res.json({ results: rows.map((r) => Object.assign(core.reportBuilders.voice1(r, { status: r.final ? r.final.status : r.state === 'REJECTED' ? (ST[r.rejectStatus] || ST.REJECTED_NETWORK) : ST.PENDING_ENROUTE, error: r.final ? r.final.error : core.ER.NO_ERROR, doneAt: r.doneAt || r.sentAt }), { from: r.from, text: r.tts && r.tts.text })) }); }));
  F({ method: 'GET', path: '/tts/3/voices/{language}', title: 'Get Voices', level: 'partial', vonage: 'Vonage picks the voice from the language', notes: 'Returns the one voice Vonage uses for that language; named voices cannot be selected.' });
  api.get('/tts/3/voices/:language', wrap(async (req, res) => res.json({ voices: [{ name: 'Vonage ' + lang(req.params.language), gender: 'female', supplier: 'Vonage', ssmlSupported: true, isDefault: true, isNeural: false }] })));
  for (const p of ['/tts/3/bulks', '/tts/3/bulks/status']) {
    F({ method: 'GET/PUT', path: p, title: p.endsWith('status') ? 'Scheduled voice messages status' : 'Scheduled voice messages', level: 'full', vonage: 'Bridge scheduler' });
    const st = p.endsWith('status'); const need = (req) => { const id = String(req.query.bulkId || ''); if (!id) throw bad('bulkId is required'); return id; };
    api.get(p, wrap(async (req, res) => res.json(st ? await core.bulk.status(req.conn, need(req)) : await core.bulk.get(req.conn, need(req)))));
    api.put(p, wrap(async (req, res) => res.json(st ? await core.bulk.setStatus(req.conn, need(req), (req.body || {}).status) : await core.bulk.move(req.conn, need(req), (req.body || {}).sendAt))));
  }
};
