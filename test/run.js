'use strict';
// Runs every suite in its own process. Nothing is sent: the suites use dry-run mode and simulated webhooks.
const { spawnSync } = require('child_process');
let bad = 0;
for (const f of ['sms', 'whatsapp', 'rcs', 'voice', 'calls', 'numbers', 'manage']) {
  const r = spawnSync(process.execPath, [__dirname + '/' + f + '.test.js'], { encoding: 'utf8' });
  const lines = (r.stdout || '').trim().split('\n').filter((l) => !l.includes('Infobip bridge on'));
  console.log(f.padEnd(9), lines.join('\n          '));
  if (!/\b0 failed/.test(r.stdout || '')) bad++;
}
process.exit(bad ? 1 : 0);
