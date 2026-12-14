'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { tokenizeEntity } = require('../identity/tokenizer.cjs');
const { POLICY_VERSION } = require('../agents/reason-codes.cjs');
const { orchestrate } = require('../agents/orchestrator.cjs');

function pseudonymizeId(entityId) {
  return tokenizeEntity(entityId);
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function computeSnapshotHash(snapshot) {
  return `sha256:${createHash('sha256').update(stableStringify(snapshot)).digest('hex')}`;
}

function buildFeatureSnapshot(result) {
  const tvp = result.agents?.tvp || {};
  const behavior = result.agents?.behavior || {};
  const graph = result.agents?.graph || {};
  return {
    policyVersion: result.policyVersion || POLICY_VERSION,
    challengerVersion: result.challenger?.modelVersion || null,
    amountInr: result.amount,
    senderHash: pseudonymizeId(result.from),
    receiverHash: pseudonymizeId(result.to),
    tvpFeatures: {
      amountRatio: Math.round(Number(tvp.amountRatio ?? 1) * 1000) / 1000,
      velocity: Number(tvp.velocity ?? 1),
      night: Number(tvp.night ?? 0),
    },
    behaviorFeatures: {
      newDevice: !!behavior.newDevice,
      newSim: !!behavior.newSim,
      speedKmh: Math.round(Number(behavior.speedKmh ?? 0) * 10) / 10,
      deviceAccountCount: Number(behavior.deviceAccountCount ?? 1),
      scriptedInput: !!result.signals?.scriptedInput,
    },
    graphFeatures: graph.features || {},
    layaFeatures: result.laya ? {
      used: !!result.laya.used,
      intent: result.laya.intent || null,
      scamProbability: result.laya.scamProbability ?? 0,
    } : null,
    agentScores: {
      tvp: Math.round(Number(tvp.score ?? 0) * 1000000) / 1000000,
      behavior: Math.round(Number(behavior.score ?? 0) * 1000000) / 1000000,
      graph: Math.round(Number(graph.score ?? 0) * 1000000) / 1000000,
    },
    reasonCodes: (result.reasonCodes || []).map(item => ({
      code: item.code,
      agent: item.agent,
      logitDelta: item.logitDelta,
      probDelta: item.probDelta,
    })),
    verdict: result.verdict,
    resolutionTier: result.resolutionTier || 'TIER_1_FAST_GATE',
  };
}

function replayAuditRecord(record) {
  if (!record) return { ok: false, error: 'Audit record not found' };

  const baseForHash = { ...record };
  const recordedHash = baseForHash.hash;
  delete baseForHash.hash;
  const computedChainHash = createHash('sha256').update(JSON.stringify(baseForHash)).digest('hex');
  const chainHashValid = computedChainHash === recordedHash;

  const snapshot = record.featureSnapshot || null;
  if (!snapshot) {
    return {
      ok: chainHashValid,
      chainHashValid,
      snapshotValid: false,
      replayedVerdict: record.verdict,
      matchesRecorded: true,
      note: 'Legacy audit entry without featureSnapshot; chain hash verified only.',
    };
  }

  const computedSnapshotHash = computeSnapshotHash(snapshot);
  const snapshotValid = computedSnapshotHash === record.snapshotHash;
  const replayedDecision = orchestrate(snapshot.agentScores, { policyVersion: snapshot.policyVersion });

  // Registry overrides and analyst reviews are valid state transitions recorded on top of initial orchestration.
  const hasRegistryOverride = (snapshot.reasonCodes || []).some(r => r.code === 'R13_FRAUD_REGISTRY_HIT');
  const isAnalystReview = Boolean(record.review);
  const expectedVerdict = isAnalystReview
    ? record.verdict
    : hasRegistryOverride
      ? 'BLOCK'
      : replayedDecision.verdict;

  const matchesRecorded = expectedVerdict === record.verdict;

  return {
    ok: chainHashValid && snapshotValid && matchesRecorded,
    transactionId: record.transactionId,
    policyVersion: snapshot.policyVersion,
    chainHashValid,
    snapshotHash: record.snapshotHash,
    computedSnapshotHash,
    snapshotValid,
    recordedVerdict: record.verdict,
    replayedVerdict: expectedVerdict,
    orchestratorVerdict: replayedDecision.verdict,
    matchesRecorded,
    isAnalystReview,
    hasRegistryOverride,
    reasonCodes: snapshot.reasonCodes,
    agentScores: snapshot.agentScores,
  };
}

function loadExistingState({ auditPath, blockPath, registryPath, store }) {
  let sequence = 0;
  let previousHash = '0'.repeat(64);
  const counters = { screened: 0, approved: 0, held: 0, blocked: 0, stoppedAmount: 0 };

  if (fs.existsSync(auditPath)) {
    const lines = fs.readFileSync(auditPath, 'utf8').split('\n').filter(Boolean);
    const seenTx = new Set();
    for (const line of lines) {
      try {
        const row = JSON.parse(line);
        if (typeof row.sequence === 'number' && row.sequence > sequence) sequence = row.sequence;
        if (row.hash) previousHash = row.hash;
        if (!row.review && row.transactionId && !seenTx.has(row.transactionId)) {
          seenTx.add(row.transactionId);
          counters.screened++;
          if (row.verdict === 'APPROVE') counters.approved++;
          else if (row.verdict === 'HOLD') counters.held++;
          else if (row.verdict === 'BLOCK') {
            counters.blocked++;
            counters.stoppedAmount += Number(row.amount || 0);
          }
        } else if (row.review) {
          counters.held = Math.max(0, counters.held - 1);
          if (row.verdict === 'APPROVE') counters.approved++;
          else if (row.verdict === 'BLOCK') {
            counters.blocked++;
            counters.stoppedAmount += Number(row.amount || 0);
          }
        }
      } catch { /* ignore malformed trailing line */ }
    }
  }

  if (fs.existsSync(blockPath)) {
    const blockLines = fs.readFileSync(blockPath, 'utf8').split('\n').filter(Boolean);
    const last = blockLines.at(-1);
    if (last) {
      try {
        const parsed = JSON.parse(last);
        if (parsed.hash && sequence === 0) previousHash = parsed.hash;
      } catch { /* ignore */ }
    }
  }

  if (fs.existsSync(registryPath) && store?.registry) {
    const regLines = fs.readFileSync(registryPath, 'utf8').split('\n').filter(Boolean);
    for (const line of regLines) {
      try {
        const entry = JSON.parse(line);
        if (entry.id) {
          store.registry.set(entry.id, {
            t: entry.at ? Date.parse(entry.at) / 1000 : store.now,
            why: entry.reason || 'Persisted fraud registry record',
            source: entry.source || 'TrustMesh persisted registry',
          });
          const node = store.account(entry.id);
          if (node) node.bl = true;
        }
      } catch { /* ignore */ }
    }
  }

  return { sequence, previousHash, counters };
}

module.exports = {
  pseudonymizeId,
  stableStringify,
  computeSnapshotHash,
  buildFeatureSnapshot,
  replayAuditRecord,
  loadExistingState,
};
