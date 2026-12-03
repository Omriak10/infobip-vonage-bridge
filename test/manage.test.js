'use strict';
const { boot, ok, done, receiver, wait } = require('./harness');
(async () => {
  const t = await boot({ sms: 'Acme', whatsapp: '447700900100' }); const { call, core, conn } = t; let r, b;
  const live = { dry: false };
  // ---- subscriptions: a delivery report follows the subscription, with BASIC credentials
  const rx = receiver(8903);
  r = await call('POST', '/subscriptions/1/subscription/SMS', { subscriptionId: 'SUB-1', name: 'Reports', events: ['DELIVERY'], profile: { profileId: 'NOTIF-1', webhook: { notifyUrl: rx.url + '/sub' }, security: { authId: 'AUTH-1', type: 'BASIC', credentials: { username: 'user1', password: 'password1' } } } }, live);
  ok('create subscription', r.status === 201 && r.body.subscriptionId === 'SUB-1' && r.body.profile.profileId === 'NOTIF-1' && r.body.profile.security.authId === 'AUTH-1', r.body);
  r = await call('GET', '/subscriptions/1/subscription/SMS', undefined, live); ok('list subscriptions', r.body.results.length === 1 && r.body.results[0].events[0] === 'DELIVERY' && r.body.paging.totalResults === 1, r.body);
  r = await call('GET', '/subscriptions/1/security/AUTH-1', undefined, live); ok('password is not readable back', r.body.credentials.password === '********', r.body);
  const c2 = await core.getConn(conn.id);
  await core.regPut(c2, { id: 'sub-m1', vids: ['SUBV-1'], channel: 'sms', family: 'sms', fmt: 'sms2', to: '447700900001', from: 'Acme', bulkId: 'B', sentAt: Date.now(), parts: 1 });
  await fetch(t.base + `/hooks/${conn.id}/${conn.hookSecret}/sms/dlr`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messageId: 'SUBV-1', status: 'delivered', 'err-code': '0' }) });
  await wait(600); const got = rx.got.find((g) => g.path === '/sub');
  ok('report reaches the subscription address', got && got.body.results[0].messageId === 'sub-m1', rx.got);
  ok('with the BASIC credentials', got && got.headers.authorization === 'Basic ' + Buffer.from('user1:password1').toString('base64'), got && got.headers);
  r = await call('DELETE', '/subscriptions/1/profiles/NOTIF-1', undefined, live); ok('profile in use cannot be deleted', r.status === 409, r.body);
  r = await call('DELETE', '/subscriptions/1/subscription/SMS/SUB-1', undefined, live); ok('delete subscription', r.status === 200 && r.body.subscriptionId === 'SUB-1', r.body);
  // ---- blocklist
  r = await call('POST', '/platform/1/blocklists', { blocklist: [{ destinations: [{ to: '+44 7700 900666' }] }, { destinations: [{ to: '447700900777' }], channel: 'WHATSAPP' }] }, live); ok('create blocklist', r.status === 202, r.body);
  r = await call('GET', '/platform/1/blocklists', undefined, live); ok('list blocklist', r.body.results.length === 2 && r.body.results.some((x) => x.destination === '447700900666'), r.body);
  r = await call('POST', '/sms/2/text/advanced', { messages: [{ from: 'Acme', destinations: [{ to: '447700900666' }], text: 'hi' }] }, live);
  ok('blocked number is rejected before Vonage', r.status === 200 && r.body.messages[0].status.name === 'REJECTED_DESTINATION_BLOCKLISTED' && r.body.messages[0].status.id === 14, r.body);
  r = await call('POST', '/whatsapp/1/message/text', { to: '447700900777', content: { text: 'hi' } }, live); ok('channel-specific block applies to that channel', r.body.status && r.body.status.name === 'REJECTED_DESTINATION_BLOCKLISTED', r.body);
  r = await call('POST', '/sms/2/text/advanced', { messages: [{ from: 'Acme', destinations: [{ to: '447700900777' }], text: 'hi' }] }); ok('and not to another channel', !!r.body.vonageRequests, r.body);
  r = await call('DELETE', '/platform/1/blocklists', { blocklist: [{ destinations: [{ to: '447700900666' }] }] }, live); r = await call('GET', '/platform/1/blocklists?destination=447700900666', undefined, live); ok('delete from blocklist', r.body.results.length === 0, r.body);
  // ---- applications / entities / API keys
  r = await call('POST', '/provisioning/1/applications', { applicationId: 'prod', applicationName: 'Production' }, live); ok('create application', r.status === 201);
  r = await call('GET', '/provisioning/1/applications/prod', undefined, live); ok('get application', r.body.applicationName === 'Production', r.body);
  r = await call('POST', '/settings/2/api-keys', { name: 'second key' }, live); const newKey = r.body.apiKeySecret; ok('create API key', r.status === 200 && /^ibv/.test(newKey) && r.body.name === 'second key', r.body);
  r = await fetch(t.base + '/sms/1/preview', { method: 'POST', headers: { Authorization: 'App ' + newKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'x' }) }); ok('the new key works', r.status === 200);
  r = await call('GET', '/settings/2/api-keys', undefined, live); const kid = r.body.results.find((k) => k.name === 'second key').id; ok('list API keys', r.body.results.length === 2, r.body);
  await call('DELETE', '/settings/2/api-keys/' + kid, undefined, live); await wait(50); r = await fetch(t.base + '/sms/1/preview', { method: 'POST', headers: { Authorization: 'App ' + newKey + 'x', 'Content-Type': 'application/json' }, body: '{}' }); ok('wrong key refused', r.status === 401);
  // ---- usage and metrics from the bridge's own records
  r = await call('POST', '/billing/1/usage/query', { request: { aggregateBy: ['CATEGORY_CODE'] } }, live); const rid = r.body.requestId; ok('usage query', r.status === 201 && rid, r.body);
  r = await call('GET', '/billing/1/usage/requests/' + rid, undefined, live); ok('usage result', r.body.status === 'SUCCESS' && r.body.response.columns[0].columnName === 'CATEGORY_CODE' && r.body.response.rows.some((x) => x[0] === 'SMS'), r.body);
  r = await call('POST', '/metrics/1/query-aggregate-data', { request: { aggregateBy: ['STATUS_GROUP'] } }, live); r = await call('GET', '/metrics/1/requests/' + r.body.requestId, undefined, live); ok('metrics result', r.body.response.columns.some((x) => x.columnName === 'TRAFFIC_DELIVERY_RATE') && r.body.response.totalRows >= 1, r.body);
  // ---- registration requests are recorded, and say so
  r = await call('POST', '/resources/1/requests', { type: 'ALPHANUMERIC_REGISTRATION', senderName: 'Acme', countryCode: 'HR' }, live); ok('alphanumeric request with no desk says it is only recorded', r.status === 201 && r.body.id && r.body.status === 'PENDING' && /only recorded/.test(r.body.note), r.body);
  { const c3 = await core.getConn(conn.id); c3.forward.registrationUrl = rx.url + '/desk'; await core.saveConn(c3); }
  r = await call('POST', '/resources/1/requests', { type: 'ALPHANUMERIC_REGISTRATION', senderName: 'Acme', countryCode: 'HR', requirements: [{ key: 'companyName', value: 'Acme d.o.o.' }] }, live); const reqId = r.body.id;
  ok('with a desk it is delivered there', r.body.status === 'PENDING_REVIEW' && r.body.filedWith === 'registration desk', r.body);
  await wait(500); const desk = rx.got.find((g) => g.path === '/desk');
  ok('the desk receives the request and a status address', desk && desk.body.request.senderName === 'Acme' && /\/registration\//.test(desk.body.statusUrl), desk && desk.body);
  if (desk) await fetch(desk.body.statusUrl.replace(/^https?:\/\/[^/]+/, t.base), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'COMPLETED', note: 'Registered with the carriers' }) });
  r = await call('GET', '/resources/1/requests/' + reqId, undefined, live); ok('the customer reads the outcome', r.body.status === 'COMPLETED' && r.body.note === 'Registered with the carriers', r.body);
  r = await call('POST', '/resources/1/requests', { type: 'RCS_SENDER_LAUNCH', senderName: 'DemoSender' }); ok('rcs launch would go to Channel Manager', /Channel Manager/.test(r.body.wouldBeFiledWith), r.body);
  r = await call('POST', '/resources/1/requests', { type: 'NUMBER_PURCHASE', countryCode: 'GB' }); ok('number purchase would go to the Numbers API', /Numbers API/.test(r.body.wouldBeFiledWith), r.body);
  r = await call('POST', '/rcs/1/senders', { senderName: 'DemoSender', billingCategory: 'NON_CONVERSATIONAL', useCase: 'TRANSACTIONAL', hostingRegion: 'EUROPE', brand: { brandName: 'SomeCompany' }, displayName: 'Demo Sender', description: 'Sender for demo purposes', color: '#0B78D0', phones: [{ phoneNumber: '+441134960002', label: 'Phone' }], emails: [{ address: 'a@b.com', label: 'Email' }], websites: [{ url: 'www.somecompany.com', label: 'Website' }], logoUrl: 'https://x/logo.jpg', privacy: { url: 'https://x/privacy' }, vonage: { countries: ['GB'] } });
  b = r.body.vonageRequests && r.body.vonageRequests[0].request;
  ok('RCS sender creation becomes a Vonage agent', b && /\/v2\/channel-manager\/rcs\/agents$/.test(b.url) && b.body.basic_info.sender_id === 'demosender' && b.body.basic_info.display_name === 'Demo Sender' && b.body.basic_info.agent_purpose === 'TRANSACTIONAL' && b.body.visual_design.tagline === 'Sender for demo purposes' && b.body.visual_design.phone[0].number === '+441134960002' && b.body.visual_design.website[0].url === 'https://www.somecompany.com' && b.body.visual_design.privacy_policy === 'https://x/privacy' && b.body.carriers.length === 1, r.body);
  r = await call('POST', '/rcs/1/senders', { senderName: 'x', brand: { brandName: 'B' } }); ok('without countries it says what Vonage needs', r.status === 400 && /countries/.test(r.body.requestError.serviceException.text), r.body);
  // ---- channel manager translations (dry run)
  r = await call('PATCH', '/whatsapp/1/senders/447700900100/business-info', { about: 'Hello', vertical: 'PROFESSIONAL_SERVICES', logoUrl: 'https://x/l.png', websites: ['https://x'] }); b = r.body.vonageRequests[0].request;
  ok('whatsapp profile update', b.method === 'PATCH' && b.url.endsWith('/v1/channel-manager/whatsapp/numbers/447700900100/profile') && b.body.vertical === 'PROF_SERVICES' && b.body.profile_picture_url === 'https://x/l.png' && b.body.about === 'Hello', b);
  r = await call('POST', '/rcs/1/senders/DemoSender/test-numbers', { testNumber: '+441134960001' }); b = r.body.vonageRequests[0].request; ok('rcs test number', b.body.phone === '+441134960001' && /test-devices$/.test(b.url), b);
  // ---- 2FA -> Verify
  r = await call('POST', '/2fa/2/applications', { name: 'My shop', configuration: { pinTimeToLive: '10m', pinAttempts: 3 } }, live); const appId = r.body.applicationId; ok('2fa application', r.status === 201 && r.body.configuration.pinTimeToLive === '10m' && r.body.configuration.sendPinPerPhoneNumberLimit === '3/1d', r.body);
  r = await call('POST', `/2fa/2/applications/${appId}/messages`, { pinType: 'NUMERIC', messageText: 'Your pin is {{pin}}', pinLength: 6, senderId: 'MyShop', language: 'es' }, live); const msgId = r.body.messageId; ok('2fa template', r.body.pinLength === 6 && r.body.pinPlaceholder === '{{pin}}', r.body);
  r = await call('POST', '/2fa/2/pin', { applicationId: appId, messageId: msgId, to: '41793026727' }); b = r.body.vonageRequests[0].request;
  ok('send pin -> verify request', b.url.endsWith('/v2/verify') && b.body.brand === 'My shop' && b.body.code_length === 6 && b.body.channel_timeout === 600 && b.body.locale === 'es-es' && b.body.workflow[0].channel === 'sms' && b.body.workflow[0].to === '41793026727' && b.body.workflow[0].from === 'MyShop', b);
  r = await call('POST', '/2fa/2/pin/voice', { applicationId: appId, messageId: msgId, to: '41793026727' }); ok('voice pin', r.body.vonageRequests[0].request.body.workflow[0].channel === 'voice', r.body);
  r = await call('POST', `/2fa/2/applications/${appId}/messages`, { pinType: 'ALPHANUMERIC', messageText: 'Code {{pin}}', pinLength: 5 }, live);
  r = await call('POST', '/2fa/2/pin', { applicationId: appId, messageId: r.body.messageId, to: '41793026727' }); b = r.body.vonageRequests[0].request.body; ok('alphanumeric pin is generated by the bridge', /^[A-Z2-9]{5}$/.test(b.code) && b.code_length === undefined, b);
  r = await call('POST', '/2fa/2/pin', { applicationId: 'nope', messageId: msgId, to: '1' }); ok('unknown application 404', r.status === 404, r.body);
  // exact mode: settings Verify cannot honour are run by the bridge with the customer's own text
  r = await call('POST', '/2fa/2/applications', { name: 'Bank', configuration: { pinTimeToLive: '2h', pinAttempts: 10 } }, live); const app2 = r.body.applicationId;
  r = await call('POST', `/2fa/2/applications/${app2}/messages`, { pinType: 'NUMERIC', messageText: 'Hi {{firstName}}, your Bank code is {{pin}}', pinLength: 6, senderId: 'Bank' }, live); const msg2 = r.body.messageId;
  r = await call('POST', '/2fa/2/pin', { applicationId: app2, messageId: msg2, to: '41793026727', placeholders: { firstName: 'John' } });
  ok('exact mode is chosen, with the reasons', r.body.mode === 'exact' && r.body.because.length === 3 && r.body.vonageRequests[0].request.form.text === 'Hi John, your Bank code is <pin>' && r.body.vonageRequests[0].request.form.from === 'Bank', r.body);
  // run an exact PIN end to end without sending: plant it as the bridge would after sending
  const cx = await core.getConn(conn.id); const pinId = 'PINTEST1';
  await core.state.hset(`tfa:${cx.id}:pins`, pinId, { pinId, applicationId: app2, messageId: msg2, to: '41793026727', channel: 'sms', sentAt: Date.now(), sends: [Date.now()], attempts: 0, verified: false, mode: 'exact', pinHash: core.sha(pinId + ':' + '482913'), expiresAt: Date.now() + 60000, max: 10 });
  r = await call('POST', `/2fa/2/pin/${pinId}/verify`, { pin: '000000' }, live); ok('exact: wrong pin', r.body.verified === false && r.body.pinError === 'WRONG_PIN' && r.body.attemptsRemaining === 9, r.body);
  r = await call('POST', `/2fa/2/pin/${pinId}/verify`, { pin: '482913' }, live); ok('exact: right pin', r.body.verified === true && r.body.msisdn === '41793026727', r.body);
  r = await call('GET', `/2fa/2/applications/${app2}/verifications?msisdn=41793026727`, undefined, live); ok('verification status', r.body.verifications[0].verified === true && r.body.verifications[0].verifiedAt, r.body);
  // ---- number lookup
  r = await call('POST', '/number/1/query', { to: ['41793026727', '41793026834'] }); ok('number lookup', r.body.vonageRequests.length === 2 && r.body.vonageRequests[0].request.url.endsWith('/ni/standard/json') && r.body.vonageRequests[0].request.query.number === '41793026727', r.body);
  rx.close(); done();
})().catch((e) => { console.error(e); process.exit(1); });
