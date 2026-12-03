'use strict';
// Storage. On Vonage Cloud Runtime: the instance state (Redis-backed). Anywhere else: memory mirrored to a JSON file.
// All values are stored as JSON strings. Helpers: kv get/set/del, hash (map) ops, list ops.

let raw = null;
try { if (process.env.VCR_PORT || process.env.NERU_APP_PORT || process.env.VCR_INSTANCE_SERVICE_NAME) { const { vcr } = require('@vonage/vcr-sdk'); raw = vcr.getInstanceState(); } } catch (e) { raw = null; }
if (!raw) {
  // Not on VCR: keep everything in memory and, unless STATE_FILE=off, mirror it to a JSON file so a restart loses nothing.
  const fs = require('fs'), path = require('path');
  const FILE = process.env.STATE_FILE === 'off' ? null : path.resolve(process.env.STATE_FILE || '.local-state.json');
  let kv = new Map(), maps = new Map(), lists = new Map();
  if (FILE && fs.existsSync(FILE)) { try { const d = JSON.parse(fs.readFileSync(FILE, 'utf8')); kv = new Map(d.kv || []); maps = new Map((d.maps || []).map(([k, v]) => [k, new Map(v)])); lists = new Map(d.lists || []); } catch (e) { console.error('[state] could not read', FILE, e.message); } }
  let dirty = null;
  const save = () => { if (!FILE || dirty) return; dirty = setTimeout(() => { dirty = null; try { fs.writeFileSync(FILE + '.tmp', JSON.stringify({ kv: [...kv], maps: [...maps].map(([k, v]) => [k, [...v]]), lists: [...lists] })); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { console.error('[state] save failed', e.message); } }, 300); dirty.unref && dirty.unref(); };
  raw = {
    async get(k) { return kv.has(k) ? kv.get(k) : null; }, async set(k, v) { kv.set(k, v); save(); return 'OK'; }, async delete(k) { kv.delete(k); maps.delete(k); lists.delete(k); save(); return '1'; },
    async mapGetAll(h) { return Object.fromEntries(maps.get(h) || []); }, async mapSet(h, o) { if (!maps.has(h)) maps.set(h, new Map()); for (const [k, v] of Object.entries(o)) maps.get(h).set(k, v); save(); return 'OK'; },
    async mapGetValue(h, k) { const v = (maps.get(h) || new Map()).get(k); return v == null ? null : v; }, async mapDelete(h, ks) { for (const k of ks) (maps.get(h) || new Map()).delete(k); save(); return '1'; },
    async listAppend(l, v) { if (!lists.has(l)) lists.set(l, []); lists.get(l).push(v); save(); return String(lists.get(l).length); },
    async listRange(l, a, b) { const x = lists.get(l) || []; return x.slice(a, b === -1 ? undefined : b + 1); },
    async listTrim(l, a, b) { const x = lists.get(l) || []; lists.set(l, x.slice(a, b === -1 ? undefined : b + 1)); save(); return 'OK'; },
    async listLength(l) { return String((lists.get(l) || []).length); },
  };
  if (!process.env.BRIDGE_QUIET) console.log('[state] ' + (FILE ? 'local file ' + FILE : 'memory only'));
}

const J = (v) => { if (v == null) return null; if (typeof v === 'string') { try { return JSON.parse(v); } catch (e) { return null; } } return v; };
const S = (v) => JSON.stringify(v);

module.exports = {
  raw,
  async get(k, dflt = null) { const v = J(await raw.get(k)); return v == null ? dflt : v; },
  async set(k, v) { return raw.set(k, S(v)); },
  async del(k) { return raw.delete(k); },
  // hash
  async hall(h) { const o = await raw.mapGetAll(h); const out = {}; for (const [k, v] of Object.entries(o || {})) { const j = J(v); if (j != null) out[k] = j; } return out; },
  async hget(h, k) { return J(await raw.mapGetValue(h, k)); },
  async hset(h, k, v) { return raw.mapSet(h, { [k]: S(v) }); },
  async hsetMany(h, obj) { const o = {}; for (const [k, v] of Object.entries(obj)) o[k] = S(v); if (!Object.keys(o).length) return '0'; return raw.mapSet(h, o); },
  async hdel(h, keys) { const ks = Array.isArray(keys) ? keys : [keys]; if (!ks.length) return '0'; return raw.mapDelete(h, ks); },
  // list
  async lpush(l, v) { return raw.listAppend(l, S(v)); },
  async lrange(l, a = 0, b = -1) { const x = await raw.listRange(l, a, b); return (x || []).map(J).filter((v) => v != null); },
  async ltrimLast(l, n) { return raw.listTrim(l, -n, -1); },
  async llen(l) { return Number(await raw.listLength(l)) || 0; },
};
