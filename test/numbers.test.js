'use strict';
const { boot, ok, done } = require('./harness');
(async () => {
  const t = await boot({ sms: 'Acme', whatsapp: '447700900100', rcs: 'Agent' }); const { call } = t; let r, b;
  r = await call('GET', '/numbers/1/numbers/available?country=gb&capabilities=SMS,VOICE&limit=5'); b = r.body.vonageRequests[0].request;
  ok('number search', b.url.endsWith('/number/search') && b.query.country === 'GB' && b.query.features === 'SMS,VOICE' && b.query.size === 5, b);
  r = await call('GET', '/numbers/1/numbers/available'); ok('search needs a country', r.status === 400, r.body);
  r = await call('POST', '/numbers/1/numbers', { numberKey: 'GB447700900999' }); b = r.body.vonageRequests;
  ok('buy number', b[0].request.url.endsWith('/number/buy') && b[0].request.form.msisdn === '447700900999' && b[0].request.form.country === 'GB' && b[1].request.url.endsWith('/number/update'), b);
  // unified Messages API
  r = await call('POST', '/messages-api/1/messages', { messages: [
    { channel: 'SMS', sender: 'Acme', destinations: [{ to: '48600700800' }], content: { body: { text: 'hi', type: 'TEXT' } } },
    { channel: 'WHATSAPP', destinations: [{ to: '48600700801', messageId: 'u2' }], content: { body: { text: 'Pick', type: 'TEXT' }, buttons: [{ type: 'REPLY', text: 'Yes', postbackData: 'y' }] }, failover: [{ channel: 'SMS', sender: 'Acme', content: { body: { text: 'sms instead', type: 'TEXT' } } }] },
    { channel: 'RCS', destinations: [{ to: '48600700802' }], content: { body: { type: 'IMAGE', url: 'https://x/i.jpg', text: 'Look' }, buttons: [{ type: 'OPEN_URL', text: 'Open', url: 'https://x', openIn: 'WEBVIEW_HALF' }] } },
  ] });
  const q = r.body.vonageRequests;
  ok('unified: sms', q && q[0].request.form && q[0].request.form.text === 'hi' && q[0].request.form.from === 'Acme', r.body);
  ok('unified: whatsapp buttons + failover', q && q[1].request.body.custom.interactive.action.buttons[0].reply.id === 'y' && q[1].request.body.failover[0].text === 'sms instead' && q[1].messageId === 'u2', q && q[1]);
  ok('unified: rcs card', q && q[2].request.body.custom.contentMessage.richCard.standaloneCard.cardContent.suggestions[0].action.openUrlAction.webviewViewMode === 'HALF', q && q[2]);
  r = await call('POST', '/messages-api/1/messages', { messages: [{ channel: 'VIBER_BM', destinations: [{ to: '1' }], content: { body: { type: 'TEXT', text: 'x' } } }] });
  ok('unified: other channel 501 in unified error shape', r.status === 501 && r.body.errorCode === 'E501', r.body);
  done();
})().catch((e) => { console.error(e); process.exit(1); });
