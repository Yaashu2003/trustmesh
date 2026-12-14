'use strict';
function escalationNeeded(e = {}) { return !!(e.crossRailExit || e.taintPaise > 0 || e.activeAttestation || e.collector || e.distributor || e.cacheStale || e.drunixUnhealthy); }
function decide({ scores = {}, evidence = {} } = {}) {
  const values = Object.values(scores).filter(Number.isFinite); const max = values.length ? Math.max(...values) : 0;
  const expires = typeof evidence.attestation?.expiresAt === 'string' ? Date.parse(evidence.attestation.expiresAt) : Number(evidence.attestation?.expiresAt);
  const verified = evidence.attestation?.verified === true && evidence.attestation.status === 'ACTIVE' && evidence.attestation.disputed !== true && expires > (evidence.now ?? Date.now());
  let verdict = 'APPROVE', reasonCode = 'RISK_WITHIN_POLICY';
  if (evidence.atoVictim || evidence.cacheStale || evidence.drunixUnhealthy) { verdict = evidence.crossRailExit ? 'HOLD' : 'STEP_UP'; reasonCode = evidence.atoVictim ? 'ATO_STEP_UP' : 'INTELLIGENCE_UNAVAILABLE'; }
  else if (verified || evidence.policyMandate === true) { verdict = 'BLOCK'; reasonCode = verified ? 'VERIFIED_ACTIVE_ATTESTATION' : 'POLICY_MANDATE'; }
  else if (evidence.crossRailExit && (evidence.taintPaise > 0 || evidence.collector || evidence.distributor || evidence.activeAttestation)) { verdict = 'HOLD'; reasonCode = 'HIGH_RISK_CROSS_RAIL_EXIT'; }
  else if (evidence.analystHold || max >= 0.6) { verdict = 'HOLD'; reasonCode = 'ELEVATED_RISK_REVIEW'; }
  else if (max >= 0.35) { verdict = 'STEP_UP'; reasonCode = 'STEP_UP_REQUIRED'; }
  return { verdict, reasonCode, reason: reasonCode, score: max, path: escalationNeeded(evidence) ? 'CONSORTIUM' : 'FAST' };
}
module.exports = { decide, escalationNeeded };
