'use strict';
const { escalationNeeded } = require('../agents/policy-orchestrator.cjs');

async function dispatchScreening({ result, evidence, rail='UPI', drunix, policyMandate=false, localOnly }) {
  const verifiedAttestation=evidence.attestation?.verified===true&&evidence.attestation.status==='ACTIVE'&&!evidence.attestation.disputed&&(typeof evidence.attestation.expiresAt==='string'?Date.parse(evidence.attestation.expiresAt):Number(evidence.attestation.expiresAt))>Date.now();
  const hardMandate=policyMandate||verifiedAttestation;
  result.path=escalationNeeded(evidence)?'CONSORTIUM':'FAST';
  result.resolutionTier=result.path==='CONSORTIUM'?'TIER_3_TRAIL_ESCALATION':(result.resolutionTier||'TIER_1_FAST_GATE');
  result.ledger={...localOnly(result),mode:drunix.mode,path:result.path};
  if(result.path==='CONSORTIUM'&&drunix.enabled&&result.verdict!=='STEP_UP'){
    try{result.ledger=await drunix.commitDecision(result,result.evidence);if(result.ledger.verified&&result.ledger.verdict!==result.verdict){result.verdict=result.ledger.verdict;result.reason=result.ledger.reason;result.reasons=[...new Set([`DRUNIX on-chain enforcement: ${result.ledger.reason}`,...result.reasons])];}}
    catch(error){result.ledger={...result.ledger,unavailable:true,reason:error.message};if(!hardMandate)result.verdict=rail==='UPI'?'STEP_UP':'HOLD';result.reason='Consortium intelligence is unavailable; transaction held for a safe retry.';result.reasons=[...result.reasons,result.reason];}
  }else if(result.path==='CONSORTIUM'&&!drunix.enabled&&!hardMandate){result.verdict=rail==='UPI'?'STEP_UP':'HOLD';result.reason='Consortium intelligence is unavailable; transaction held for a safe retry.';result.reasons=[...result.reasons,result.reason];}
  return result;
}
module.exports={dispatchScreening};
