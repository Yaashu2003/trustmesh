'use strict';
class DpipAdapter {
  constructor({mode=process.env.TRUSTMESH_DPIP_MODE||'mock'}={}){this.mode=mode;this.records=new Map();this.feedbackRows=[];}
  ingest(record){if(this.mode!=='mock')throw new Error('DPIP live integration is not configured');const id=String(record.id||record.token||'');if(!id)throw new TypeError('DPIP record id is required');this.records.set(id,{...record,status:record.status||'ACTIVE'});return this.records.get(id);}
  screen(token){const row=this.records.get(String(token));return row&&row.status==='ACTIVE'?{match:true,hardVeto:false,reason:row.reason||'Mock DPIP risk signal'}:{match:false,hardVeto:false};}
  feedback(item){this.feedbackRows.push({...item,at:item.at||new Date().toISOString()});return {accepted:true};}
  revoke(id){const x=this.records.get(String(id));if(!x)return false;x.status='REVOKED';return true;}
  dispute(id){const x=this.records.get(String(id));if(!x)return false;x.status='DISPUTED';return true;}
}
module.exports={DpipAdapter};
