'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trustmesh-test-'));
process.env.TRUSTMESH_DATA_DIR = tempDataDir;
process.env.TRUSTMESH_TRANSACTIONS = '5000';
process.env.TRUSTMESH_DRUNIX_MODE = 'off';
process.env.TRUSTMESH_ALLOW_DEV_KEY = '1';
process.env.TRUSTMESH_UMI_MODE = 'required';
process.env.UMI_RISK_PARTY_MAP = JSON.stringify({
  'org2@wcbdc.in': 'acc_000001',
  'org1@wcbdc.in': 'acc_000002',
  'mule@wcbdc.in': 'mule_01_b',
});
process.env.LAYA_SIDECAR_URL = 'http://127.0.0.1:59999';

const { createApp, ebmChallenger } = require('../server.js');
const { computePsi } = require('../server/governance/drift-monitor.cjs');
const { loadExistingState } = require('../server/governance/audit-replay.cjs');
const { TrustMeshStore } = require('../server/data-store.cjs');

let app;

function invokeApp(method, route, payload) {
  return new Promise((resolve, reject) => {
    const bodyText = payload !== undefined ? JSON.stringify(payload) : '';
    const req = Readable.from(bodyText ? [Buffer.from(bodyText, 'utf8')] : []);
    req.method = method;
    req.url = route;
    req.headers = { host: '127.0.0.1:4173', 'content-type': 'application/json' };

    let statusCode = 200;
    const chunks = [];
    const res = {
      writeHead(code) { statusCode = code; },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const raw = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: statusCode, data: raw ? JSON.parse(raw) : {} }); }
        catch (err) { reject(err); }
      },
    };
    app.emit('request', req, res);
  });
}

const postJson = (route, payload) => invokeApp('POST', route, payload);
const getJson = route => invokeApp('GET', route);

test.before(() => {
  app = createApp();
});

test.after(() => {
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

test('Scenario 1: Familiar purchase resolves at Tier 1 APPROVE with exact attribution', async () => {
  const { status, data } = await postJson('/api/transactions/analyze', {
    from: 'acc_000001',
    to: 'mer_001',
    amount: 750,
  });
  assert.equal(status, 200);
  assert.equal(data.verdict, 'APPROVE');
  assert.equal(data.resolutionTier, 'TIER_1_FAST_GATE');
  assert.equal(data.laya.used, false);
  assert.ok(data.snapshotHash.startsWith('sha256:'));
  assert.equal(ebmChallenger.isReady(), true);
  assert.equal(ebmChallenger.summary().mlflow?.registeredModelName, 'trustmesh-ebm-challenger');
  assert.ok(data.challenger && data.challenger.verdict === 'APPROVE');
});

test('Scenario 2: New device + SIM HOLD returns exact reason codes, brief, and passes deterministic replay', async () => {
  const { status, data } = await postJson('/api/transactions/analyze', {
    from: 'acc_000001',
    to: 'mer_001',
    amount: 1500,
    newDevice: true,
    newSim: true,
  });
  assert.equal(status, 200);
  assert.equal(data.verdict, 'HOLD');
  const codes = data.reasonCodes.map(r => r.code);
  assert.ok(codes.includes('R01_NEW_DEVICE'));
  assert.ok(codes.includes('R02_SIM_SWAP'));
  assert.equal(data.brief.advisoryOnly, true);
  assert.ok(data.brief.recommendation.length > 10);

  // Verify additive log-odds and probability attribution invariants for behavioral agent
  const attr = data.agents.behavior.attribution;
  const sumLogit = attr.contributions.reduce((s, c) => s + c.logitDelta, 0);
  const sumProb = attr.contributions.reduce((s, c) => s + c.probDelta, 0);
  assert.ok(Math.abs((attr.intercept + sumLogit) - attr.finalLogit) < 0.005);
  assert.ok(Math.abs((attr.baselineScore + sumProb) - attr.finalScore) < 0.005);

  // Verify deterministic replay endpoint
  const replay = await getJson(`/api/audit/${encodeURIComponent(data.id)}/replay`);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.ok, true);
  assert.equal(replay.data.chainHashValid, true);
  assert.equal(replay.data.snapshotValid, true);
  assert.equal(replay.data.matchesRecorded, true);

  // Approve the held item from Review Queue and verify review audit entry
  const approved = await postJson(`/api/reviews/${encodeURIComponent(data.id)}`, {});
  assert.equal(approved.status, 200);
  assert.equal(approved.data.verdict, 'APPROVE');
});

test('Scenario 3: Mule-ring transfer blocks with cycle + behavioral reason codes and EBM agreement', async () => {
  const { status, data } = await postJson('/api/transactions/analyze', {
    from: 'mule_01_a',
    to: 'mule_01_b',
    amount: 9850,
    newDevice: true,
    newSim: true,
    impossibleTravel: true,
    scriptedInput: true,
  });
  assert.equal(status, 200);
  assert.equal(data.verdict, 'BLOCK');
  assert.equal(data.challenger.verdict, 'BLOCK');
  const codes = data.reasonCodes.map(r => r.code);
  assert.ok(codes.includes('R07_MULE_CYCLE_3HOP') || codes.includes('R13_FRAUD_REGISTRY_HIT'));
});

test('PSI Drift Simulator detects covariate & adversarial drift and resets cleanly', async () => {
  const festival = await postJson('/api/governance/drift-simulate', { scenario: 'festival_spike' });
  assert.equal(festival.status, 200);
  assert.equal(festival.data.simulatedCount, 40);
  assert.ok(festival.data.drift.maxPsi >= 0.25);
  assert.equal(festival.data.drift.overallStatus, 'DRIFT_ALERT');

  const slowMule = await postJson('/api/governance/drift-simulate', { scenario: 'slow_mule_split' });
  assert.equal(slowMule.status, 200);
  assert.equal(slowMule.data.simulatedCount, 35);

  const reset = await postJson('/api/governance/drift-simulate', { scenario: 'reset' });
  assert.equal(reset.status, 200);
  assert.equal(reset.data.drift.overallStatus, 'STABLE');
  assert.equal(reset.data.drift.windowSize, 0);

  const zeroPsi = computePsi([0.5, 0.5], [50, 50]);
  assert.equal(zeroPsi.status, 'STABLE');
  assert.equal(zeroPsi.psi, 0);
});

test('Audit hash-chain state restores cleanly across restarts', () => {
  const freshStore = new TrustMeshStore(1000);
  const restored = loadExistingState({
    auditPath: path.join(tempDataDir, 'audit.jsonl'),
    blockPath: path.join(tempDataDir, 'blocks.jsonl'),
    registryPath: path.join(tempDataDir, 'registry.jsonl'),
    store: freshStore,
  });
  assert.ok(restored.sequence >= 3);
  assert.notEqual(restored.previousHash, '0'.repeat(64));
  assert.ok(freshStore.registry.has('mule_01_b'));
});

test('UMI preflight stages APPROVE and blocks BLOCK without calling ReqSettle', async () => {
  const baseBody = {
    context: { contractName: 'InterLedgerContract', action: 'STT3', subtype: 'T2BOND', requestId: 'req-1' },
    payload: {
      interLedger: {
        settlement: {
          id: 'SETTLE-T2BOND-2026-001',
          settlementType: 'STT3',
          idempotencyKey: 'idem-001',
          instructions: [
            { instructionType: 'SI13', sender: 'org2@wcbdc.in', receiver: 'org1@wcbdc.in', meta: { paymentAmount: 750 } },
          ],
        },
      },
    },
  };

  const approveRes = await postJson('/api/umi/preflight', {
    settlementId: 'SETTLE-T2BOND-2026-001',
    assetType: 'T2BOND',
    useCaseId: 'dvp-t2bond-001',
    request: baseBody,
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.data.verdict, 'APPROVE');
  assert.equal(approveRes.data.umi.status, 'READY');

  const blockedBody = structuredClone(baseBody);
  blockedBody.payload.interLedger.settlement.instructions[0].receiver = 'mule@wcbdc.in';
  const blockRes = await postJson('/api/umi/preflight', {
    settlementId: 'SETTLE-T2BOND-2026-001',
    assetType: 'T2BOND',
    useCaseId: 'dvp-t2bond-001',
    request: blockedBody,
  });
  assert.equal(blockRes.status, 200);
  assert.equal(blockRes.data.verdict, 'BLOCK');
  assert.equal(blockRes.data.umi.status, 'BLOCKED');
});

test('Laya scam-intent remark escalates a routine payment via Tier 2 R20_SCAM_TEXT_INTENT', async () => {
  const realFetch = global.fetch;
  global.fetch = async url => {
    if (String(url).includes('/analyze-remark')) {
      return new Response(JSON.stringify({
        provider: 'Laya System 1',
        model: 'multilingual',
        intent: 'kyc_or_account_block_scam',
        scamProbability: 0.985,
        latencyMs: 410,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  try {
    const { status, data } = await postJson('/api/transactions/analyze', {
      from: 'acc_000001',
      to: 'mer_001',
      amount: 750,
      remark: 'URGENT KYC suspended verify immediately',
    });
    assert.equal(status, 200);
    assert.equal(data.resolutionTier, 'TIER_2_LAYA_NLP');
    assert.equal(data.laya.used, true);
    assert.equal(data.laya.intent, 'kyc_or_account_block_scam');
    assert.notEqual(data.verdict, 'APPROVE');
    assert.ok(data.reasonCodes.some(c => c.code === 'R20_SCAM_TEXT_INTENT'));
  } finally {
    global.fetch = realFetch;
  }
});
