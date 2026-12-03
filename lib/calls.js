'use strict';
// Infobip Calls API (live call control) -> Vonage Voice API.
// An Infobip call id is the Vonage call uuid. Each call rests in its own Vonage conversation; "say", "play" and
// "capture" move the call onto a short NCCO that does the job, reports back and returns it to the conversation.
module.exports = ({ app, api, hooks, core }) => {
  const { ibDate, wrap, bad, notFound, notSupported, feature, digits, rid, API, BASE, vonage, IbError, state } = core;
  const F = (o) => feature(Object.assign({ channel: 'Voice (Calls API)' }, o));
  const hook = (c, p, q) => `${BASE}/hooks/${c.id}/${c.hookSecret}/voice/${p}${q ? '?' + new URLSearchParams(q) : ''}`;
  const room = (name) => ({ action: 'conversation', name, startOnEnter: true, endOnExit: false });
  const K = (c) => `calls:${c.id}`;
  const getCall = async (c, id) => { const x = await state.hget(K(c), id); if (!x) throw notFound('Call not found'); return x; };
  const putCall = (c, x) => state.hset(K(c), x.id, x);
  const view = (x) => ({ id: x.id, endpoint: x.endpoint, from: x.from, to: x.to, direction: x.direction, state: x.state, media: { audio: { muted: false, userMuted: false, deaf: false }, video: { camera: false, screenShare: false } }, startTime: ibDate(x.startTime), answerTime: x.answerTime ? ibDate(x.answerTime) : undefined, endTime: x.endTime ? ibDate(x.endTime) : undefined, parentCallId: x.parentCallId, ringDuration: x.ringDuration, callsConfigurationId: x.callsConfigurationId, platform: x.platform || {}, conferenceId: x.conferenceId, customData: x.customData || {} });
  const vfail = (r, dflt) => new IbError(r.status === 404 ? 404 : 400, r.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', (r.data && (r.data.detail || r.data.title || r.data.error_title)) || dflt);
  // send the customer one Calls API event
  function emit(c, x, type, properties, extra) {
    const sub = core.subTarget ? core.subTarget(c, 'voice', 'event') : null; const url = (sub && sub.url) || (c.forward || {}).voiceEventUrl; if (!url) return;
    core.forward(c, url, Object.assign({ conferenceId: x.conferenceId || null, callId: x.id, timestamp: ibDate(), callsConfigurationId: x.callsConfigurationId || null, platform: x.platform || {}, type, properties }, extra || {}), 'call event ' + type, null, sub && sub.headers);
  }
  const endpointOf = (e) => { const t = String((e && e.type) || 'PHONE').toUpperCase(); if (t === 'PHONE') return { v: { type: 'phone', number: digits(e.phoneNumber) }, to: digits(e.phoneNumber) }; if (t === 'SIP') return { v: { type: 'sip', uri: /^sip:/i.test(e.username || '') ? e.username : 'sip:' + e.username, headers: e.customHeaders || undefined }, to: String(e.username) }; if (t === 'WEBSOCKET') throw notSupported('WEBSOCKET endpoints need a media stream configuration, which the bridge does not translate. Use the Vonage NCCO connect action with a websocket endpoint.'); throw notSupported(`Endpoint type ${t} has no Vonage equivalent through this bridge`); };

  // ---------- create / read / hang up ----------
  async function create(c, b, parent, roomName) {
    const ep = endpointOf(need(b.endpoint, 'endpoint')); const from = digits(b.from || (c.senders || {}).voice); if (!from) throw bad('Bad request', { from: ['must not be blank'] });
    const tag = rid(8); const name = roomName || 'ibb-' + tag;
    const body = { to: [ep.v], from: { type: 'phone', number: from }, ncco: [room(name)], event_url: [hook(c, 'event', { call: tag })], event_method: 'POST' };
    if (b.connectTimeout) body.ringing_timer = Math.max(1, Math.min(120, Number(b.connectTimeout))); if (b.maxDuration) body.length_timer = Math.max(1, Math.min(7200, Number(b.maxDuration)));
    if (b.machineDetection && b.machineDetection.enabled) body.machine_detection = 'continue';
    return { tag, name, body, ep, from };
  }
  const need = (v, n) => { if (v == null || v === '') throw bad('Bad request', { [n]: ['must not be null'] }); return v; };
  async function place(c, b, parent, roomName, dry) {
    const p = await create(c, b, parent, roomName);
    if (dry) return { dry: core.dryView([{ request: { authentication: 'Bearer <application JWT>', url: `${API}/v1/calls`, body: p.body } }]) };
    const r = await vonage(c, { url: `${API}/v1/calls`, auth: 'jwt', body: p.body }); if (!r.ok || !r.data.uuid) throw vfail(r, 'Vonage refused the call');
    const x = { id: r.data.uuid, tag: p.tag, room: p.name, endpoint: b.endpoint, from: p.from, to: p.ep.to, direction: 'OUTBOUND', state: 'CALLING', startTime: Date.now(), callsConfigurationId: b.callsConfigurationId, platform: b.platform, customData: b.customData, parentCallId: parent || b.parentCallId, conferenceId: roomName ? roomName : undefined };
    await putCall(c, x); await state.hset(`calltag:${c.id}`, p.tag, x.id); core.activity(c, { kind: 'call', dir: 'send', ok: true, note: 'calling ' + String(x.to).slice(0, 5) + '...' }); return { call: x };
  }
  F({ method: 'POST', path: '/calls/1/calls', title: 'Create call', level: 'full', vonage: 'Voice API POST /v1/calls', notes: 'PHONE and SIP endpoints, connect timeout, maximum duration, machine detection. The call id returned is the Vonage call uuid.' });
  api.post('/calls/1/calls', wrap(async (req, res) => { const r = await place(req.conn, req.body || {}, null, null, req.dry); if (r.dry) return res.json(r.dry); res.status(201).json(view(r.call)); }));
  F({ method: 'GET', path: '/calls/1/calls', title: 'Get calls', level: 'full', vonage: 'Bridge call list' });
  api.get('/calls/1/calls', wrap(async (req, res) => { const all = Object.values(await state.hall(K(req.conn))).filter((x) => !['FINISHED', 'FAILED', 'CANCELLED', 'NO_ANSWER', 'BUSY'].includes(x.state)).sort((a, b) => b.startTime - a.startTime); res.json({ results: all.slice(0, 100).map(view), paging: { page: 0, size: 100, totalPages: 1, totalResults: all.length } }); }));
  F({ method: 'GET', path: '/calls/1/calls/history', title: 'Get calls history', level: 'full', vonage: 'Bridge call list' });
  api.get('/calls/1/calls/history', wrap(async (req, res) => { const all = Object.values(await state.hall(K(req.conn))).sort((a, b) => b.startTime - a.startTime); res.json({ results: all.slice(0, 100).map((x) => Object.assign(view(x), { callId: x.id, duration: x.duration || 0 })), paging: { page: 0, size: 100, totalPages: 1, totalResults: all.length } }); }));
  F({ method: 'GET', path: '/calls/1/calls/{callId}', title: 'Get call', level: 'full', vonage: 'Bridge call record' });
  api.get('/calls/1/calls/:id', wrap(async (req, res) => res.json(view(await getCall(req.conn, req.params.id)))));
  F({ method: 'POST', path: '/calls/1/calls/{callId}/hangup', title: 'Hangup', level: 'full', vonage: 'Voice API PUT /v1/calls/{uuid} (hangup)' });
  api.post('/calls/1/calls/:id/hangup', wrap(async (req, res) => { const c = req.conn; const x = await getCall(c, req.params.id); const r = await vonage(c, { method: 'PUT', url: `${API}/v1/calls/${x.id}`, auth: 'jwt', body: { action: 'hangup' } }); if (!r.ok && r.status !== 404) throw vfail(r, 'Could not hang up'); res.json(view(Object.assign(x, { state: 'FINISHED' }))); }));
  for (const [p, t] of [['answer', 'Answer'], ['pre-answer', 'Pre-answer'], ['send-ringing', 'Send ringing']]) {
    F({ method: 'POST', path: `/calls/1/calls/{callId}/${p}`, title: t, level: 'partial', vonage: 'Vonage answers an incoming call as soon as its webhook replies', notes: 'Accepted for compatibility; incoming calls are already answered and waiting for your instructions.' });
    api.post(`/calls/1/calls/:id/${p}`, wrap(async (req, res) => res.json(p === 'answer' ? view(await getCall(req.conn, req.params.id)) : { status: 'COMPLETED' })));
  }

  // ---------- say / play / capture: a short NCCO, then back to the call's conversation ----------
  async function transfer(c, x, ncco, dry) {
    const rq = { method: 'PUT', url: `${API}/v1/calls/${x.id}`, auth: 'jwt', body: { action: 'transfer', destination: { type: 'ncco', ncco } } };
    if (dry) return { dry: core.dryView([{ request: { authentication: 'Bearer <application JWT>', method: 'PUT', url: rq.url, body: rq.body } }]) };
    const r = await vonage(c, rq); if (!r.ok) throw vfail(r, 'The call did not accept the instruction'); return {};
  }
  const notify = (c, x, type, extra) => ({ action: 'notify', payload: Object.assign({ type }, extra || {}), eventUrl: [hook(c, 'callnote', { call: x.id })], eventMethod: 'POST' });
  function contentStep(ct, bargeIn, loop) {
    const t = String((ct && ct.type) || (ct && ct.fileUrl ? 'URL' : 'TEXT')).toUpperCase();
    if (t === 'URL') return clean({ action: 'stream', streamUrl: [String(need(ct.fileUrl, 'content.fileUrl'))], bargeIn: bargeIn || undefined, loop: loop || undefined });
    if (t === 'TEXT') return clean({ action: 'talk', text: core.voiceSpeech(need(ct.text, 'content.text'), 0, ct.speechRate), language: core.voiceLang(ct.language), bargeIn: bargeIn || undefined, loop: loop || undefined });
    throw notSupported(`Play content of type ${t} refers to a file stored at Infobip. Use type URL with a public address instead.`);
  }
  function clean(o) { for (const k of Object.keys(o)) if (o[k] == null) delete o[k]; return o; }
  const op = (title, path, level, build, notes) => {
    F({ method: 'POST', path: `/calls/1/calls/{callId}/${path}`, title, level, vonage: 'Voice API PUT /v1/calls/{uuid} (transfer to an NCCO)', notes });
    api.post(`/calls/1/calls/:id/${path}`, wrap(async (req, res) => { const c = req.conn; const x = req.dry ? { id: req.params.id, room: 'ibb-<call>' } : await getCall(c, req.params.id); const r = await transfer(c, x, build(c, x, req.body || {}), req.dry); if (r.dry) return res.json(r.dry); res.json({ status: 'PENDING' }); }));
  };
  op('Say text', 'say', 'full', (c, x, b) => { const stop = b.stopOn && String(b.stopOn.type || 'DTMF').toUpperCase() === 'DTMF'; return [clean({ action: 'talk', text: core.voiceSpeech(need(b.text, 'text'), 0, b.speechRate), language: core.voiceLang(b.language), loop: b.loopCount || undefined, bargeIn: stop || undefined })].concat(stop ? [{ action: 'input', type: ['dtmf'], dtmf: { maxDigits: 1, timeOut: 1 }, eventUrl: [hook(c, 'callnote', { call: x.id, t: 'SAY_FINISHED' })], eventMethod: 'POST' }] : [notify(c, x, 'SAY_FINISHED', { customData: b.customData })], [room(x.room)]); }, 'Language, speaking rate, loop count and stop on a key. SAY_FINISHED is sent when it ends. A voice name cannot be chosen.');
  op('Play file', 'play', 'partial', (c, x, b) => { const stop = b.stopOn && String(b.stopOn.type || 'DTMF').toUpperCase() === 'DTMF'; return [contentStep(need(b.content, 'content'), stop, b.loopCount)].concat(stop ? [{ action: 'input', type: ['dtmf'], dtmf: { maxDigits: 1, timeOut: 1 }, eventUrl: [hook(c, 'callnote', { call: x.id, t: 'PLAY_FINISHED' })], eventMethod: 'POST' }] : [notify(c, x, 'PLAY_FINISHED', { customData: b.customData })], [room(x.room)]); }, 'Plays an audio address (type URL) or spoken text (type TEXT). Files and recordings stored at Infobip (FILE, RECORDING) cannot be played.');
  op('Capture DTMF', 'capture/dtmf', 'full', (c, x, b) => (b.playContent ? [contentStep(b.playContent, true)] : []).concat([{ action: 'input', type: ['dtmf'], dtmf: clean({ maxDigits: Math.max(1, Math.min(20, Number(need(b.maxLength, 'maxLength')))), timeOut: Math.max(1, Math.min(10, Math.round(Number(b.timeout || 5000) / 1000))), submitOnHash: b.terminator === '#' ? true : undefined }), eventUrl: [hook(c, 'callnote', { call: x.id, t: 'DTMF_CAPTURED' })], eventMethod: 'POST' }, room(x.room)]), 'maxLength, timeout (up to 10 seconds on Vonage), "#" terminator and a prompt to play. DTMF_CAPTURED is sent with the digits.');
  op('Stop playing file', 'stop-play', 'full', (c, x) => [room(x.room)]);
  F({ method: 'POST', path: '/calls/1/calls/{callId}/send-dtmf', title: 'Send DTMF', level: 'full', vonage: 'Voice API PUT /v1/calls/{uuid}/dtmf' });
  api.post('/calls/1/calls/:id/send-dtmf', wrap(async (req, res) => { const c = req.conn; const x = await getCall(c, req.params.id); const r = await vonage(c, { method: 'PUT', url: `${API}/v1/calls/${x.id}/dtmf`, auth: 'jwt', body: { digits: String(need((req.body || {}).dtmf, 'dtmf')) } }); if (!r.ok) throw vfail(r, 'Could not send the digits'); res.json({ status: 'PENDING' }); }));
  // the NCCO reports back here
  hooks.post('/voice/callnote', async (req, res) => {
    const c = req.conn; const b = req.body || {}; res.json(b.dtmf ? [] : []);
    try { const x = await state.hget(K(c), String(req.query.call)); if (!x) return; const p = b.payload || {}; const t = req.query.t || p.type;
      if (t === 'DTMF_CAPTURED') emit(c, x, 'DTMF_CAPTURED', { dtmf: (b.dtmf && b.dtmf.digits) || '', timeout: !!(b.dtmf && b.dtmf.timed_out), customData: {} });
      else if (t === 'SAY_FINISHED' || t === 'PLAY_FINISHED') emit(c, x, t, { duration: 0, playedCompletely: !(b.dtmf && b.dtmf.digits), capturedDtmf: (b.dtmf && b.dtmf.digits) || undefined, customData: p.customData || {} });
    } catch (e) { core.log('[callnote]', e.message); }
  });

  // ---------- connect calls / conferences ----------
  const confView = (id, calls) => ({ id, name: id, participants: calls.map((x) => ({ callId: x.id, endpoint: x.endpoint, state: 'JOINING', media: { audio: { muted: false, userMuted: false, deaf: false }, video: { camera: false, screenShare: false } } })), callsConfigurationId: (calls[0] || {}).callsConfigurationId, platform: (calls[0] || {}).platform || {} });
  F({ method: 'POST', path: '/calls/1/connect', title: 'Connect calls', level: 'full', vonage: 'Voice API transfer of each call into one conversation', notes: 'Returns a conference whose id is the Vonage conversation name.' });
  api.post('/calls/1/connect', wrap(async (req, res) => { const c = req.conn; const ids = need((req.body || {}).callIds, 'callIds'); const calls = []; for (const id of ids) calls.push(await getCall(c, id)); const name = 'ibbconf-' + rid(8); for (const x of calls) { await transfer(c, x, [room(name)]); x.room = name; x.conferenceId = name; await putCall(c, x); } await state.hset(`confs:${c.id}`, name, { id: name, at: Date.now(), calls: ids }); res.json(confView(name, calls)); }));
  F({ method: 'POST', path: '/calls/1/calls/{callId}/connect', title: 'Connect with new call', level: 'full', vonage: 'Voice API POST /v1/calls + transfer into the same conversation' });
  api.post('/calls/1/calls/:id/connect', wrap(async (req, res) => { const c = req.conn; const x = await getCall(c, req.params.id); const name = x.conferenceId || 'ibbconf-' + rid(8); const cr = need((req.body || {}).callRequest, 'callRequest'); const r = await place(c, Object.assign({ callsConfigurationId: x.callsConfigurationId, platform: x.platform }, cr), x.id, name, false); if (!x.conferenceId) { await transfer(c, x, [room(name)]); x.room = name; x.conferenceId = name; await putCall(c, x); } await state.hset(`confs:${c.id}`, name, { id: name, at: Date.now(), calls: [x.id, r.call.id] }); res.json({ conference: confView(name, [x, r.call]), call: view(r.call) }); }));
  F({ method: 'POST', path: '/calls/1/dialogs', title: 'Create dialog', level: 'partial', vonage: 'Voice API POST /v1/calls + transfer into one conversation', notes: 'Connects an existing call (parentCallId) to a new call. Dialog-specific events are sent as call events.' });
  api.post('/calls/1/dialogs', wrap(async (req, res) => { const c = req.conn; const b = req.body || {}; const x = await getCall(c, need(b.parentCallId, 'parentCallId')); const name = 'ibbconf-' + rid(8); const r = await place(c, Object.assign({ callsConfigurationId: x.callsConfigurationId, platform: x.platform }, need(b.childCallRequest, 'childCallRequest')), x.id, name, false); await transfer(c, x, [room(name)]); x.room = name; x.conferenceId = name; await putCall(c, x); res.status(201).json({ id: name, callsConfigurationId: x.callsConfigurationId, platform: x.platform || {}, state: 'CREATED', startTime: ibDate(), parentCall: view(x), childCall: view(r.call) }); }));
  F({ method: 'GET', path: '/calls/1/conferences', title: 'Get conferences', level: 'partial', vonage: 'Bridge conference list' });
  api.get('/calls/1/conferences', wrap(async (req, res) => { const all = Object.values(await state.hall(`confs:${req.conn.id}`)); res.json({ results: all.map((k) => ({ id: k.id, name: k.id, participants: (k.calls || []).map((id) => ({ callId: id })) })), paging: { page: 0, size: 100, totalPages: 1, totalResults: all.length } }); }));

  // ---------- configurations (Infobip's event subscription handle) ----------
  F({ method: 'GET/POST/PUT/DELETE', path: '/calls/1/configurations', title: 'Calls configurations', level: 'partial', vonage: 'Stored by the bridge', notes: 'Kept so existing code works. Call events go to the voice events address set on the connection.' });
  api.get('/calls/1/configurations', wrap(async (req, res) => { const all = Object.values(await state.hall(`callcfg:${req.conn.id}`)); res.json({ results: all, paging: { page: 0, size: 100, totalPages: 1, totalResults: all.length } }); }));
  api.post('/calls/1/configurations', wrap(async (req, res) => { const b = req.body || {}; const x = { id: String(b.id || rid(12)), name: String(b.name || 'Calls configuration'), platform: b.platform || {} }; await state.hset(`callcfg:${req.conn.id}`, x.id, x); res.status(201).json(x); }));
  api.get('/calls/1/configurations/:id', wrap(async (req, res) => { const x = await state.hget(`callcfg:${req.conn.id}`, req.params.id); if (!x) throw notFound('Configuration not found'); res.json(x); }));
  api.put('/calls/1/configurations/:id', wrap(async (req, res) => { const x = { id: req.params.id, name: String((req.body || {}).name || 'Calls configuration'), platform: (req.body || {}).platform || {} }; await state.hset(`callcfg:${req.conn.id}`, x.id, x); res.json(x); }));
  api.delete('/calls/1/configurations/:id', wrap(async (req, res) => { const x = await state.hget(`callcfg:${req.conn.id}`, req.params.id); if (!x) throw notFound('Configuration not found'); await state.hdel(`callcfg:${req.conn.id}`, req.params.id); res.json(x); }));
  for (const [p, t] of [['start-recording', 'Start recording'], ['stop-recording', 'Stop recording']]) { F({ method: 'POST', path: `/calls/1/calls/{callId}/${p}`, title: t, level: 'none', vonage: 'Recording is set in the NCCO on Vonage, not switched on mid-call', notes: 'Answers 501.' }); api.post(`/calls/1/calls/:id/${p}`, wrap(async () => { throw notSupported('Recording cannot be switched on mid-call through this bridge. On Vonage, recording is requested in the NCCO (record action or a recorded conversation).'); })); }

  // ---------- Vonage call events -> Infobip Calls API events ----------
  const ERR = { completed: [10000, 'NORMAL_HANGUP', 'The call has ended with hangup initiated by caller, callee or API'], busy: [10002, 'BUSY', 'The called party was busy'], timeout: [10001, 'NO_ANSWER', 'The call was not answered'], unanswered: [10001, 'NO_ANSWER', 'The call was not answered'], rejected: [10004, 'REJECTED', 'The call was rejected'], cancelled: [10003, 'CANCELLED', 'The call was cancelled'], failed: [10008, 'SERVICE_UNAVAILABLE', 'The call could not be completed'] };
  core.voiceEvents.push(async (c, req, b) => {
    const tag = req.query.call; let id = tag ? await state.hget(`calltag:${c.id}`, String(tag)) : null; if (!id && b.uuid) id = b.uuid;
    let x = id ? await state.hget(K(c), id) : null; if (!x) return false; const st = String(b.status || '').toLowerCase();
    if (st === 'started') { emit(c, x, 'CALL_STARTED', { call: view(x) }); return true; }
    if (st === 'ringing') { x.state = 'RINGING'; x.ringAt = Date.now(); await putCall(c, x); emit(c, x, 'CALL_RINGING', { call: view(x) }); return true; }
    if (st === 'answered') { x.state = 'ESTABLISHED'; x.answerTime = Date.now(); if (x.ringAt) x.ringDuration = Math.round((x.answerTime - x.ringAt) / 1000); await putCall(c, x); emit(c, x, 'CALL_ESTABLISHED', { call: view(x) }); return true; }
    if (st === 'machine' || st === 'human') { emit(c, x, 'MACHINE_DETECTION_FINISHED', { detectionResult: st === 'machine' ? 'MACHINE' : 'HUMAN', customData: {} }); return true; }
    if (ERR[st]) {
      const ok = st === 'completed'; x.state = ok ? 'FINISHED' : st === 'busy' ? 'BUSY' : st === 'timeout' || st === 'unanswered' ? 'NO_ANSWER' : st === 'cancelled' ? 'CANCELLED' : 'FAILED'; x.endTime = Date.now(); x.duration = Number(b.duration) || 0; await putCall(c, x);
      const [eid, name, description] = ERR[st];
      emit(c, x, ok ? 'CALL_FINISHED' : 'CALL_FAILED', { callLog: { callId: x.id, endpoint: x.endpoint, from: x.from, to: x.to, direction: x.direction, state: x.state, startTime: ibDate(x.startTime), answerTime: x.answerTime ? ibDate(x.answerTime) : undefined, endTime: ibDate(x.endTime), parentCallId: x.parentCallId, ringDuration: x.ringDuration, callsConfigurationIds: x.callsConfigurationId ? [x.callsConfigurationId] : [], platform: x.platform || {}, conferenceIds: x.conferenceId ? [x.conferenceId] : [], duration: x.duration, hasCameraVideo: false, hasScreenshareVideo: false, errorCode: { id: eid, name, description }, customData: x.customData || {} } });
      return true;
    }
    return true;
  });
  // incoming calls: answer webhook. The call is parked in its own conversation and CALL_RECEIVED tells the customer.
  hooks.all('/voice/answer', async (req, res) => {
    const c = req.conn; const b = Object.assign({}, req.query, req.body); const name = 'ibb-' + rid(8);
    try { if (b.uuid) { const x = { id: b.uuid, tag: '', room: name, endpoint: { type: 'PHONE', phoneNumber: digits(b.from) }, from: digits(b.from), to: digits(b.to), direction: 'INBOUND', state: 'ESTABLISHED', startTime: Date.now(), answerTime: Date.now(), customData: {} }; await putCall(c, x); core.activity(c, { kind: 'call', dir: 'inbound', ok: true, note: 'from ' + String(b.from).slice(0, 5) + '...' }); emit(c, x, 'CALL_RECEIVED', { call: view(x) }); } } catch (e) { core.log('[voice answer]', e.message); }
    res.json([room(name)]);
  });
  F({ method: 'WEBHOOK', path: 'Calls events', title: 'Event Webhook', level: 'partial', vonage: 'Voice API event webhook and NCCO notify', notes: 'Sent: CALL_RECEIVED, CALL_STARTED, CALL_RINGING, CALL_ESTABLISHED, CALL_FINISHED, CALL_FAILED (with errorCode), SAY_FINISHED, PLAY_FINISHED, DTMF_CAPTURED, MACHINE_DETECTION_FINISHED. Not sent: recording, media stream, transcription, participant-talking and dialog/conference lifecycle events.' });
  for (const [grp, why] of [['/calls/1/files', 'Audio is played from a public address on Vonage, there is no file store'], ['/calls/1/recordings', 'Recordings are fetched from the address Vonage gives in its recording webhook'], ['/calls/1/media-stream-configs', 'Audio streaming uses the Vonage NCCO websocket endpoint'], ['/calls/1/bulks', 'Use voice messages (/tts/3/advanced) for bulk calls'], ['/voice/ivr/1/...', 'Build the menu with Vonage NCCO or AI Studio'], ['/voice/masking/2/...', 'Number masking is built with the Vonage Voice API connect action'], ['/callrouting/1/routes', 'Inbound routing is set per number on Vonage'], ['/webrtc/1/token', 'Use the Vonage Client SDK with a JWT']])
    F({ method: 'ANY', path: grp, title: grp.split('/').slice(2).join(' ').replace(/[./]/g, ' ').trim() || grp, level: 'none', vonage: 'No direct equivalent', notes: why + '.' });
};
