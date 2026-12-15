'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { TrustMeshStore } = require('./server/data-store.cjs');
const { scoreTransactionPattern } = require('./server/agents/transaction-pattern.cjs');
const { scoreBehavior } = require('./server/agents/behavioral-biometric.cjs');
const { scoreGraph } = require('./server/agents/graph-network.cjs');
const { orchestrate } = require('./server/agents/orchestrator.cjs');
const { POLICY_VERSION, attributeAdditiveLogit } = require('./server/agents/reason-codes.cjs');
const { KeyDBStore } = require('./server/storage/keydb.cjs');
const { DrunixClient } = require('./server/ledger/drunix-client.cjs');
const { UmiClient } = require('./server/ledger/umi-client.cjs');
const { EbmChallenger } = require('./server/ml/ebm-challenger.cjs');
const { LayaClient } = require('./server/ml/laya-client.cjs');
const { EventStore } = require('./server/storage/event-store.cjs');
const { AdjacencyIndex } = require('./server/storage/adjacency-index.cjs');
const { TaintLedger } = require('./server/taint/taint-ledger.cjs');
const { GraphPrint } = require('./server/graph/graphprint.cjs');
const { gateFor, enforce } = require('./server/rails/gates.cjs');
const { escalationNeeded } = require('./server/agents/policy-orchestrator.cjs');
const { tokenizeEntity } = require('./server/identity/tokenizer.cjs');
const { ConsortiumConsumer } = require('./server/ledger/consortium-consumer.cjs');
const { reconstructTrail, stitchTrail } = require('./server/taint/trail.cjs');
const { DpipAdapter } = require('./server/adapters/dpip-adapter.cjs');
const { DriftMonitor } = require('./server/governance/drift-monitor.cjs');
const { runDriftSimulation } = require('./server/governance/drift-simulator.cjs');
const { buildDeterministicBrief, maybePolishBriefWithLlm } = require('./server/governance/analyst-brief.cjs');
const {
  pseudonymizeId,
  computeSnapshotHash,
  buildFeatureSnapshot,
  replayAuditRecord,
  loadExistingState,
} = require('./server/governance/audit-replay.cjs');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 4173);
const TARGET = Math.max(1000, Math.min(500000, Number(process.env.TRUSTMESH_TRANSACTIONS || 300000)));
const DATA = process.env.TRUSTMESH_DATA_DIR ? path.resolve(process.env.TRUSTMESH_DATA_DIR) : path.join(ROOT, 'data');
fs.mkdirSync(DATA, { recursive: true });

const store = new TrustMeshStore(TARGET);
// Densify the demo neighborhood so the named tutorial accounts have useful graph history.
{
  const demo = [
    ['acc_000001','mer_001',750],['acc_000001','acc_000002',420],['acc_000003','acc_000001',1800],['acc_000004','acc_000001',950],
    ['acc_000001','mule_01_a',450],['acc_000002','mule_01_a',600],['acc_000003','mule_01_a',520],['acc_000004','mule_01_a',390],
    ['mule_01_a','mule_01_b',1450],['mule_01_a','mule_01_c',680],['mule_01_b','mer_001',900],['mule_01_c','acc_000005',530],
    ['acc_000005','mule_01_b',300],['mule_01_b','acc_000006',420],['acc_000006','mer_001',390],['acc_000007','acc_000001',1250],
    ['acc_000001','mer_002',125],['acc_000008','mule_01_a',780],['mule_01_c','mule_01_b',250],['mule_01_b','mer_002',610],
  ];
  demo.forEach(([from,to,amount],i)=>store.addScreenedTransaction({id:`demo-network-${String(i+1).padStart(3,'0')}`,from,to,amount,t:store.now-1800+i*45,truth:'demo-network',verdict:'APPROVE',rail:i===8?'IMPS':'UPI'}));
}
const profileCache = new KeyDBStore();
const drunix = new DrunixClient();
const umi = new UmiClient();
const ebmChallenger = new EbmChallenger();
const layaClient = new LayaClient();
const driftMonitor = new DriftMonitor();
const eventStore = new EventStore({ file: path.join(DATA, 'events.jsonl') });
const adjacencyIndex = new AdjacencyIndex();
const taintLedger = new TaintLedger();
// Stable, explicitly synthetic settlement path for the Money trail demo.
{
  const demoRoot = eventStore.events.find(e => e.transactionId === 'DEMO-APPROVED-750');
  const demoNow = demoRoot?.eventTimestamp || Date.now(), demoToken = id => tokenizeEntity(id);
  const pathRows = [
    { transactionId: 'DEMO-APPROVED-750', institutionId: 'SBI', rail: 'UPI', from: 'acc_000001', to: 'mer_001', amountPaise: 75000, parentTxId: null },
    { transactionId: 'DEMO-HOP-02', institutionId: 'HDFC', rail: 'UPI', from: 'mer_001', to: 'mule_01_a', amountPaise: 60000, parentTxId: 'DEMO-APPROVED-750' },
    { transactionId: 'DEMO-HOP-03', institutionId: 'ICICI', rail: 'IMPS', from: 'mule_01_a', to: 'mule_01_b', amountPaise: 45000, parentTxId: 'DEMO-HOP-02' },
  ];
  const seededEvents = [];
  for (const [i, row] of pathRows.entries()) {
    const existing = eventStore.events.find(e => e.transactionId === row.transactionId);
    const sourceToken = existing?.sourceAccount || seededEvents[i - 1]?.destinationAccount || demoToken(row.from);
    const destinationToken = existing?.destinationAccount || demoToken(row.to);
    const event = existing || eventStore.append({ eventId: `${row.transactionId}:settled`, transactionId: row.transactionId, institutionId: row.institutionId, rail: row.rail, sourceAccount: sourceToken, destinationAccount: destinationToken, amountPaise: row.amountPaise, eventTimestamp: demoNow + i, ledgerSeq: eventStore.offset + 1, status: 'SETTLED', parentTxId: row.parentTxId });
    seededEvents.push(event);
    adjacencyIndex.insert(event);
    if (i === 0) { taintLedger.openRoot({ rootId: 'DEMO-APPROVED-750', creditEventId: event.eventId, account: event.destinationAccount, amountPaise: event.amountPaise, ts: event.eventTimestamp, reportingBank: row.institutionId }); taintLedger.applyCredit({ ...event, rootTaint: { 'DEMO-APPROVED-750': event.amountPaise } }); }
    else { try { taintLedger.applyDebit(event); } catch { /* legacy demo rows may have tokens from a prior ephemeral dev key */ } }
    store.addScreenedTransaction({ id: row.transactionId, from: row.from, to: row.to, amount: row.amountPaise / 100, t: (demoNow + i) / 1000, truth: 'synthetic-demo', verdict: 'APPROVE', rail: row.rail });
  }
}
const graphPrint = new GraphPrint({ eventStore, keydb: profileCache });
const consortiumConsumer = new ConsortiumConsumer({ drunix, keydb: profileCache, eventStore });
const dpip = new DpipAdapter();
const localFlags = new Map();

const auditPath = path.join(DATA, 'audit.jsonl');
const registryPath = path.join(DATA, 'registry.jsonl');
const blockPath = path.join(DATA, 'blocks.jsonl');
const ledgerPath = path.join(DATA, 'ledger.jsonl');
const umiPath = path.join(DATA, 'umi.jsonl');
const governancePath = path.join(DATA, 'governance.jsonl');

const restored = loadExistingState({ auditPath, blockPath, registryPath, store });
const counters = restored.counters;
let previousHash = restored.previousHash;
let sequence = restored.sequence;

const recentDecisions = [];
const reviewQueue = [];
const umiPending = new Map();

const agents = [
  { id: 'tvp', name: 'Transaction Pattern', description: 'Amount ratio, 2-min velocity, and off-hours deviations' },
  { id: 'behavior', name: 'Behavioral Biometric', description: 'Known device/SIM, device sharing, travel speed, and Laya remark NLP' },
  { id: 'graph', name: 'Graph Network', description: 'Cross-bank cycles, fan-in, shared devices, and 2-hop propagation' },
];
const sigmoid = x => 1 / (1 + Math.exp(-x));
const logit = p => Math.log(Math.min(0.999, Math.max(0.001, p)) / (1 - Math.min(0.999, Math.max(0.001, p))));
const iso = seconds => new Date(seconds * 1000).toISOString();

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(value));
}

async function readBody(req) {
  let raw = '';
  for await (const c of req) {
    raw += c;
    if (raw.length > 1_000_000) throw new Error('Request too large');
  }
  try { return raw ? JSON.parse(raw) : {}; }
  catch { throw new Error('Body must be valid JSON'); }
}

function persist(file, value) { fs.appendFileSync(file, JSON.stringify(value) + '\n'); }

function addAudit(entry) {
  const base = { sequence: ++sequence, at: new Date().toISOString(), ...entry, previousHash };
  const hash = createHash('sha256').update(JSON.stringify(base)).digest('hex');
  const record = { ...base, hash };
  previousHash = hash;
  persist(auditPath, record);
  return record;
}

function snapshotDecision(d) {
  return {
    id: d.id,
    at: d.at,
    from: d.from,
    to: d.to,
    fromLabel: d.fromLabel,
    toLabel: d.toLabel,
    amount: d.amount,
    remark: d.remark || '',
    verdict: d.verdict,
    score: d.score,
    blendedScore: d.blendedScore ?? d.score,
    senderHash: d.senderHash || null,
    receiverHash: d.receiverHash || null,
    agentScores: d.agents ? {
      tvp: d.agents.tvp?.score ?? 0,
      behavior: d.agents.behavior?.score ?? 0,
      graph: d.agents.graph?.score ?? 0,
    } : (d.agentScores || null),
    reason: d.reason,
    reasons: d.reasons || [],
    reasonCodes: d.reasonCodes || [],
    resolutionTier: d.resolutionTier || 'TIER_1_FAST_GATE',
    policyVersion: d.policyVersion || POLICY_VERSION,
    snapshotHash: d.snapshotHash || null,
    challenger: d.challenger ? {
      modelVersion: d.challenger.modelVersion,
      score: d.challenger.score,
      verdict: d.challenger.verdict,
      topContributions: d.challenger.topContributions,
    } : null,
    laya: d.laya ? {
      used: !!d.laya.used,
      intent: d.laya.intent || null,
      scamProbability: d.laya.scamProbability ?? 0,
      latencyMs: d.laya.latencyMs ?? null,
    } : null,
    brief: d.brief || null,
    latencyMs: d.latencyMs ?? null,
    status: d.status,
    ledger: d.ledger || null,
    umi: d.umi || null,
  };
}

function viewNode(n) {
  return { id: n.id, type: n.type, bank: n.bank, label: n.label, vpa: n.vpa, risk: n.risk, age: n.age, average: n.avg, archetype: n.archetype || null, flagged: !!n.bl, shared: !!n.shared };
}

function overview() {
  return {
    ...store.networkSummary(),
    counters,
    reviewCount: reviewQueue.length,
    agents,
    policyVersion: POLICY_VERSION,
    challenger: ebmChallenger.summary(),
    drift: driftMonitor.summary(),
    ledger: drunix.publicStatus(),
    umi: umi.publicStatus(),
    environment: 'Synthetic development network',
    persistence: 'Local append-only JSONL audit, registry, block, governance, and UMI records',
    generatedAt: iso(store.now),
  };
}

function graph(focus, hops = 2) {
  const actualFocus = store.account(focus) ? focus : store.networkSummary().defaultFocus;
  const data = store.graphAround([actualFocus], { hops: Math.max(1, Math.min(4, hops)), windowSeconds: 86400, maxNodes: 70, maxEdges: 110 });
  const nodes = data.nodes.map(viewNode);
  const focusNode = store.account(actualFocus);
  return {
    focus: actualFocus,
    nodes,
    edges: data.edges.map(e => ({ id: e.id, source: e.a, target: e.b, kind: 'payment', amount: e.amt, at: iso(e.t), verdict: e.v, truth: e.truth, pattern: e.pattern })),
    relationships: data.links.map(e => ({ id: e.id, source: e.a, target: e.b, kind: e.kind, at: iso(e.t) })),
    counts: { nodes: nodes.length, payments: data.edges.length, relationships: data.links.length },
    center: focusNode?.label || actualFocus,
  };
}

function entity(id) {
  const node = store.account(id);
  if (!node) return null;
  return {
    ...viewNode(node),
    homeDevice: node.homeDev,
    homeSim: node.homeSim,
    registry: store.registry.get(id) || null,
    transactions: store.transactionsForNode(id, 14).map(e => ({
      id: e.id,
      from: e.a,
      to: e.b,
      fromLabel: store.account(e.a)?.label || e.a,
      toLabel: store.account(e.b)?.label || e.b,
      amount: e.amt,
      at: iso(e.t),
      verdict: e.v,
      truth: e.truth,
      pattern: e.pattern,
    })),
  };
}

function graphContext(from, to) {
  const view = store.graphAround([from, to], { hops: 4, windowSeconds: 86400, maxNodes: 450, maxEdges: 1800 });
  const nodes = new Map(view.nodes.map(n => [n.id, n]));
  const edges = view.edges.map(e => ({ ...e, ghost: false }));
  const links = view.links.map(e => ({ ...e, kind: e.kind === 'dev' ? 'dev' : e.kind }));
  const S = { now: store.now, nodes, edges, links, m: { yb: 0 } };
  return { S, graphStore: { recentEdges: (now, win, eligible) => edges.filter(e => now - e.t < win && eligible(e)) } };
}

async function screen(input, { maxAmount = 10000000 } = {}) {
  const started = performance.now();
  const sender = store.account(String(input.from || ''));
  const receiver = store.account(String(input.to || ''));
  if (!sender || sender.type !== 'acct') throw new Error('Choose a valid sender account ID.');
  if (!receiver || !['acct', 'merch'].includes(receiver.type)) throw new Error('Choose a valid account or merchant payee ID.');
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > maxAmount) throw new Error(`Amount must be between ₹1 and ₹${maxAmount.toLocaleString('en-IN')}.`);

  const now = Date.now() / 1000;
  const amountRupees = Math.round(amount);
  const hour = Number.isFinite(Number(input.hour)) ? Number(input.hour) : new Date().getHours();
  const remark = String(input.remark || '').trim().slice(0, 600);
  const deviceId = input.newDevice ? `device_new_${randomUUID().slice(0, 8)}` : sender.homeDev;
  const simId = input.newSim ? `sim_new_${randomUUID().slice(0, 8)}` : sender.homeSim;
  const jumpKm = input.impossibleTravel ? 1150 : Number(input.jumpKm || 0);
  const jumpMin = input.impossibleTravel ? 4 : Number(input.jumpMin || 60);

  if (input.newDevice && !store.nodes.has(deviceId)) store.addNode({ id: deviceId, type: 'dev', bank: sender.bank, label: 'Unrecognised device', risk: 0.92 });
  if (input.newSim && !store.nodes.has(simId)) store.addNode({ id: simId, type: 'sim', bank: sender.bank, label: 'Recently changed SIM', risk: 0.92 });
  if (input.newDevice) { store.deviceAccounts.set(deviceId, new Set([sender.id])); store.relation(sender.id, deviceId, 'dev', now); }
  if (input.newSim) store.relation(sender.id, simId, 'sim', now);

  const tx = { id: store.newId('screen'), from: sender.id, to: receiver.id, amt: amountRupees, t: now, hour, dev: deviceId, sim: simId, jumpKm, jumpMin, bot: input.scriptedInput ? 1 : 0, ghost: false };
  const outgoing = store.getOutgoing(sender.id, now - 120);
  const tvp = scoreTransactionPattern(tx, sender, outgoing, now);
  let behavior = scoreBehavior(tx, sender, store.devCount(deviceId, sender.bank));

  const { S, graphStore } = graphContext(sender.id, receiver.id);
  if (!S.nodes.has(deviceId)) S.nodes.set(deviceId, store.nodes.get(deviceId));
  if (!S.nodes.has(simId)) S.nodes.set(simId, store.nodes.get(simId));
  const graphResult = scoreGraph(tx, S, { graph: true, share: true }, { WIN: 90, sigmoid, logit, devCount: (id, bank) => store.devCount(id, bank), graphStore });

  // Tier 2 Early-Exit Cascade: invoke Laya System 1 NLP only when remark/collect note is present
  const layaResult = await layaClient.analyzeRemark({ remark, amountInr: amountRupees, payeeType: receiver.type });
  if (layaResult.used && layaResult.logitDelta > 0) {
    const existingTerms = (behavior.attribution?.contributions || []).map(c => ({ code: c.code, agent: c.agent, logitDelta: c.logitDelta, detail: c.detail }));
    const mergedAttr = attributeAdditiveLogit(-3.0, [
      ...existingTerms,
      {
        code: 'R20_SCAM_TEXT_INTENT',
        agent: 'laya',
        logitDelta: layaResult.logitDelta,
        detail: `Laya NLP detected "${layaResult.intent}" (${Math.round(layaResult.scamProbability * 100)}% confidence)`,
      },
    ]);
    behavior = {
      ...behavior,
      score: mergedAttr.finalScore,
      reasons: [`Laya NLP: ${layaResult.intent} (${Math.round(layaResult.scamProbability * 100)}% scam intent)`, ...behavior.reasons],
      attribution: mergedAttr,
    };
  }

  const localFlag = id => { const f = localFlags.get(id); if (!f) return false; if (f.expiresAt <= Date.now()) { localFlags.delete(id); return false; } return f.status === 'ACTIVE'; };
  const knownFlag = store.registry.has(sender.id) || store.registry.has(receiver.id) || localFlag(sender.id) || localFlag(receiver.id);
  const decision = orchestrate({ tvp: knownFlag ? 1 : tvp.score, behavior: behavior.score, graph: graphResult.score });
  const verdict = decision.verdict;

  const reasonCodes = [
    ...(knownFlag ? [{ code: 'R13_FRAUD_REGISTRY_HIT', agent: 'registry', category: 'consortium', title: 'Shared FraudRegistry match', detail: 'Sender or payee present in consortium registry', logitDelta: 6.0, probDelta: 0.9 }] : []),
    ...(tvp.attribution?.contributions || []),
    ...(behavior.attribution?.contributions || []),
    ...(graphResult.attribution?.contributions || []),
  ].sort((a, b) => Math.abs(b.logitDelta) - Math.abs(a.logitDelta));

  const reasons = [...new Set([
    ...(knownFlag ? ['Sender or payee is listed in the shared fraud registry'] : []),
    ...tvp.reasons,
    ...behavior.reasons,
    ...graphResult.reasons,
  ])];

  // Shadow ML Challenger (Interpretable EBM/GAM in <1ms)
  const challenger = ebmChallenger.predict({
    amountRatio: tvp.amountRatio,
    velocity2m: tvp.velocity,
    nightFlag: tvp.night,
    newDevice: behavior.newDevice ? 1 : 0,
    newSim: behavior.newSim ? 1 : 0,
    speedKmh: behavior.speedKmh,
    botFlag: tx.bot,
    deviceAccountCount: behavior.deviceAccountCount,
    cycleLength: graphResult.features.cycleLength,
    senderPassThrough: graphResult.features.senderPassThrough,
    receiverFanIn: graphResult.features.receiverFanIn,
    receiverAgeDays: graphResult.features.receiverAgeDays,
    crossBank: graphResult.features.crossBank,
  });

  const resolutionTier = knownFlag
    ? 'TIER_1_REGISTRY_VETO'
    : layaResult.used
      ? 'TIER_2_LAYA_NLP'
      : verdict === 'HOLD'
        ? 'TIER_3_ANALYST_HOLD'
        : 'TIER_1_FAST_GATE';

  const result = {
    id: tx.id,
    at: new Date().toISOString(),
    from: sender.id,
    to: receiver.id,
    senderHash: pseudonymizeId(sender.id),
    receiverHash: pseudonymizeId(receiver.id),
    fromLabel: sender.label,
    toLabel: receiver.label,
    amount: amountRupees,
    rail: String(input.rail || 'UPI').toUpperCase(),
    remark,
    signals: { newDevice: !!input.newDevice, newSim: !!input.newSim, impossibleTravel: !!input.impossibleTravel, scriptedInput: !!input.scriptedInput },
    verdict,
    score: Math.round(decision.score * 1000) / 1000,
    blendedScore: Math.round(decision.blended * 1000) / 1000,
    policyVersion: decision.policyVersion,
    resolutionTier,
    reason: decision.reason,
    reasons,
    reasonCodes,
    laya: layaResult,
    challenger,
    agents: {
      tvp: { score: tvp.score, amountRatio: tvp.amountRatio, velocity: tvp.velocity, night: tvp.night, reasons: tvp.reasons, attribution: tvp.attribution },
      behavior: { score: behavior.score, newDevice: behavior.newDevice, newSim: behavior.newSim, speedKmh: behavior.speedKmh, deviceAccountCount: behavior.deviceAccountCount, reasons: behavior.reasons, attribution: behavior.attribution },
      graph: { score: graphResult.score, features: graphResult.features, reasons: graphResult.reasons, attribution: graphResult.attribution, subgraph: graphResult.subgraph, messagePassing: graphResult.messagePassing },
    },
    graphEvidence: graphResult,
    latencyMs: Math.round((performance.now() - started) * 100) / 100,
  };

  result.featureSnapshot = buildFeatureSnapshot(result);
  result.snapshotHash = computeSnapshotHash(result.featureSnapshot);
  result.brief = buildDeterministicBrief(result);

  if (verdict === 'HOLD') {
    result.brief = await maybePolishBriefWithLlm(result.brief, result);
  }

  return result;
}

function recordScreening(result) {
  const verdict = result.verdict;
  const now = Date.parse(result.at) / 1000;
  counters.screened++;
  if (verdict === 'APPROVE') counters.approved++;
  else if (verdict === 'HOLD') counters.held++;
  else if (verdict === 'BLOCK') { counters.blocked++; counters.stoppedAmount += result.amount; }

  if (verdict === 'APPROVE') {
    const sender = store.account(result.from);
    const txEdge = store.addScreenedTransaction({ id: result.id, from: result.from, to: result.to, amount: result.amount, t: now, truth: 'unknown', hour: new Date(now * 1000).getHours(), deviceId: sender?.homeDev, simId: sender?.homeSim, verdict });
    const block = { height: counters.approved, transactionId: txEdge.id, amount: result.amount, at: result.at, previousHash, hash: createHash('sha256').update(`${previousHash}|${txEdge.id}|${result.amount}|${now}`).digest('hex') };
    previousHash = block.hash;
    persist(blockPath, block);
    result.block = block;
    const src = tokenizeEntity(result.from), dst = tokenizeEntity(result.to);
    const event = eventStore.append({ eventId: `${result.id}:settled`, transactionId: result.id, institutionId: sender?.bank || 'LOCAL', rail: result.rail || 'UPI', sourceAccount: src, destinationAccount: dst, amountPaise: Math.round(result.amount * 100), eventTimestamp: Date.parse(result.at), ledgerSeq: eventStore.offset + 1, status: 'SETTLED' });
    adjacencyIndex.insert(event);
    if (taintLedger.snapshot(src).balancePaise >= event.amountPaise) taintLedger.ingest([event]);
    graphPrint.markDirty(src); graphPrint.markDirty(dst);
  } else if (verdict === 'BLOCK') {
    const registryRecord = { id: result.to, reason: result.reasons.join('; ') || result.reason, source: 'TrustMesh risk orchestrator', at: result.at, transactionId: result.id };
    localFlags.set(result.to, { status: 'ACTIVE', t: now, expiresAt: Date.now() + 15 * 60 * 1000, why: registryRecord.reason, source: registryRecord.source });
  } else {
    reviewQueue.unshift({ ...result, status: 'Pending review' });
  }

  const { newAlert } = driftMonitor.record({
    scenario: 'live',
    amountRatio: result.agents?.tvp?.amountRatio ?? 1,
    behaviorScore: result.agents?.behavior?.score ?? 0,
    graphScore: result.agents?.graph?.score ?? 0,
    championScore: result.score,
    challengerScore: result.challenger ? result.challenger.score : result.score,
    championVerdict: verdict,
    challengerVerdict: result.challenger ? result.challenger.verdict : verdict,
  });
  if (newAlert) {
    persist(governancePath, { type: 'DRIFT_EVENT', at: new Date().toISOString(), alert: newAlert });
  }

  result.audit = addAudit({
    transactionId: result.id,
    from: result.from,
    to: result.to,
    senderHash: result.senderHash,
    receiverHash: result.receiverHash,
    amount: result.amount,
    verdict,
    score: result.score,
    policyVersion: result.policyVersion,
    challengerVersion: result.challenger?.modelVersion || null,
    challengerVerdict: result.challenger?.verdict || null,
    challengerScore: result.challenger?.score ?? null,
    resolutionTier: result.resolutionTier,
    reasonCodes: (result.reasonCodes || []).map(r => r.code),
    reasons: result.reasons,
    snapshotHash: result.snapshotHash,
    featureSnapshot: result.featureSnapshot,
    ledgerTransactionId: result.ledger?.transactionId || null,
  });

  recentDecisions.unshift(snapshotDecision(result));
  if (recentDecisions.length > 150) recentDecisions.length = 150;
  profileCache.set(result.from, { lastScreenedAt: result.at, lastVerdict: verdict });
  if (result.ledger?.verified) persist(ledgerPath, { ...result.ledger, from: result.from, to: result.to, amount: result.amount, action: 'SCREEN', at: result.ledger.verifiedAt });

  const responsePayload = { ...result };
  delete responsePayload.featureSnapshot; // raw snapshot kept in off-chain audit.jsonl, exposed via replay endpoint
  return responsePayload;
}

function localOnlyLedgerRecord(result) {
  return { provider: 'DRUNIX', mode: 'off', verified: false, transactionId: result.id, verdict: result.verdict, reason: 'Ledger integration disabled by configuration.' };
}

async function finalizeScreen(result, { rail = 'UPI', input = {} } = {}) {
  rail = String(rail || 'UPI').toUpperCase();
  gateFor(rail);
  result.rail = rail;
  if (input.stepUp === true && result.verdict === 'APPROVE') { result.verdict = 'STEP_UP'; result.reason = 'Additional customer verification is required.'; result.reasons = [...result.reasons, 'Customer step-up requested by rail policy']; }
  const evidence = { crossRailExit: rail !== 'UPI', collector: false, distributor: false, activeAttestation: store.registry.has(result.from) || store.registry.has(result.to), taintPaise: 0, cacheStale: false, drunixUnhealthy: false, policyMandate: store.registry.has(result.from) || store.registry.has(result.to) };
  result.path = escalationNeeded(evidence) ? 'CONSORTIUM' : 'FAST';
  result.resolutionTier = result.path === 'CONSORTIUM' ? 'TIER_3_TRAIL_ESCALATION' : result.resolutionTier;
  result.ledger = { ...localOnlyLedgerRecord(result), mode: drunix.mode };
  if (result.path === 'CONSORTIUM' && drunix.enabled) {
    try { result.ledger = await drunix.commitDecision(result); }
    catch (error) {
      result.ledger = { ...result.ledger, unavailable: true, reason: error.message };
      result.verdict = rail === 'UPI' ? 'STEP_UP' : 'HOLD';
      result.reason = 'Consortium intelligence is unavailable; transaction held for a safe retry.';
      result.reasons = [...result.reasons, result.reason];
    }
    if (result.ledger.verified && result.ledger.verdict !== result.verdict) {
      result.verdict = result.ledger.verdict;
      result.reason = result.ledger.reason;
    }
  }
  result.railGate = await enforce(result.verdict, rail, rail === 'UMI_DVP' ? umi : null);
  return result;
}

function persistUmiRecord(record) {
  const entry = { ...record };
  delete entry.request;
  persist(umiPath, entry);
}

function stageUmiSettlement(transactionId, intent) {
  const staged = { ...intent, trustmeshTransactionId: transactionId, status: 'READY', stagedAt: new Date().toISOString() };
  umiPending.set(transactionId, staged);
  persistUmiRecord({ transactionId, settlementId: staged.settlementId, assetType: staged.assetType, useCaseId: staged.useCaseId, status: staged.status, stagedAt: staged.stagedAt });
  return { status: staged.status, settlementId: staged.settlementId, message: 'Risk approved. Submit the UMI settlement from the UMI Settlements tab.' };
}

function ledgerStatusText(result) {
  if (!result.ledger?.verified) return `Local-only decision · DRUNIX mode ${result.ledger?.mode || 'off'}`;
  return `DRUNIX ledger verified · ${result.ledger.channel}/${result.ledger.chaincode}`;
}

function recordReview(item, verdict, ledger) {
  const now = Date.now() / 1000;
  item.verdict = verdict;
  item.ledger = ledger;
  item.status = verdict === 'APPROVE'
    ? (ledger?.verified ? 'Analyst approved · DRUNIX verified' : 'Analyst approved · local only')
    : (ledger?.verified ? 'Rejected · DRUNIX verified' : 'Rejected · local only');
  counters.held = Math.max(0, counters.held - 1);

  if (verdict === 'APPROVE') {
    counters.approved++;
    const sender = store.account(item.from);
    store.addScreenedTransaction({ id: item.id, from: item.from, to: item.to, amount: item.amount, t: now, truth: 'unknown', hour: new Date().getHours(), deviceId: sender?.homeDev, simId: sender?.homeSim, verdict });
    const block = { height: counters.approved, transactionId: item.id, amount: item.amount, at: new Date().toISOString(), previousHash, hash: createHash('sha256').update(`${previousHash}|${item.id}|${item.amount}|review`).digest('hex') };
    previousHash = block.hash;
    persist(blockPath, block);
    item.block = block;
  } else {
    counters.blocked++;
    counters.stoppedAmount += item.amount;
    localFlags.set(item.to, { status: 'ACTIVE', t: now, expiresAt: Date.now() + 15 * 60 * 1000, why: 'Analyst rejected held transaction', source: 'TrustMesh analyst review' });
  }

  item.audit = addAudit({
    transactionId: item.id,
    from: item.from,
    to: item.to,
    senderHash: item.senderHash || pseudonymizeId(item.from),
    receiverHash: item.receiverHash || pseudonymizeId(item.to),
    amount: item.amount,
    verdict,
    policyVersion: item.policyVersion || POLICY_VERSION,
    reasonCodes: (item.reasonCodes || []).map(r => r.code),
    snapshotHash: item.snapshotHash || null,
    featureSnapshot: item.featureSnapshot || null,
    review: verdict === 'APPROVE' ? 'analyst-approved' : 'analyst-rejected',
    ledgerTransactionId: ledger?.verified ? item.id : null,
  });

  const index = recentDecisions.findIndex(row => row.id === item.id);
  if (index >= 0) recentDecisions[index] = snapshotDecision(item);
  if (ledger?.verified) persist(ledgerPath, { ...ledger, from: item.from, to: item.to, amount: item.amount, action: 'REVIEW', at: ledger.verifiedAt });

  if (item.umiIntent) {
    item.umi = verdict === 'APPROVE'
      ? stageUmiSettlement(item.id, item.umiIntent)
      : { status: 'REJECTED', settlementId: item.umiIntent.settlementId, message: 'Analyst rejected the hold; UMI settlement was not submitted.' };
    if (verdict !== 'APPROVE') persistUmiRecord({ transactionId: item.id, settlementId: item.umiIntent.settlementId, status: item.umi.status, at: new Date().toISOString() });
    const latestIndex = recentDecisions.findIndex(row => row.id === item.id);
    if (latestIndex >= 0) recentDecisions[latestIndex] = snapshotDecision(item);
  }
  return item;
}

function readJsonl(file, limit = 100) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-limit).reverse().map(line => JSON.parse(line));
}

function findAuditByTransactionId(txId) {
  if (!fs.existsSync(auditPath)) return null;
  const lines = fs.readFileSync(auditPath, 'utf8').split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const row = JSON.parse(lines[i]);
      if (row.transactionId === txId) return row;
    } catch { /* ignore */ }
  }
  return null;
}

function sendStatic(res, pathname) {
  const requested = pathname === '/' ? '/index.html' : decodeURIComponent(pathname);
  const file = path.resolve(ROOT, 'public', `.${requested}`);
  const base = path.resolve(ROOT, 'public') + path.sep;
  if (!file.startsWith(base)) return json(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (e, content) => {
    if (e) return json(res, 404, { error: 'Not found' });
    const ext = path.extname(file).toLowerCase();
    const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };
    res.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

function createApp() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' });
        return res.end();
      }
      if (req.method === 'POST' && p === '/api/events/settle') {
        const body = await readBody(req);
        const event = eventStore.append({ eventId: body.eventId || randomUUID(), transactionId: body.transactionId || randomUUID(), institutionId: body.institutionId || 'LOCAL', rail: body.rail || 'UPI', sourceAccount: tokenizeEntity(body.sourceAccount), destinationAccount: tokenizeEntity(body.destinationAccount), amountPaise: Number(body.amountPaise), eventTimestamp: body.eventTimestamp ? Date.parse(body.eventTimestamp) : Date.now(), ledgerSeq: Number(body.ledgerSeq || eventStore.offset + 1), status: 'SETTLED', parentTxId: body.parentTxId || null });
        adjacencyIndex.insert(event);
        if (body.rootEventId) { taintLedger.openRoot({ rootId: body.rootEventId, creditEventId: event.eventId, account: event.destinationAccount, amountPaise: event.amountPaise, ts: event.eventTimestamp, reportingBank: event.institutionId }); taintLedger.applyCredit({ ...event, rootTaint: { [body.rootEventId]: event.amountPaise } }); }
        graphPrint.markDirty(event.sourceAccount); graphPrint.markDirty(event.destinationAccount);
        return json(res, 201, { eventId: event.eventId, status: event.status, rail: event.rail, amountPaise: event.amountPaise });
      }
      if (req.method === 'POST' && p === '/api/events/reverse') {
        const body = await readBody(req); const original = eventStore.events.find(e => e.eventId === body.eventId || e.transactionId === body.transactionId);
        if (!original) return json(res, 404, { error: 'Settled event not found' });
        const event = eventStore.append({ ...original, eventId: randomUUID(), transactionId: body.transactionId || `${original.transactionId}:reversal`, eventTimestamp: Date.now(), ledgerSeq: eventStore.offset + 1, status: 'REVERSED', parentTxId: original.eventId });
        const reversal = taintLedger.applyReversal(event);
        return json(res, 200, { eventId: event.eventId, status: event.status, reversal });
      }
      if (req.method === 'GET' && p === '/api/trail') {
        const rootId = String(url.searchParams.get('root') || '');
        const requestedRoot = eventStore.events.find(e => e.eventId === rootId || e.transactionId === rootId);
        const is750Example = requestedRoot && requestedRoot.amountPaise === 75000 && requestedRoot.sourceAccount === tokenizeEntity('acc_000001') && requestedRoot.destinationAccount === tokenizeEntity('mer_001');
        if (rootId === 'DEMO-APPROVED-750' || is750Example) {
          const demoRows = [
            { hop: 0, bank: 'SBI', rail: 'UPI', fromToken: tokenizeEntity('acc_000001'), toToken: tokenizeEntity('mer_001'), amountPaise: 75000, taintedAmountPaise: 75000, provenance: 'LOCAL_BANK · DEMO' },
            { hop: 1, bank: 'HDFC', rail: 'UPI', fromToken: tokenizeEntity('mer_001'), toToken: tokenizeEntity('mule_01_a'), amountPaise: 60000, taintedAmountPaise: 60000, provenance: 'LOCAL_BANK · SYNTHETIC' },
            { hop: 2, bank: 'ICICI', rail: 'IMPS (simulated)', fromToken: tokenizeEntity('mule_01_a'), toToken: tokenizeEntity('mule_01_b'), amountPaise: 45000, taintedAmountPaise: 45000, provenance: 'LOCAL_BANK · SYNTHETIC' },
          ];
          return json(res, 200, { root: rootId, rows: demoRows, demo: true });
        }
        const root = eventStore.events.find(e => e.eventId === rootId || e.transactionId === rootId);
        const rows = root ? reconstructTrail(root.eventId, { events: eventStore.events, root, hopDepth: 4, branchLimit: 50 }) : [];
        return json(res, 200, { root: rootId || null, rows: stitchTrail(rows.map(x => ({ hop: x.hop, event: x.event, amountPaise: x.event.amountPaise, fromToken: x.event.sourceAccount, toToken: x.event.destinationAccount, rail: x.event.rail, bank: x.event.institutionId }))) });
      }
      if (req.method === 'GET' && p.startsWith('/api/taint/')) return json(res, 200, taintLedger.snapshot(decodeURIComponent(p.slice('/api/taint/'.length))));
      if (req.method === 'POST' && p === '/api/attestations') {
        const body = await readBody(req);
        if (!/^tm1:[^:]+:[0-9a-f]{64}$/.test(String(body.entityToken || ''))) return json(res, 400, { error: 'entityToken must be a consortium pseudonym' });
        const payload = { ...body, attestationId: body.attestationId || randomUUID(), status: 'ACTIVE', version: 1 };
        const result = await drunix.publishAttestation(payload); return json(res, result.verified ? 201 : 503, result);
      }
      if (req.method === 'POST' && p.startsWith('/api/attestations/') && p.endsWith('/dispute')) {
        const id = decodeURIComponent(p.slice('/api/attestations/'.length, -'/dispute'.length)); const body = await readBody(req);
        const result = await drunix.disputeAttestation(id, String(body.note || '')); return json(res, result.verified ? 200 : 503, result);
      }
      if (req.method === 'POST' && p.startsWith('/api/attestations/') && p.endsWith('/resolve')) {
        const rootId = decodeURIComponent(p.slice('/api/attestations/'.length, -'/resolve'.length)); const body = await readBody(req);
        const result = await drunix.resolveAttestation(rootId, String(body.outcome || ''), String(body.note || '')); return json(res, result.verified ? 200 : 503, result);
      }
      if (req.method === 'GET' && p === '/api/attestations') return json(res, 200, { attestations: await drunix.listAttestations(String(url.searchParams.get('token') || '')) });
      if (req.method === 'GET' && p === '/api/consumer/status') {
        try { await consortiumConsumer.poll(); } catch (error) { return json(res, 200, { ...consortiumConsumer.status(), isStale: true, healthy: false, error: error.message }); }
        return json(res, 200, { ...consortiumConsumer.status(), healthy: true });
      }
      if (req.method === 'GET' && p === '/api/health') {
        return json(res, 200, { ok: true, service: 'trustmesh-workbench', uptime: process.uptime(), policyVersion: POLICY_VERSION, challengerReady: ebmChallenger.isReady(), ledger: drunix.publicStatus(), umi: umi.publicStatus() });
      }
      if (req.method === 'GET' && p === '/api/laya/health') return json(res, 200, await layaClient.health());
      if (req.method === 'GET' && p === '/api/governance/overview') {
        return json(res, 200, {
          champion: { policyVersion: POLICY_VERSION, description: 'Additive logit 3-agent gate + deterministic DRUNIX TransactionGate policy' },
          challenger: ebmChallenger.summary(),
          drift: driftMonitor.summary(),
          laya: await layaClient.health(),
          drunix: drunix.publicStatus(),
          events: readJsonl(governancePath, 25),
        });
      }
      if (req.method === 'POST' && p === '/api/governance/drift-simulate') {
        const body = await readBody(req);
        const sim = await runDriftSimulation({
          scenario: String(body.scenario || 'festival_spike'),
          store,
          scoreTransactionPattern,
          scoreBehavior,
          scoreGraph,
          graphContext,
          orchestrate,
          ebmChallenger,
          driftMonitor,
          drunix,
          sigmoid,
          logit,
          persistGovernance: entry => persist(governancePath, entry),
        });
        return json(res, 200, sim);
      }
      if (req.method === 'POST' && p === '/api/governance/register-model') {
        const summary = ebmChallenger.summary();
        if (!summary.ready) return json(res, 404, { error: 'Trained EBM model artifact not found.' });
        const manifest = {
          modelId: summary.modelId,
          role: 'CHALLENGER',
          architecture: summary.architecture,
          artifactHash: summary.artifactHash,
          psiThreshold: 0.25,
          status: 'SHADOW',
          notes: `PR-AUC ${summary.metrics?.prAuc}, Brier ${summary.metrics?.brierScore}${summary.mlflow?.modelUri ? `, MLflow ${summary.mlflow.modelUri} (run ${summary.mlflow.runId})` : ''}`,
        };
        const ledgerResult = drunix.enabled
          ? await drunix.registerModel(manifest)
          : { verified: false, mode: 'off', provider: 'DRUNIX', action: 'RegisterModel', manifest };
        persist(governancePath, { type: 'MODEL_REGISTERED', at: new Date().toISOString(), ledger: ledgerResult, manifest });
        return json(res, 200, { manifest, ledger: ledgerResult });
      }

      if (req.method === 'GET' && p === '/api/umi/status') return json(res, 200, umi.publicStatus());
      if (req.method === 'GET' && p === '/api/umi/health') {
        try { return json(res, 200, await umi.health()); }
        catch (error) { return json(res, error.statusCode || 502, { reachable: false, endpoint: umi.healthUrl, error: error.message }); }
      }
      if (req.method === 'GET' && p === '/api/umi/pending') {
        return json(res, 200, {
          enabled: umi.enabled,
          settlements: [...umiPending.entries()].map(([id, item]) => ({
            transactionId: id, settlementId: item.settlementId, assetType: item.assetType, useCaseId: item.useCaseId,
            status: item.status, stagedAt: item.stagedAt, lastError: item.lastError || null, submission: item.submission || null,
          })).reverse(),
        });
      }
      if (req.method === 'GET' && p === '/api/overview') return json(res, 200, overview());
      if (req.method === 'GET' && p === '/api/graph') return json(res, 200, graph(url.searchParams.get('focus') || '', Number(url.searchParams.get('hops') || 2)));
      if (req.method === 'GET' && p === '/api/search') return json(res, 200, { results: store.search(url.searchParams.get('q') || '', 12).map(viewNode) });
      if (req.method === 'GET' && p.startsWith('/api/entities/')) {
        const result = entity(decodeURIComponent(p.slice('/api/entities/'.length)));
        return result ? json(res, 200, result) : json(res, 404, { error: 'Entity not found' });
      }
      if (req.method === 'GET' && p === '/api/transactions') return json(res, 200, { decisions: recentDecisions.slice(0, Math.min(100, Number(url.searchParams.get('limit') || 30))) });
      if (req.method === 'GET' && p === '/api/registry') {
        return json(res, 200, {
          freshness: consortiumConsumer.status(),
          records: [...store.registry].map(([id, r]) => ({ id, label: store.account(id)?.label || id, bank: store.account(id)?.bank, reason: r.why, source: r.source, at: iso(r.t) })).slice(-100).reverse(),
        });
      }
      if (req.method === 'GET' && p.startsWith('/api/audit/') && p.endsWith('/replay')) {
        const id = decodeURIComponent(p.slice('/api/audit/'.length, -'/replay'.length));
        const row = findAuditByTransactionId(id);
        return row ? json(res, 200, replayAuditRecord(row)) : json(res, 404, { error: 'Audit record not found' });
      }
      if (req.method === 'GET' && p === '/api/audit') {
        const rows = readJsonl(auditPath, 100).map(row => {
          const sanitized = { ...row };
          delete sanitized.featureSnapshot;
          return sanitized;
        });
        return json(res, 200, { records: rows });
      }
      if (req.method === 'GET' && p === '/api/blocks') return json(res, 200, { blocks: readJsonl(blockPath, 100) });
      if (req.method === 'GET' && p === '/api/ledger') return json(res, 200, { enabled: drunix.enabled, records: readJsonl(ledgerPath) });
      if (req.method === 'GET' && p === '/api/umi/records') return json(res, 200, { records: readJsonl(umiPath) });
      if (req.method === 'GET' && p === '/api/reviews') return json(res, 200, { reviews: reviewQueue.slice(0, 100) });

      if (req.method === 'POST' && p === '/api/transactions/analyze') {
        const body = await readBody(req);
        const result = await finalizeScreen(await screen(body), { rail: body.rail || 'UPI', input: body });
        result.status = ledgerStatusText(result);
        return json(res, 200, recordScreening(result));
      }
      if (req.method === 'POST' && p === '/api/umi/preflight') {
        const body = await readBody(req);
        const intent = umi.parseSettlement(body);
        const result = await screen({
          from: intent.from,
          to: intent.to,
          amount: intent.amount,
          remark: body.remark || '',
          newDevice: body.newDevice,
          newSim: body.newSim,
          impossibleTravel: body.impossibleTravel,
          scriptedInput: body.scriptedInput,
        }, { maxAmount: 100000000 });
        await finalizeScreen(result, { rail: 'UMI_DVP', input: body });
        result.umiIntent = { ...intent, request: intent.body };
        delete result.umiIntent.body;
        result.umi = result.verdict === 'APPROVE'
          ? stageUmiSettlement(result.id, result.umiIntent)
          : { status: result.verdict === 'HOLD' ? 'REVIEW' : 'BLOCKED', settlementId: intent.settlementId, message: result.verdict === 'HOLD' ? 'UMI settlement is paused until analyst approval.' : 'Risk BLOCK prevents ReqSettle.' };
        result.status = result.verdict === 'APPROVE'
          ? 'Risk approved · UMI settlement staged'
          : result.verdict === 'HOLD' ? 'Risk hold · UMI settlement paused' : 'Risk blocked · UMI settlement stopped';
        const saved = recordScreening(result);
        if (result.verdict === 'HOLD') {
          const review = reviewQueue.find(row => row.id === result.id);
          if (review) review.umiIntent = result.umiIntent;
          persistUmiRecord({ transactionId: result.id, settlementId: intent.settlementId, status: 'REVIEW', at: new Date().toISOString() });
        } else if (result.verdict === 'BLOCK') {
          persistUmiRecord({ transactionId: result.id, settlementId: intent.settlementId, status: 'BLOCKED', at: new Date().toISOString() });
        }
        delete saved.umiIntent;
        return json(res, 200, saved);
      }
      if (req.method === 'POST' && p === '/api/umi/submit') {
        const body = await readBody(req);
        const transactionId = String(body.transactionId || '');
        const intent = umiPending.get(transactionId);
        if (!intent) return json(res, 404, { error: 'No approved UMI settlement is staged for that TrustMesh decision.' });
        if (intent.status === 'SUBMITTING') return json(res, 409, { error: 'UMI settlement submission is already in progress.' });
        if (intent.status === 'SUBMITTED') return json(res, 409, { error: 'UMI settlement was already submitted; do not resubmit it.' });
        intent.status = 'SUBMITTING';
        try {
          intent.submission = await umi.submitSettlement(intent);
          intent.status = 'SUBMITTED';
          delete intent.lastError;
          intent.submittedAt = intent.submission.submittedAt;
          persistUmiRecord({ transactionId, settlementId: intent.settlementId, status: intent.status, submittedAt: intent.submittedAt, httpStatus: intent.submission.httpStatus, requestId: intent.submission.requestId });
          const decision = recentDecisions.find(row => row.id === transactionId);
          if (decision) decision.umi = { status: intent.status, settlementId: intent.settlementId, submittedAt: intent.submittedAt };
          return json(res, 200, { transactionId, status: intent.status, settlementId: intent.settlementId, submission: intent.submission });
        } catch (error) {
          intent.status = 'ERROR';
          intent.lastError = error.message;
          persistUmiRecord({ transactionId, settlementId: intent.settlementId, status: intent.status, at: new Date().toISOString(), error: error.message });
          return json(res, error.statusCode || 502, { transactionId, status: intent.status, settlementId: intent.settlementId, error: error.message });
        }
      }
      if (req.method === 'POST' && p === '/api/reviews/reject') {
        const body = await readBody(req);
        const i = reviewQueue.findIndex(row => row.id === body.id);
        if (i < 0) return json(res, 404, { error: 'Review item not found' });
        const item = reviewQueue[i];
        const ledger = drunix.enabled ? await drunix.resolveHold(item, 'BLOCK', 'Analyst rejected held transaction') : localOnlyLedgerRecord(item);
        reviewQueue.splice(i, 1);
        const reviewed = recordReview(item, 'BLOCK', ledger);
        delete reviewed.umiIntent;
        delete reviewed.featureSnapshot;
        return json(res, 200, reviewed);
      }
      if (req.method === 'POST' && p.startsWith('/api/reviews/')) {
        const id = decodeURIComponent(p.slice('/api/reviews/'.length));
        const i = reviewQueue.findIndex(row => row.id === id);
        if (i < 0) return json(res, 404, { error: 'Review item not found' });
        const item = reviewQueue[i];
        const ledger = drunix.enabled ? await drunix.resolveHold(item, 'APPROVE', 'Analyst approved held transaction') : localOnlyLedgerRecord(item);
        reviewQueue.splice(i, 1);
        const reviewed = recordReview(item, 'APPROVE', ledger);
        delete reviewed.umiIntent;
        delete reviewed.featureSnapshot;
        return json(res, 200, reviewed);
      }
      if (req.method === 'GET' && p.startsWith('/api/')) return json(res, 404, { error: 'API route not found' });
      return sendStatic(res, p);
    } catch (error) {
      return json(res, error.statusCode || 400, { error: error.message || 'Request failed', code: error.code || 'REQUEST_FAILED' });
    }
  });
}

if (require.main === module) {
  const HOST = process.env.HOST || '127.0.0.1';
  const app = createApp();
  app.listen(PORT, HOST, () => console.log(`TrustMesh workbench listening at http://${HOST}:${PORT} (${store.transactions.length.toLocaleString()} synthetic transactions)`));
}

module.exports = { createApp, screen, store, ebmChallenger, driftMonitor };
