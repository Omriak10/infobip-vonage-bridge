# Infobip to Vonage bridge

Keep the code you wrote for Infobip's API and run it on Vonage.

The bridge is a small service that accepts requests in Infobip's formats (SMS, WhatsApp, RCS, Voice, Numbers), sends them through the Vonage APIs, and answers in Infobip's formats. Delivery reports, seen reports, incoming messages and call events are translated back the same way. A migration becomes two configuration changes:

1. **Base address**: replace `xxxxx.api.infobip.com` with the address of the bridge.
2. **API key**: replace the Infobip key with a bridge key. The header keeps its form: `Authorization: App <key>`.

It runs on Vonage Cloud Runtime, in Docker, or with plain Node.js, and the translators can also be imported as a library.

> Infobip is a trademark of its owner. This is an independent compatibility layer. It is not affiliated with or endorsed by Infobip.

## What is covered

Every endpoint the bridge answers is listed, with its coverage level and notes, on the bridge's own page at `/docs` (the list is generated from the code). In short:

| Area | Infobip endpoints | Runs on Vonage as |
|---|---|---|
| SMS | `/sms/3/messages`, `/sms/2/text/advanced`, `/sms/2/binary/advanced`, query sends, legacy single/multi, preview, scheduled bulks, reports, logs, inbox | SMS API (or Messages API) |
| WhatsApp | All `/whatsapp/1/message/...` types: text, media, location, contact, buttons, list, URL button, flow, product, multi-product, media carousel, templates with carousels; template management; media download; mark as read | Messages API (WhatsApp) and WhatsApp template management |
| RCS | `/rcs/2/messages` and legacy `/ott/rcs/1/message`: text, file, card, carousel, all six suggestion types, SMS failover; reports and logs | Messages API (RCS) |
| Unified | `/messages-api/1/messages` for SMS, WhatsApp and RCS | The channel translators above |
| Voice messages | `/tts/3/single`, `/multi`, `/advanced`: text-to-speech or audio, key collection, repeat, transfers, machine detection, retries; `/voice/ctc/1/send` click-to-call; reports and logs | Voice API with NCCO |
| Calls API | Create, get, hang up, say, play, capture DTMF, send DTMF, connect, dialogs; call events | Voice API |
| Numbers and account | Search, buy, list, cancel, inbound SMS forwarding, voice setup; balance | Numbers API, Account API |
| 2FA | `/2fa/2/applications`, message templates, send / resend / verify PIN over SMS, voice and email | Verify API (v2), or SMS / Voice API when the bridge runs the PIN |
| Number lookup | `/number/1/query`, `/number/1/notify` | Number Insight |
| Webhook settings | `/subscriptions/1/...` subscriptions, notification profiles, BASIC security | Kept by the bridge and applied when it forwards webhooks |
| Blocklist | `/platform/1/blocklists` | Kept and enforced by the bridge: blocked destinations never reach Vonage |
| Channel management | RCS senders (create, update, list, launch status, test numbers, providers), WhatsApp business profile, logo and quality | Channel Manager |
| Accounts | Sub-accounts, API keys, audit log, applications and entities | Subaccounts API, Audit API, bridge keys |
| Usage and metrics | `/billing/1/usage/query`, `/metrics/1/query-aggregate-data` | Computed from the bridge's own records, kept permanently |
| Registration | Resource search, registration requests (RCS launch, number purchase, 10DLC, alphanumeric), inbound configurations | Channel Manager, Numbers API, 10DLC API, registration desk |
| Webhooks | Delivery reports, seen reports, incoming messages, voice reports, call events, in Infobip's shapes | Vonage status, inbound and event webhooks |

Not translated, each with a pointer to what to use on Vonage instead: URL shortening and click tracking, conversion tracking, WhatsApp payments, RCS capability checks and provider templates, IVR scenarios, number masking, stored voice files and mid-call recording.

### Where Vonage works differently, and what the bridge does about it

| Infobip feature | Difference on Vonage | What the bridge does |
|---|---|---|
| 2FA message wording, attempts and validity | Vonage Verify has its own wording unless the account has custom templates, allows 3 attempts and 15 minutes at most | Uses Verify when the template fits it (with a Verify custom template for the wording when the account has that feature). Otherwise it makes the PIN itself, sends your exact `messageText` with its placeholders over Vonage SMS or voice, and checks the code itself, so every Infobip setting is honoured. Connection option `twoFa`: `auto` (default), `verify`, `exact`. A dry run shows which way a request will go and why |
| Registration requests (`/resources/1/requests`) | Vonage has an API for some registrations and not others | `RCS_SENDER_LAUNCH` is submitted to the carriers through Channel Manager. `NUMBER_PURCHASE` buys the number. `TEN_DLC_BRAND` and `TEN_DLC_CAMPAIGN` (bridge additions) go to the Vonage 10DLC API. `ALPHANUMERIC_REGISTRATION` has no Vonage API, so it is delivered to a registration desk address set on the connection; the desk files it with Vonage and posts the outcome back, which the customer reads with `GET` |
| Creating an RCS sender | Vonage calls it an agent, and needs a registered brand and the countries to run in | Creates the agent from the Infobip fields, matching the brand by name. Countries or carriers come from `"vonage": { "countries": ["GB"] }` in the request or from the connection defaults. Carrier compliance details can ride along in `vonage.carrierRequirements` or be added before launch |
| Usage and metrics | Vonage's Reports API charges per record | The bridge folds each day of its own traffic into a permanent summary, so usage and metrics cover everything sent through it since setup, at no cost |
| WhatsApp quality | Vonage publishes the messaging limit and number status, not the number's quality rating | `status` and `currentLimit` come from Channel Manager; `qualityRating` is the lowest quality score among the account's approved templates, or `UNKNOWN` |

### What the bridge does itself

Vonage has no field for some Infobip options, so the bridge implements them:

- **Scheduling**: `sendAt`, delivery time windows and sending speed limits, with the `/bulks` endpoints to reschedule, pause and cancel.
- **Pull endpoints**: reports and inbox are stored so `GET .../reports` and `/inbox/reports` work, each item returned once.
- **Logs**: eight days of what went through the bridge.
- **WhatsApp template media**: example media addresses are downloaded and uploaded to WhatsApp.
- **Webhook retries**: your endpoint is retried on errors and timeouts.

### Dry run

Add the header `X-Bridge-Dry-Run: true` to any send. Nothing is sent or charged, and the answer shows the exact Vonage request the call translates to. This is the quickest way to check a payload before switching traffic.

```bash
curl -X POST https://your-bridge/whatsapp/1/message/text \
  -H "Authorization: App <bridge key>" \
  -H "X-Bridge-Dry-Run: true" \
  -H "Content-Type: application/json" \
  -d '{"from":"447700900100","to":"447700900123","content":{"text":"Hello"}}'
```

## Run it

Requirements: Node.js 18 or newer, a Vonage account, and for WhatsApp, RCS and Voice a Vonage application with its private key.

### Option 1: one account, configured by environment

```bash
git clone https://github.com/Omriak10/infobip-vonage-bridge.git
cd infobip-vonage-bridge
npm install
cp .env.example .env      # fill it in
node --env-file=.env index.js
```

The variables are described in `.env.example`. With `VONAGE_API_KEY`, `VONAGE_API_SECRET` and `BRIDGE_API_KEY` set, the bridge starts with one connection and your client code uses `Authorization: App <BRIDGE_API_KEY>`.

### Option 2: Docker

```bash
docker build -t infobip-bridge .
docker run -p 8080:8080 --env-file .env -v bridge-data:/data infobip-bridge
```

### Option 3: Vonage Cloud Runtime

```bash
vcr app create --name infobip-bridge
cp vcr.yml.example vcr.yml    # put in the application id and your values
vcr deploy
```

On VCR the bridge keeps its data in the instance state. Elsewhere it uses a JSON file (`STATE_FILE`, default `.local-state.json`).

### Several customers on one bridge

Set `ADMIN_PASS` and open `/admin`. The console creates one connection per customer from their Vonage API key and secret: it checks the account, creates a Vonage application whose webhooks point at the bridge, and issues the first bridge key. Default senders and the customer's webhook addresses are set there too. Connections can also be given as JSON in `BRIDGE_CONNECTIONS` (see `.env.example`).

### Point Vonage at the bridge

Each connection has its own webhook addresses, shown in the console and printed at start-up:

```
https://your-bridge/hooks/<connection>/<secret>/messages/inbound
https://your-bridge/hooks/<connection>/<secret>/messages/status
https://your-bridge/hooks/<connection>/<secret>/voice/answer
https://your-bridge/hooks/<connection>/<secret>/voice/event
https://your-bridge/hooks/<connection>/<secret>/sms/inbound
```

An application created by the console already has them. For an existing application, set them in the Vonage dashboard. Delivery reports for messages sent through the bridge do not depend on this: every send carries its own status address.

## Use it as a library

The translators are plain functions. They take the Infobip-shaped piece and return the Vonage-shaped one; nothing is sent.

```js
const bridge = require('infobip-bridge');
const conn = bridge.connection({ senders: { sms: 'Acme' } });

bridge.translate.sms(conn, { from: 'Acme', text: 'Hello' }, '447700900123');
// -> { url: 'https://rest.nexmo.com/sms/json', form: { from, to, text, type, ... }, parts: 1 }

bridge.translate.whatsapp('interactive/buttons', {
  body: { text: 'Pick one' },
  action: { buttons: [{ type: 'REPLY', id: 'yes', title: 'Yes' }] },
});
// -> { message_type: 'custom', custom: { type: 'interactive', interactive: { ... } } }

bridge.translate.whatsappTemplate({ templateName: 'promo', language: 'en', templateData: { body: { placeholders: ['Dana'] } } });
bridge.translate.rcs({ type: 'TEXT', text: 'Hi', suggestions: [{ type: 'REPLY', text: 'Yes', postbackData: 'y' }] });
bridge.translate.voiceNcco(conn, { text: 'Press 1', language: 'en-gb', maxDtmf: 1 });
```

## Tests

```bash
npm test
```

Seven suites (SMS, WhatsApp, RCS, voice messages, Calls API, numbers and unified API, management and 2FA) check the translation of requests and of simulated Vonage webhooks. They use dry-run mode, so nothing is sent. `test/live.js` sends real messages to numbers you give in environment variables; those cost money.

## How it is built

```
index.js           HTTP service: console API, Vonage webhooks, Infobip-shaped API
lib/core.js        connections, bridge keys, sealed secrets, Infobip errors and statuses, Vonage HTTP, message registry, scheduler
lib/pipeline.js    the path every message takes: dispatch, register, status webhook, report back
lib/sms.js         SMS            lib/whatsapp.js   WhatsApp        lib/rcs.js      RCS
lib/messages.js    unified API    lib/voice.js      voice messages  lib/calls.js    Calls API
lib/numbers.js     numbers and account              lib/text.js     SMS part counting, transliteration
lib/manage.js      subscriptions, blocklist, accounts, API keys, audit, usage, resources, Channel Manager
lib/verify.js      2FA on Vonage Verify, number lookup on Number Insight
lib/library.js     the translators as a library
```

Secrets (Vonage API secrets and private keys) are encrypted at rest with AES-256-GCM when `STATE_KEY` is set. Bridge keys are stored as SHA-256 hashes.

## API sources

The translations were written against the published specifications of both platforms.

### Infobip

- OpenAPI specifications, one per product, listed at https://api.infobip.com/platform/1/openapi/available-products
  - SMS: https://api.infobip.com/platform/1/openapi/sms
  - WhatsApp: https://api.infobip.com/platform/1/openapi/whatsapp
  - RCS: https://api.infobip.com/platform/1/openapi/rcs
  - Messages API: https://api.infobip.com/platform/1/openapi/messages-api
  - Voice (voice messages, Calls API, click-to-call): https://api.infobip.com/platform/1/openapi/voice
  - Numbers: https://api.infobip.com/platform/1/openapi/numbers
  - Account management: https://api.infobip.com/platform/1/openapi/account-management
  - Subscriptions: https://api.infobip.com/platform/1/openapi/subscriptions-api
  - 2FA: https://api.infobip.com/platform/1/openapi/2fa
  - Number lookup: https://api.infobip.com/platform/1/openapi/number-lookup
  - Blocklist: https://api.infobip.com/platform/1/openapi/blocklist
  - Applications and entities: https://api.infobip.com/platform/1/openapi/application-entity
  - Resources (registration): https://api.infobip.com/platform/1/openapi/resources
  - Billing usage: https://api.infobip.com/platform/1/openapi/billing-usage-api
  - Metrics: https://api.infobip.com/platform/1/openapi/metrics-api
- API reference: https://www.infobip.com/docs/api
- Status and error codes: https://www.infobip.com/docs/essentials/api-essentials/response-status-and-error-codes
- Official Java SDK, used to cross-check models: https://github.com/infobip/infobip-api-java-client

### Vonage

- SMS API: https://developer.vonage.com/en/api/sms
- SMS delivery receipts: https://developer.vonage.com/en/messaging/sms/guides/delivery-receipts
- Messages API (SMS, WhatsApp, RCS): https://developer.vonage.com/en/api/messages
- Messages API custom objects: https://developer.vonage.com/en/messages/concepts/custom-objects
- WhatsApp template management: https://developer.vonage.com/en/api/whatsapp-template-management
- Voice API: https://developer.vonage.com/en/api/voice
- NCCO reference: https://developer.vonage.com/en/voice/voice-api/ncco-reference
- Voice webhooks: https://developer.vonage.com/en/voice/voice-api/webhook-reference
- Numbers API: https://developer.vonage.com/en/api/numbers
- Account API: https://developer.vonage.com/en/api/account
- Application API: https://developer.vonage.com/en/api/application.v2
- Verify API (v2): https://developer.vonage.com/en/api/verify.v2
- Number Insight: https://developer.vonage.com/en/api/number-insight
- Subaccounts API: https://developer.vonage.com/en/api/subaccounts
- Audit API: https://developer.vonage.com/en/api/audit
- Channel Manager (RCS agents and test devices, WhatsApp number profile): `https://api.nexmo.com/v1/channel-manager/...`, the API behind the Vonage dashboard's RCS and WhatsApp pages. It has no public reference page; the calls used are in `lib/manage.js`.
- 10DLC API (US long code registration, referenced for registration requests): https://developer.vonage.com/en/api/10dlc
- Vonage Cloud Runtime: https://developer.vonage.com/en/vonage-cloud-runtime/overview

### Channel formats carried through Vonage's custom message type

- WhatsApp Cloud API messages (Meta): https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages
- RCS Business Messaging agent messages (Google): https://developers.google.com/business-communications/rcs-business-messaging/reference/rest/v1/phones.agentMessages

## License

MIT
