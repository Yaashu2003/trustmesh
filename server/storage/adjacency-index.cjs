'use strict';
const { compareEvents } = require('../events/canonical-event.cjs'); const { accountEdgeCap } = require('../config/risk-config.cjs');
function lowerBound(list, item) { let lo = 0, hi = list.length; while (lo < hi) { const mid = (lo + hi) >>> 1; if (compareEvents(list[mid], item) < 0) lo = mid + 1; else hi = mid; } return lo; }
class AdjacencyIndex {
  constructor({ cap = accountEdgeCap, isMerchantHub = () => false } = {}) { this.cap = cap; this.isMerchantHub = isMerchantHub; this.nodes = new Map(); this.candidates = new Map(); }
  #node(id) { if (!this.nodes.has(id)) this.nodes.set(id, { incoming: [], outgoing: [] }); return this.nodes.get(id); }
  insert(e) { if (e.status && e.status !== 'SETTLED') return false; for (const [id, direction] of [[e.sourceAccount || e.from, 'outgoing'], [e.destinationAccount || e.to, 'incoming']]) { if (this.isMerchantHub(id)) continue; const list = this.#node(id)[direction]; const i = lowerBound(list, e); list.splice(i, 0, e); if (list.length > this.cap) list.splice(0, list.length - this.cap); } return true; }
  window(account, direction, fromTs = -Infinity, toTs = Infinity) { const list = this.nodes.get(account)?.[direction === 'in' ? 'incoming' : direction === 'out' ? 'outgoing' : direction] || []; let lo = 0, hi = list.length; while (lo < hi) { const m = (lo + hi) >>> 1; if (list[m].eventTimestamp < fromTs) lo = m + 1; else hi = m; } const out = []; for (let i = lo; i < list.length && list[i].eventTimestamp <= toTs; i++) out.push(list[i]); return out; }
  withCandidate(edge) { return { incoming: [...this.window(edge.destinationAccount, 'in'), edge].sort(compareEvents), outgoing: [...this.window(edge.sourceAccount, 'out'), edge].sort(compareEvents), candidate: true }; }
  discardCandidate(id) { this.candidates.delete(id); }
}
module.exports = { AdjacencyIndex, lowerBound };
