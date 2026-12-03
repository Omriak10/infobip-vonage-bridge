'use strict';
const { boot, ok, done, receiver, wait } = require('./harness');
(async () => {
  const t = await boot({ sms: 'Vonage' }); const { call, core, conn } = t;
  // --- translation (dry run)
  let r = await call('POST', '/sms/3/messages', { messages: [{ sender: 'InfoSMS', destinations: [{ to: '+41 79 302 67 27', messageId: 'my-id-1' }], content: { text: 'This is a sample message' }, options: { validityPeriod: { amount: 2, timeUnit: 'HOURS' }, flash: true, regional: { indiaDlt: { principalEntityId: 'PE1', contentTemplateId: 'CT1' } } } }] });
  const f = r.body.vonageRequests && r.body.vonageRequests[0].request.form;
  ok('v3 dry-run 200', r.status === 200 && f, r.body);
  ok('v3 fields', f && f.from === 'InfoSMS' && f.to === '41793026727' && f.text === 'This is a sample message' && f.ttl === 7200000 && f['message-class'] === 0 && f['entity-id'] === 'PE1' && f['content-id'] === 'CT1' && f['client-ref'] === 'my-id-1' && f.type === 'text', f);
  r = await call('POST', '/sms/2/text/advanced', { messages: [{ from: 'A', destinations: [{ to: '447700900001' }, { to: '447700900002' }], text: 'Привет', validityPeriod: 30 }] });
  ok('v2 two destinations', r.body.vonageRequests.length === 2 && r.body.vonageRequests[0].request.form.type === 'unicode' && r.body.vonageRequests[0].request.form.ttl === 1800000, r.body);
  r = await call('POST', '/sms/2/text/advanced', { messages: [{ destinations: [{ to: '447700900001' }], text: 'Ελληνικά', transliteration: 'GREEK' }] });
  ok('default sender + transliteration', r.body.vonageRequests[0].request.form.from === 'Vonage' && r.body.vonageRequests[0].request.form.type === 'text', r.body);
  r = await call('POST', '/sms/2/binary/advanced', { messages: [{ from: 'A', destinations: [{ to: '447700900001' }], binary: { hex: '0500030a020148656c6c6f', esmClass: 64, dataCoding: 0 } }] });
  ok('binary with UDH', r.body.vonageRequests[0].request.form.type === 'binary' && r.body.vonageRequests[0].request.form.udh === '0500030a0201' && r.body.vonageRequests[0].request.form.body === '48656c6c6f', r.body);
  r = await call('GET', '/sms/3/text/query?from=A&to=447700900001,447700900002&text=hi');
  ok('query send', r.body.vonageRequests && r.body.vonageRequests.length === 2, r.body);
  // --- errors in the right shape per version
  r = await call('POST', '/sms/3/messages', { messages: [] }); ok('v3 error shape', r.status === 400 && r.body.errorCode === 'E400' && Array.isArray(r.body.violations), r.body);
  r = await call('POST', '/sms/2/text/advanced', {}); ok('v2 error shape', r.status === 400 && r.body.requestError.serviceException.messageId === 'BAD_REQUEST', r.body);
  r = await fetch(t.base + '/sms/2/text/advanced', { method: 'POST', headers: { Authorization: 'App wrong', 'Content-Type': 'application/json' }, body: '{}' }); ok('401', r.status === 401);
  r = await fetch(t.base + '/sms/2/text/advanced', { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from('user:' + t.key).toString('base64'), 'Content-Type': 'application/json', 'X-Bridge-Dry-Run': '1' }, body: JSON.stringify({ messages: [{ from: 'A', destinations: [{ to: '447700900001' }], text: 'x' }] }) }); ok('Basic auth with the key as password', r.status === 200);
  r = await call('POST', '/sms/2/text/advanced', { messages: [{ from: 'A', destinations: [{ to: '12' }], text: 'x' }] }, { dry: false }); ok('bad number is a per-message rejection', r.status === 200 && r.body.messages[0].status.groupName === 'REJECTED', r.body);
  // --- preview
  r = await call('POST', '/sms/1/preview', { text: 'x'.repeat(161) }); ok('preview parts', r.body.previews[0].messageCount === 2 && r.body.previews[0].charactersRemaining === 145, r.body);
  // --- scheduling (not dry: nothing is sent because the time is in the future, then it is cancelled)
  const at = new Date(Date.now() + 3600e3).toISOString().replace('Z', '+0000');
  r = await call('POST', '/sms/2/text/advanced', { bulkId: 'B1', messages: [{ from: 'A', destinations: [{ to: '447700900001' }], text: 'later', sendAt: at }] }, { dry: false });
  ok('scheduled accepted', r.body.bulkId === 'B1' && r.body.messages[0].status.name === 'PENDING_ACCEPTED', r.body);
  r = await call('GET', '/sms/1/bulks?bulkId=B1'); ok('bulk get', r.body.sendAt && r.body.bulkId === 'B1', r.body);
  r = await call('PUT', '/sms/1/bulks/status?bulkId=B1', { status: 'PAUSED' }); ok('bulk pause', r.body.status === 'PAUSED', r.body);
  r = await call('GET', '/sms/1/bulks/status?bulkId=B1'); ok('bulk status paused', r.body.status === 'PAUSED', r.body);
  r = await call('PUT', '/sms/1/bulks/status?bulkId=B1', { status: 'CANCELED' }); ok('bulk cancel', r.body.status === 'CANCELED', r.body);
  r = await call('GET', '/sms/1/bulks?bulkId=B1'); ok('bulk gone', r.status === 404, r.body);
  // --- delivery report translation: plant a sent message, then play Vonage's receipt
  const rx = receiver(8898);
  const mk = async (id, vid, fmt) => core.regPut(conn, { id, vids: [vid], channel: 'sms', family: 'sms', fmt, to: '447700900001', from: 'A', bulkId: 'B9', sentAt: Date.now(), parts: 1, notifyUrl: rx.url + '/dlr', callbackData: 'cb-1', text: 'hello' });
  await mk('m-v2', 'VID-1', 'sms2'); await mk('m-v3', 'VID-2', 'sms3');
  const hook = `/d/${conn.id}${conn.hookSecret.slice(0, 10)}`;
  await fetch(t.base + hook + '?msisdn=447700900001&to=A&network-code=23410&messageId=VID-1&price=0.0333&status=delivered&err-code=0&message-timestamp=2026-12-03+10:00:00');
  await fetch(t.base + `/hooks/${conn.id}/${conn.hookSecret}/sms/dlr`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ msisdn: '447700900001', messageId: 'VID-2', status: 'failed', 'err-code': '3', 'network-code': '23410' }) });
  await wait(600);
  const d1 = rx.got.find((g) => g.body.results[0].messageId === 'm-v2'), d2 = rx.got.find((g) => g.body.results[0].messageId === 'm-v3');
  ok('v2 report delivered', d1 && d1.body.results[0].status.name === 'DELIVERED_TO_HANDSET' && d1.body.results[0].from === 'A' && d1.body.results[0].smsCount === 1 && d1.body.results[0].callbackData === 'cb-1' && d1.body.results[0].mccMnc === '23410' && d1.body.results[0].price.pricePerMessage === 0.0333 && /\+0000$/.test(d1.body.results[0].doneAt), d1 && d1.body);
  ok('v3 report failed', d2 && d2.body.results[0].status.groupName === 'UNDELIVERABLE' && d2.body.results[0].sender === 'A' && d2.body.results[0].messageCount === 1 && d2.body.results[0].error.name === 'EC_UNKNOWN_SUBSCRIBER' && d2.body.results[0].error.permanent === true, d2 && d2.body);
  r = await call('GET', '/sms/1/reports'); ok('pull v2 report once', r.body.results.length === 1 && r.body.results[0].messageId === 'm-v2', r.body);
  r = await call('GET', '/sms/1/reports'); ok('pull is read-once', r.body.results.length === 0, r.body);
  r = await call('GET', '/sms/3/reports'); ok('pull v3 report', r.body.results.length === 1 && r.body.results[0].sender === 'A', r.body);
  r = await call('GET', '/sms/1/logs?messageId=m-v2'); ok('logs', r.body.results.length === 1 && r.body.results[0].text === 'hello' && r.body.results[0].status.groupName === 'DELIVERED', r.body);
  // --- inbound
  conn.forward.inboundUrl = rx.url + '/in'; await core.saveConn(conn);
  await fetch(t.base + `/hooks/${conn.id}/${conn.hookSecret}/sms/inbound?msisdn=447700900009&to=447700900100&messageId=IN1&text=QUIZ+Correct+answer+is+Paris&type=text&keyword=QUIZ&message-timestamp=2026-12-03+10:00:00`);
  await wait(500); const inb = rx.got.find((g) => g.path === '/in');
  ok('inbound forwarded', inb && inb.body.results[0].from === '447700900009' && inb.body.results[0].cleanText === 'Correct answer is Paris' && inb.body.results[0].keyword === 'QUIZ' && inb.body.messageCount === 1, inb && inb.body);
  r = await call('GET', '/sms/1/inbox/reports'); ok('inbox pull', r.body.results.length === 1 && r.body.results[0].messageId === 'IN1', r.body);
  rx.close(); done();
})().catch((e) => { console.error(e); process.exit(1); });
