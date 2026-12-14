'use strict';
const { createHmac, randomBytes } = require('node:crypto');
function canonicalize(kind, value) {
  const raw = String(value ?? '').trim();
  if (kind === 'vpa') { const v = raw.toLowerCase().replace(/\s+/g, ''); if (!/^[^@\s]+@[^@\s]+$/.test(v)) throw new TypeError('Invalid VPA'); return `v1:vpa:${v}`; }
  if (kind === 'ifsc_acct') { const [ifsc, ...acct] = raw.split(':'); if (!/^[A-Z]{4}0[A-Z0-9]{6}$/i.test(ifsc || '') || !acct.join(':').trim()) throw new TypeError('Expected IFSC:account'); return `v1:ifsc_acct:${ifsc.toUpperCase()}:${acct.join(':').trim()}`; }
  throw new TypeError(`Unsupported identity kind: ${kind}`);
}
class KeyRing {
  constructor({ currentId = process.env.TRUSTMESH_KEY_ID || 'local', keys, overlapMs = 86400000, now = Date.now } = {}) {
    this.now = now; this.overlapMs = overlapMs; this.keys = new Map(); this.previous = null;
    if (keys) for (const [id, key] of Object.entries(keys)) this.keys.set(id, Buffer.from(key, 'utf8'));
    const configured = process.env.TRUSTMESH_HMAC_KEY;
    if (!this.keys.has(currentId)) {
      if (configured && Buffer.byteLength(configured, 'utf8') >= 32) this.keys.set(currentId, Buffer.from(configured, 'utf8'));
      else if (configured) throw new Error('TRUSTMESH_HMAC_KEY must contain at least 32 UTF-8 bytes.');
      else if (process.env.TRUSTMESH_ALLOW_DEV_KEY === '1') { this.keys.set(currentId, randomBytes(32)); console.warn('WARNING: TrustMesh is using an ephemeral development token key; tokens will change on restart.'); }
      else throw new Error('TRUSTMESH_HMAC_KEY is required; set TRUSTMESH_ALLOW_DEV_KEY=1 only for local development.');
    }
    this.currentId = currentId;
  }
  current() { return this.currentId; }
  get(id) { return this.keys.get(id) || null; }
  rotate(id, key) { if (!id || !key || Buffer.byteLength(String(key), 'utf8') < 32) throw new TypeError('key id and a key of at least 32 UTF-8 bytes are required'); this.previous = { id: this.currentId, until: this.now() + this.overlapMs }; this.keys.set(id, Buffer.from(key)); this.currentId = id; }
  tokenize(canonical, keyId = this.currentId) { const key = this.get(keyId); if (!key) throw new Error(`Unknown key id: ${keyId}`); return `tm1:${keyId}:${createHmac('sha256', key).update(String(canonical)).digest('hex')}`; }
  lookupTokens(canonical) { const out = [this.tokenize(canonical)]; if (this.previous && this.previous.until >= this.now()) out.push(this.tokenize(canonical, this.previous.id)); return out; }
}
class TokenProvider { tokenize() { throw new Error('TokenProvider.tokenize must be implemented'); } lookupTokens() { throw new Error('TokenProvider.lookupTokens must be implemented'); } }
const defaultKeyRing = new KeyRing();
function tokenizeEntity(value) { return defaultKeyRing.tokenize(`v1:entity:${String(value ?? '').trim()}`); }
module.exports = { canonicalize, tokenize: (canonical, keyId, ring = defaultKeyRing) => ring.tokenize(canonical, keyId), tokenizeEntity, defaultKeyRing, KeyRing, TokenProvider };
