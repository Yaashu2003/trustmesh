'use strict';
const { inboundEntropy, classifyRole, depletionRatio, holdingTime } = require('../agents/mule-roles.cjs');
class GraphPrint {
  constructor({ eventStore, keydb = null, now = Date.now } = {}) { this.eventStore = eventStore; this.keydb = keydb; this.now = now; this.dirty = new Set(); this.cache = new Map(); }
  markDirty(account) { this.dirty.add(account); }
  computeLocalMetrics(account, { sharedDeviceClusterSize = 0 } = {}) { const ins=this.eventStore.byDestination(account), outs=this.eventStore.bySource(account); const senders=new Set(ins.map(e=>e.sourceAccount)), receivers=new Set(outs.map(e=>e.destinationAccount)); const iv=ins.reduce((n,e)=>n+e.amountPaise,0), ov=outs.reduce((n,e)=>n+e.amountPaise,0); const p={uniqueSenders:senders.size,inboundEntropy:inboundEntropy(ins),depletionRatio:depletionRatio(iv,ov),holdingTimeSeconds:holdingTime(ins,outs)}; return { account, inDegree:ins.length,outDegree:outs.length,uniqueSenders:p.uniqueSenders,uniqueReceivers:receivers.size,inboundEntropy:p.inboundEntropy,outboundEntropy:inboundEntropy(outs.map(e=>({...e,sourceAccount:e.destinationAccount}))),inOutValueRatio:iv?ov/iv:0,passThroughDepletion:p.depletionRatio,medianHoldTimeSeconds:p.holdingTimeSeconds,shortWindowVelocity:outs.filter(e=>e.eventTimestamp>=this.now()-300000).length,splitBurstCount:outs.filter(e=>e.eventTimestamp>=this.now()-300000).length,collectorFanInMotif:senders.size>=8,distributorFanOutMotif:outs.length>=4,relayChainMotif:false,distinctRailsUsed:new Set([...ins,...outs].map(e=>e.rail)).size,sharedDeviceClusterSize,role:classifyRole(p),computedAt:this.now() }; }
  applyBatchMetrics(account, batch) { const merged={...(this.cache.get(account)||this.computeLocalMetrics(account)),...batch}; this.cache.set(account,merged); return merged; }
  buildGraphPrint(account) { const value=this.cache.get(account)||this.computeLocalMetrics(account); this.cache.set(account,value); return value; }
  flushDirty() { const out=[]; for(const id of this.dirty){ const v=this.computeLocalMetrics(id); this.cache.set(id,v); if(this.keydb)this.keydb.set(`graphprint:${id}`,v); out.push(v); } this.dirty.clear(); return out; }
}
module.exports = { GraphPrint };
