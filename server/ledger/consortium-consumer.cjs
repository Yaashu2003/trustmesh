'use strict';
class ConsortiumConsumer {
  constructor({ drunix, keydb, eventStore, now = Date.now, staleAfterMs = 60000 } = {}) { this.drunix=drunix;this.keydb=keydb;this.eventStore=eventStore;this.now=now;this.staleAfterMs=staleAfterMs;this.offset=String(keydb?.getPersistent('consumer:status')?.checkpoint||'');this.versions=new Map(); }
  #advance(event, at) { if(event.offset)this.offset=String(event.offset);this.keydb.setPersistent('consumer:status',{checkpoint:this.offset,lastEventTime:at}); }
  async apply(event) {
    const parsedAt = typeof event.eventTime === 'string' ? Date.parse(event.eventTime) : Number(event.eventTime || this.now()); const at=Number.isFinite(parsedAt)?parsedAt:this.now();
    if (event.action === 'ROOT_RESOLVED') {
      for (const k of this.keydb.keys('alert:')) { const entry=this.keydb.getPersistent(k);let changed=false;for(const a of entry?.attestations||[])if(a.rootEventId===event.rootEventId&&a.status!==event.status){a.status=event.status;changed=true;}if(changed){entry.graphVersion++;entry.lastEventTime=at;entry.lastAppliedOffset=event.offset||this.offset;this.keydb.setPersistent(k,entry);} }
      this.#advance(event,at);return true;
    }
    const a=event.attestation||event;const key=String(a.attestationId||event.attestationId||'');const version=Number(a.version||event.version||1);if(!key){this.#advance(event,at);return false;}if((this.versions.get(key)||0)>=version){this.#advance(event,at);return false;}const token=String(a.entityToken||event.entityToken||'');if(!token){this.#advance(event,at);return false;}const alertKey=`alert:${token}`;const entry=this.keydb.getPersistent(alertKey)||{attestations:[],graphVersion:0,lastAppliedOffset:this.offset,lastEventTime:0,isStale:false};const current=entry.attestations.find(x=>x.attestationId===key);if(Number(current?.version||0)>=version){this.#advance(event,at);return false;}this.versions.set(key,version);entry.attestations=entry.attestations.filter(x=>x.attestationId!==key);entry.attestations.push({...a,verified:true});entry.graphVersion++;entry.lastEventTime=at;entry.lastAppliedOffset=event.offset||this.offset;entry.isStale=false;this.keydb.setPersistent(alertKey,entry);this.#advance(event,at);return true;
  }
  async poll(limit=100){const events=await this.drunix.listAttestationEventsSince(this.offset,limit);let applied=0;for(const e of events||[])if(await this.apply(e))applied++;return {applied,checkpoint:this.offset};}
  async reconcile(){return {offset:this.offset,eventCount:this.eventStore?.events?.length||0};}
  checkpoint(){return this.offset;}
  isStale(now=this.now()){return !this.offset||now-(Number(this.keydb.getPersistent('consumer:status')?.lastEventTime||0))>this.staleAfterMs;}
  status(){const lastEventTime=Number(this.keydb.getPersistent('consumer:status')?.lastEventTime||0);return {checkpoint:this.offset,lastEventTime,isStale:!lastEventTime||this.now()-lastEventTime>this.staleAfterMs};}
}
module.exports={ConsortiumConsumer};
