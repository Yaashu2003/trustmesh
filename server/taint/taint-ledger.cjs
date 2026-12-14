'use strict';

const { compareEvents } = require('../events/canonical-event.cjs');

class TaintLedger {
  constructor() { this.accounts = new Map(); this.roots = new Map(); this.credits = new Map(); this.allocations = new Map(); this.deficits = []; }
  #account(id) { if (!this.accounts.has(id)) this.accounts.set(id, { balancePaise: 0, lots: [] }); return this.accounts.get(id); }
  openRoot({ rootId, creditEventId, account, amountPaise, ts, reportingBank }) {
    if (!rootId || !Number.isSafeInteger(amountPaise) || amountPaise <= 0) throw new TypeError('valid rootId and amountPaise required');
    const root = { rootId, creditEventId, account, amountPaise, ts, reportingBank }; this.roots.set(rootId, root); return root;
  }
  applyCredit(event) {
    const accountId = event.destinationAccount || event.account; const amount = event.amountPaise;
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new TypeError('credit amountPaise must be a positive integer');
    const roots = Object.fromEntries(Object.entries(event.rootTaint || {}).map(([id, n]) => [id, Math.max(0, Math.floor(n))]));
    const tainted = Object.values(roots).reduce((a, b) => a + b, 0); if (tainted > amount) throw new RangeError('credit taint cannot exceed credit amount');
    const lot = { creditId: event.eventId, rootTaint: roots, cleanPaise: amount - tainted };
    const account = this.#account(accountId); account.lots.push(lot); account.balancePaise += amount;
    this.credits.set(event.eventId, { amountPaise: amount, account: accountId, rootTaint: roots, spentTaint: {}, event });
    return this.snapshot(accountId);
  }
  #availableRoot(account, rootId) { return account.lots.reduce((n, lot) => n + (lot.rootTaint[rootId] || 0), 0); }
  #allocate(lots, rootId, requested) {
    let left = requested; const total = lots.reduce((n, lot) => n + (rootId === null ? lot.cleanPaise : (lot.rootTaint[rootId] || 0)), 0); const refs = [];
    if (!total || !requested) return refs;
    for (let i = 0; i < lots.length; i++) {
      const lot = lots[i], available = rootId === null ? lot.cleanPaise : (lot.rootTaint[rootId] || 0);
      const take = i === lots.length - 1 ? Math.min(available, left) : Math.min(available, Math.floor(requested * available / total));
      if (!take) continue; left -= take;
      if (rootId === null) lot.cleanPaise -= take; else lot.rootTaint[rootId] -= take;
      refs.push({ lot, creditId: lot.creditId, rootId, amountPaise: take });
    }
    if (left > 0) { for (let i = refs.length - 1; i >= 0 && left; i--) { const r=refs[i], available=rootId===null?r.lot.cleanPaise:(r.lot.rootTaint[rootId]||0), take=Math.min(left,available); if(take){if(rootId===null)r.lot.cleanPaise-=take;else r.lot.rootTaint[rootId]-=take;r.amountPaise+=take;left-=take;} } }
    return refs;
  }
  applyDebit(event) {
    const source = this.#account(event.sourceAccount), amount = event.amountPaise;
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new TypeError('debit amountPaise must be a positive integer');
    if (amount > source.balancePaise) throw new RangeError(`Debit ${amount} exceeds available balance ${source.balancePaise}`);
    const rootIds = new Set(source.lots.flatMap(lot => Object.keys(lot.rootTaint))); const totalByRoot = new Map([...rootIds].map(id => [id, this.#availableRoot(source, id)]));
    const rootOut = new Map([...totalByRoot].map(([id, available]) => [id, Math.floor(amount * available / source.balancePaise)]));
    const rootSum = [...rootOut.values()].reduce((a, b) => a + b, 0); const cleanOut = amount - rootSum; const consumed=[];
    for (const [rootId, n] of rootOut) consumed.push(...this.#allocate(source.lots, rootId, n));
    consumed.push(...this.#allocate(source.lots, null, cleanOut));
    source.balancePaise -= amount;
    const destination = event.external ? null : this.#account(event.destinationAccount); if(destination)destination.balancePaise += amount;
    for (const ref of consumed) {
      if (event.external) { const credit=this.credits.get(ref.creditId); if(credit&&ref.rootId!==null)credit.spentTaint[ref.rootId]=(credit.spentTaint[ref.rootId]||0)+ref.amountPaise; continue; }
      let lot = destination.lots.find(x => x.creditId === ref.creditId); if (!lot) { lot={ creditId:ref.creditId,rootTaint:{},cleanPaise:0 }; destination.lots.push(lot); }
      if (ref.rootId === null) lot.cleanPaise += ref.amountPaise; else lot.rootTaint[ref.rootId]=(lot.rootTaint[ref.rootId]||0)+ref.amountPaise;
    }
    const refs=consumed.map(({creditId,rootId,amountPaise})=>({creditId,rootId,amountPaise})); this.allocations.set(event.eventId,{...event,refs});
    return { source:this.snapshot(event.sourceAccount), destination:this.snapshot(event.destinationAccount), allocations:refs };
  }
  applyReversal(event) {
    const creditId=event.parentTxId||event.creditEventId||event.eventId, credit=this.credits.get(creditId);
    if(!credit){const d={eventId:event.eventId,status:'UNRESOLVED_CONSUMED_DEFICIT',amountPaise:event.amountPaise||0};this.deficits.push(d);return d;}
    let remaining=0; for(const account of this.accounts.values()){for(const lot of account.lots){if(lot.creditId!==creditId)continue;const amount=lot.cleanPaise+Object.values(lot.rootTaint).reduce((a,b)=>a+b,0);if(amount){remaining+=amount;account.balancePaise-=amount;lot.cleanPaise=0;lot.rootTaint={};}}account.lots=account.lots.filter(lot=>lot.cleanPaise||Object.values(lot.rootTaint).some(Boolean));}
    const rootAmount=Object.values(credit.rootTaint||{}).reduce((a,b)=>a+b,0);const consumed=Object.values(credit.spentTaint||{}).reduce((a,b)=>a+b,0);const deficit=Math.max(consumed,rootAmount-remaining,0);const result={eventId:event.eventId,creditEventId:creditId,reclaimedPaise:remaining,deficitPaise:deficit,status:deficit?'UNRESOLVED_CONSUMED_DEFICIT':'RECLAIMED'};if(deficit)this.deficits.push(result);return result;
  }
  ingest(events) { const out=[];for(const event of [...events].sort(compareEvents)){if(event.status==='SETTLED'){if(event.rootTaint)this.applyCredit(event);else if(event.sourceAccount&&event.destinationAccount)this.applyDebit(event);else this.applyCredit(event);}else if(event.status==='REVERSED')out.push(this.applyReversal(event));}return out; }
  snapshot(accountId) { const account=this.#account(accountId),roots={};for(const lot of account.lots)for(const [rootId,n] of Object.entries(lot.rootTaint))roots[rootId]=(roots[rootId]||0)+n;return {account:accountId,balancePaise:account.balancePaise,roots,deficits:this.deficits.filter(d=>d.account===accountId)}; }
}
module.exports = { TaintLedger };
