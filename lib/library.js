'use strict';
// Use the translators inside your own code, without running the HTTP service:
//
//   const bridge = require('infobip-bridge');
//   const conn = bridge.connection({ senders: { sms: 'Acme', whatsapp: '447700900100' } });
//   bridge.translate.sms(conn, { from: 'Acme', text: 'Hello' }, '447700900123');   -> { url, form } for the Vonage SMS API
//   bridge.translate.whatsapp('interactive/buttons', infobipContent);               -> Vonage Messages API message fields
//   bridge.translate.whatsappTemplate(infobipTemplateContent);
//   bridge.translate.rcs(infobipRcsContent);
//   bridge.translate.voiceNcco(conn, infobipVoiceMessage);                          -> Vonage NCCO
//
// Each function takes the Infobip-shaped piece and returns the Vonage-shaped one. Nothing is sent.
if (!process.env.STATE_FILE) process.env.STATE_FILE = 'off';
process.env.BRIDGE_QUIET = process.env.BRIDGE_QUIET || '1';
const core = require('./core');
const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub });
const ctx = { app: stub, api: stub, hooks: stub, core };
require('./pipeline')(ctx);
for (const m of ['sms', 'whatsapp', 'rcs', 'messages', 'voice', 'calls', 'numbers', 'manage', 'verify']) require('./' + m)(ctx);

const connection = (o = {}) => ({ id: 'clibrary000', hookSecret: '0'.repeat(24), vonage: { apiKey: o.apiKey || '', appId: o.appId || '' }, senders: o.senders || {}, forward: {}, options: { smsVia: o.smsVia === 'messages' ? 'messages' : 'sms' } });
module.exports = {
  connection,
  translate: {
    sms(conn, message, to, messageId) { const r = core.smsToVonage(conn, message, to, messageId || core.rid(16)); if (r.reject) throw new Error('Destination is not a valid number'); const { url, form, body } = r.vreq; if (form) delete form.callback; if (body) delete body.webhook_url; return { url, form, body, parts: r.parts }; },
    whatsapp(kind, content) { const fn = core.waContent[kind]; if (!fn) throw new Error('Unknown WhatsApp message kind: ' + kind + '. One of: ' + Object.keys(core.waContent).join(', ')); const p = fn(content); return p.custom ? { message_type: 'custom', custom: p.custom } : p; },
    whatsappTemplate(content) { return { message_type: 'custom', custom: core.waTemplate(content).custom }; },
    rcs(content) { const c = core.rcsContent(content); return c.rich ? { message_type: 'custom', custom: { contentMessage: c.msg } } : { message_type: 'text', text: c.msg.text }; },
    voiceNcco(conn, message, messageId) { return core.voiceNcco(conn, message, messageId || core.rid(16)); },
    voiceLanguage: core.voiceLang,
  },
  text: require('./text'),
  statuses: core.ST,
  features: core.FEATURES,
};
