const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { TrustMeshStore } = require('./server/data-store.cjs');
const { scoreTransactionPattern } = require('./server/agents/transaction-pattern.cjs');
const { scoreBehavior } = require('./server/agents/behavioral-biometric.cjs');
const { scoreGraph } = require('./server/agents/graph-network.cjs');
const { orchestrate } = require('./server/agents/orchestrator.cjs');
const { KeyDBStore } = require('./server/storage/keydb.cjs');
const { DrunixClient } = require('./server/ledger/drunix-client.cjs');
const { UmiClient } = require('./server/ledger/umi-client.cjs');
const { EventStore } = require('./server/storage/event-store.cjs');
const { AdjacencyIndex } = require('./server/storage/adjacency-index.cjs');
const { TaintLedger } = require('./server/taint/taint-ledger.cjs');
const { GraphPrint } = require('./server/graph/graphprint.cjs');
const { gateFor, enforce } = require('./server/rails/gates.cjs');
const { decide: decidePolicy } = require('./server/agents/policy-orchestrator.cjs');
const { tokenizeEntity } = require('./server/identity/tokenizer.cjs');
const { ConsortiumConsumer } = require('./server/ledger/consortium-consumer.cjs');
const { reconstructTrail, stitchTrail } = require('./server/taint/trail.cjs');
const { DpipAdapter } = require('./server/adapters/dpip-adapter.cjs');
const { separateATO } = require('./server/agents/mule-roles.cjs');
const { dispatchScreening } = require('./server/ledger/screening-router.cjs');

const ROOT = __dirname, PORT = Number(process.env.PORT || 4173);
const TARGET = Math.max(1000, Math.min(500000, Number(process.env.TRUSTMESH_TRANSACTIONS || 300000)));
const DATA = path.join(ROOT, 'data');
fs.mkdirSync(DATA, { recursive: true });
const store = new TrustMeshStore(TARGET), profileCache = new KeyDBStore(), drunix = new DrunixClient(), umi = new UmiClient();
const auditPath = path.join(DATA, 'audit.jsonl'), registryPath = path.join(DATA, 'registry.jsonl'), blockPath = path.join(DATA, 'blocks.jsonl'), ledgerPath = path.join(DATA, 'ledger.jsonl'), umiPath = path.join(DATA, 'umi.jsonl');
const eventStore = new EventStore({ file: path.join(DATA, 'events.jsonl') });
const adjacencyIndex = new AdjacencyIndex({ isMerchantHub: id => store.account(id)?.type === 'merch' });
const taintLedger = new TaintLedger();
const graphPrint = new GraphPrint({ eventStore, keydb: profileCache });
const consortiumConsumer = new ConsortiumConsumer({ drunix, keydb: profileCache, eventStore });
const dpip = new DpipAdapter();
const localFlags = new Map();
const replayState = { replayId: randomUUID(), rootId: `REPLAY-${randomUUID().slice(0, 8)}`, step: 0, log: [], attestation: null };
let counters = { screened: 0, approved: 0, held: 0, blocked: 0, stoppedAmount: 0, fastPath: 0, consortiumPath: 0 };
let previousHash = '0'.repeat(64), sequence = 0;
const recentDecisions = [], reviewQueue = [];
const umiPending = new Map();

const agents = [
  { id: 'tvp', name: 'Transaction Pattern', description: 'Amount, velocity, and time-of-day deviations' },
  { id: 'behavior', name: 'Behavioral Biometric', description: 'Known device/SIM, device sharing, and travel speed' },
  { id: 'graph', name: 'Graph Network', description: 'Cross-bank cycles, fan-in, shared devices, and propagation' },
];
const sigmoid = x => 1 / (1 + Math.exp(-x)), logit = p => Math.log(Math.min(.999, Math.max(.001, p)) / (1 - Math.min(.999, Math.max(.001, p))));
const iso = seconds => new Date(seconds * 1000).toISOString();
function json(res, status, value) { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(value)); }
async function readBody(req) { let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1_000_000) throw new Error('Request too large'); } try { return raw ? JSON.parse(raw) : {}; } catch { throw new Error('Body must be valid JSON'); } }
function persist(file, value) { fs.appendFileSync(file, JSON.stringify(value) + '\n'); }
function addAudit(entry) { const base = { sequence: ++sequence, at: new Date().toISOString(), ...entry, previousHash }; const hash = createHash('sha256').update(JSON.stringify(base)).digest('hex'); const record = { ...base, hash }; previousHash = hash; persist(auditPath, record); return record; }
function snapshotDecision(d) { return { id: d.id, at: d.at, from: d.from, to: d.to, fromLabel: d.fromLabel, toLabel: d.toLabel, amount: d.amount, rail: d.rail || 'UPI', path: d.path || 'FAST', verdict: d.verdict, score: d.score, reason: d.reason, status: d.status, ledger: d.ledger || null, umi: d.umi || null }; }
function viewNode(n) { return { id: n.id, type: n.type, bank: n.bank, label: n.label, vpa: n.vpa, risk: n.risk, age: n.age, average: n.avg, archetype: n.archetype || null, flagged: !!n.bl, shared: !!n.shared }; }
function overview() { return { ...store.networkSummary(), counters, reviewCount: reviewQueue.length, agents, ledger: drunix.publicStatus(), umi: umi.publicStatus(), environment: 'Synthetic development network', persistence: 'Local append-only JSONL audit, registry, block, and UMI request records', generatedAt: iso(store.now) }; }
function graph(focus, hops = 2) {
  const actualFocus = store.account(focus) ? focus : store.networkSummary().defaultFocus;
  const data = store.graphAround([actualFocus], { hops: Math.max(1, Math.min(4, hops)), windowSeconds: 86400, maxNodes: 70, maxEdges: 110 });
  const nodes = data.nodes.map(viewNode);
  const focusNode = store.account(actualFocus);
  return { focus: actualFocus, nodes, edges: data.edges.map(e => ({ id: e.id, source: e.a, target: e.b, kind: 'payment', rail: e.rail || 'UPI', amount: e.amt, at: iso(e.t), verdict: e.v, truth: e.truth, pattern: e.pattern })), relationships: data.links.map(e => ({ id: e.id, source: e.a, target: e.b, kind: e.kind, at: iso(e.t) })), counts: { nodes: nodes.length, payments: data.edges.length, relationships: data.links.length }, center: focusNode?.label || actualFocus };
}
function entity(id) {
  const node = store.account(id); if (!node) return null;
  return { ...viewNode(node), homeDevice: node.homeDev, homeSim: node.homeSim, registry: store.registry.get(id) || null,
    transactions: store.transactionsForNode(id, 14).map(e => ({ id: e.id, from: e.a, to: e.b, fromLabel: store.account(e.a)?.label || e.a, toLabel: store.account(e.b)?.label || e.b, amount: e.amt, at: iso(e.t), verdict: e.v, truth: e.truth, pattern: e.pattern })) };
}
function graphContext(from, to) {
  const view = store.graphAround([from, to], { hops: 4, windowSeconds: 86400, maxNodes: 450, maxEdges: 1800 });
  const nodes = new Map(view.nodes.map(n => [n.id, n]));
  const edges = view.edges.map(e => ({ ...e, ghost: false }));
  const links = view.links.map(e => ({ ...e, kind: e.kind === 'dev' ? 'dev' : e.kind }));
  const S = { now: store.now, nodes, edges, links, m: { yb: 0 } };
  return { S, graphStore: { recentEdges: (now, win, eligible) => edges.filter(e => now - e.t < win && eligible(e)) } };
}
function screen(input, { maxAmount = 10000000, drunixPreCheck = null } = {}) {
  const rail = String(input.rail || 'UPI').toUpperCase(); gateFor(rail);
  const sender = store.account(String(input.from || '')), receiver = store.account(String(input.to || ''));
  if (!sender || sender.type !== 'acct') throw new Error('Choose a valid sender account ID.');
  if (!receiver || !['acct', 'merch'].includes(receiver.type)) throw new Error('Choose a valid account or merchant payee ID.');
  const amount = Number(input.amount); if (!Number.isFinite(amount) || amount <= 0 || amount > maxAmount) throw new Error(`Amount must be between ₹1 and ₹${maxAmount.toLocaleString('en-IN')}.`);
  const now = Date.now() / 1000, amountRupees = Math.round(amount), hour = Number.isFinite(Number(input.hour)) ? Number(input.hour) : new Date().getHours();
  const deviceId = input.newDevice ? `device_new_${randomUUID().slice(0, 8)}` : sender.homeDev;
  const simId = input.newSim ? `sim_new_${randomUUID().slice(0, 8)}` : sender.homeSim;
  const jumpKm = input.impossibleTravel ? 1150 : Number(input.jumpKm || 0), jumpMin = input.impossibleTravel ? 4 : Number(input.jumpMin || 60);
  if (input.newDevice && !store.nodes.has(deviceId)) store.addNode({ id: deviceId, type: 'dev', bank: sender.bank, label: 'Unrecognised device', risk: .92 });
  if (input.newSim && !store.nodes.has(simId)) store.addNode({ id: simId, type: 'sim', bank: sender.bank, label: 'Recently changed SIM', risk: .92 });
  if (input.newDevice) { store.deviceAccounts.set(deviceId, new Set([sender.id])); store.relation(sender.id, deviceId, 'dev', now); }
  if (input.newSim) store.relation(sender.id, simId, 'sim', now);
  const tx = { id: store.newId('screen'), from: sender.id, to: receiver.id, amt: amountRupees, t: now, hour, dev: deviceId, sim: simId, jumpKm, jumpMin, bot: input.scriptedInput ? 1 : 0, ghost: false };
  const outgoing = store.getOutgoing(sender.id, now - 120);
  const tvp = scoreTransactionPattern(tx, sender, outgoing, now);
  const behavior = scoreBehavior(tx, sender, store.devCount(deviceId, sender.bank));
  const atoVictim = separateATO({ newDevice: !!(input.newDevice || input.newSim), outflowBurst: tvp.velocity >= 4 }, { cleanDays: sender.age, priorRisk: sender.risk });
  const cachedGraphPrint = profileCache.get(`graphprint:${tokenizeEntity(sender.id)}`);
  const fastCandidate = rail === 'UPI' && !input.newDevice && !input.newSim && !input.impossibleTravel && !input.scriptedInput && !store.registry.has(sender.id) && !store.registry.has(receiver.id) && !cachedGraphPrint?.collectorFanInMotif && !cachedGraphPrint?.distributorFanOutMotif;
  let graphResult;
  if (fastCandidate) graphResult = { score: cachedGraphPrint?.passThroughDepletion > 0.85 ? 0.5 : 0, reasons: [], subgraph: null, messagePassing: [], features: { cycleLength: 0, senderPassThrough: cachedGraphPrint?.passThroughDepletion || 0, receiverFanIn: cachedGraphPrint?.uniqueSenders || 0 }, attribution: { contributions: [] } };
  else {
    const { S, graphStore } = graphContext(sender.id, receiver.id);
    if (!S.nodes.has(deviceId)) S.nodes.set(deviceId, store.nodes.get(deviceId));
    if (!S.nodes.has(simId)) S.nodes.set(simId, store.nodes.get(simId));
    graphResult = scoreGraph(tx, S, { graph: true, share: true }, { WIN: 90, sigmoid, logit, devCount: (id, bank) => store.devCount(id, bank), graphStore });
  }
  const drunixFlag = !!(drunixPreCheck?.senderHit || drunixPreCheck?.receiverHit);
  const isLocalFlag = id => { const f = localFlags.get(id); if (!f) return false; if (f.expiresAt <= Date.now()) { localFlags.delete(id); return false; } return f.status === 'ACTIVE'; };
  const knownFlag = store.registry.has(sender.id) || store.registry.has(receiver.id) || isLocalFlag(sender.id) || isLocalFlag(receiver.id) || drunixFlag;
  const decision = orchestrate({ tvp: knownFlag ? 1 : tvp.score, behavior: behavior.score, graph: graphResult.score });
  const policyMandate = store.registry.has(sender.id) || store.registry.has(receiver.id);
  let verdict = decision.verdict === 'BLOCK' && !policyMandate ? (isLocalFlag(sender.id) || isLocalFlag(receiver.id) ? 'STEP_UP' : 'HOLD') : decision.verdict;
  if ((input.stepUp === true && verdict === 'APPROVE') || atoVictim === 'ATO_VICTIM') verdict = 'STEP_UP';
  const drunixReasons = [];
  if (drunixFlag) drunixReasons.push('DRUNIX shared FraudRegistry pre-check hit across organizations');
  if ((drunixPreCheck?.senderProfile?.totalFlagged || 0) > 0) drunixReasons.push(`DRUNIX account profile shows ${drunixPreCheck.senderProfile.totalFlagged} prior cross-bank risk flag(s)`);
  const reasons = [...new Set([...drunixReasons, ...(knownFlag ? ['Sender or payee is listed in the shared fraud registry'] : []), ...(verdict !== decision.verdict ? ['High local risk requires verification or analyst review; no verified consortium mandate is present'] : []), ...tvp.reasons, ...behavior.reasons, ...graphResult.reasons])];
  const signalsMask = ['newDevice', 'newSim', 'impossibleTravel', 'scriptedInput'].filter(k => !!input[k]).join(',') || 'none';
  if (atoVictim === 'ATO_VICTIM') reasons.unshift('ATO_VICTIM: established low-risk profile with abrupt device/authentication shift; step-up required.');
  const reason = (input.stepUp || atoVictim === 'ATO_VICTIM') && verdict === 'STEP_UP' ? 'Additional customer verification is required.' : verdict !== decision.verdict ? 'High local risk requires verification or analyst review; no verified consortium mandate is present.' : decision.reason;
  return { id: tx.id, at: new Date().toISOString(), from: sender.id, to: receiver.id, fromLabel: sender.label, toLabel: receiver.label, amount: amountRupees, rail, verdict, atoVictim: atoVictim === 'ATO_VICTIM', score: Math.round(decision.score * 1000) / 1000, blendedScore: Math.round(decision.blended * 1000) / 1000, reason, reasons, evidence: { deviceId, simId, signalsMask }, drunixPreCheck, agents: { tvp: { score: tvp.score, reasons: tvp.reasons }, behavior: { score: behavior.score, reasons: behavior.reasons }, graph: { score: graphResult.score, reasons: graphResult.reasons, subgraph: graphResult.subgraph, messagePassing: graphResult.messagePassing } }, graphEvidence: graphResult };
}

function recordScreening(result) {
  const verdict = result.verdict, now = Date.parse(result.at) / 1000;
  counters.screened++;
  if (result.path === 'CONSORTIUM') counters.consortiumPath++; else counters.fastPath++;
  if (verdict === 'APPROVE') counters.approved++;
  else if (verdict === 'HOLD') counters.held++;
  else if (verdict === 'BLOCK') { counters.blocked++; counters.stoppedAmount += result.amount; }
  else if (verdict === 'STEP_UP') counters.held++;
  if (verdict === 'APPROVE') {
    const sender = store.account(result.from);
    const txEdge = store.addScreenedTransaction({ id: result.id, from: result.from, to: result.to, amount: result.amount, t: now, truth: 'unknown', hour: new Date(now * 1000).getHours(), deviceId: sender?.homeDev, simId: sender?.homeSim, verdict, rail: result.rail || 'UPI' });
    const block = { height: counters.approved, transactionId: txEdge.id, amount: result.amount, at: result.at, previousHash, hash: createHash('sha256').update(`${previousHash}|${txEdge.id}|${result.amount}|${now}`).digest('hex') };
    previousHash = block.hash; persist(blockPath, block); result.block = block;
    const event = eventStore.append({ eventId: `${result.id}:settled`, transactionId: result.id, institutionId: sender?.bank || 'LOCAL', rail: result.rail || 'UPI', sourceAccount: tokenizeEntity(result.from), destinationAccount: tokenizeEntity(result.to), amountPaise: Math.round(result.amount * 100), eventTimestamp: Date.parse(result.at), ledgerSeq: eventStore.offset + 1, status: 'SETTLED' });
    adjacencyIndex.insert(event);
    graphPrint.markDirty(event.sourceAccount); graphPrint.markDirty(event.destinationAccount); graphPrint.flushDirty();
    if (taintLedger.snapshot(event.sourceAccount).balancePaise >= event.amountPaise) taintLedger.ingest([event]);
  } else if (verdict === 'BLOCK') {
    const registryRecord = { id: result.to, reason: result.reasons.join('; ') || result.reason, source: 'TrustMesh risk orchestrator', at: result.at, transactionId: result.id };
    localFlags.set(result.to, { status: 'ACTIVE', t: now, expiresAt: Date.now() + 15 * 60 * 1000, why: registryRecord.reason, source: registryRecord.source });
  } else reviewQueue.unshift({ ...result, status: verdict === 'STEP_UP' ? 'Customer verification required' : 'Pending review' });
  result.audit = addAudit({ transactionId: result.id, from: result.from, to: result.to, amount: result.amount, verdict, score: result.score, reasons: result.reasons, ledgerTransactionId: result.ledger?.transactionId || null });
  recentDecisions.unshift(snapshotDecision(result)); if (recentDecisions.length > 150) recentDecisions.length = 150;
  profileCache.set(result.from, { lastScreenedAt: result.at, lastVerdict: verdict });
  if (result.ledger?.verified) persist(ledgerPath, { ...result.ledger, from: result.from, to: result.to, amount: result.amount, action: 'SCREEN', at: result.ledger.verifiedAt });
  return result;
}

function localOnlyLedgerRecord(result) {
  return { provider: 'DRUNIX', mode: 'off', verified: false, transactionId: result.id, verdict: result.verdict, reason: 'Ledger integration disabled by configuration.' };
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
  const vel = result.ledger.crossBankVelocity > 1 ? ` · vel ${result.ledger.crossBankVelocity}` : '';
  return `DRUNIX verified · ${result.ledger.channel}/${result.ledger.chaincode}${vel}`;
}

async function runDrunixPreCheck(from, to) {
  if (!drunix.enabled || !from || !to) return null;
  const [senderHit, receiverHit, senderProfile] = await Promise.all([
    drunix.checkRegistry(from),
    drunix.checkRegistry(to),
    drunix.getAccountRisk(from),
  ]);
  return { senderHit, receiverHit, senderProfile };
}

async function screenWithDrunix(input, opts = {}) {
  const rail = String(input.rail || 'UPI').toUpperCase();
  const result = screen(input, opts);
  const senderToken = tokenizeEntity(result.from), receiverToken = tokenizeEntity(result.to);
  const senderPrint = graphPrint.buildGraphPrint(senderToken), receiverPrint = graphPrint.buildGraphPrint(receiverToken);
  const senderTaint = taintLedger.snapshot(senderToken), receiverTaint = taintLedger.snapshot(receiverToken);
  const senderAlert = profileCache.getPersistent(`alert:${senderToken}`, { staleAfterMs: 60000 });
  const receiverAlert = profileCache.getPersistent(`alert:${receiverToken}`, { staleAfterMs: 60000 });
  const alertRows = [...(senderAlert?.attestations || []), ...(receiverAlert?.attestations || [])];
  const activeAttestation = alertRows.some(a => a.status === 'ACTIVE' && Date.parse(a.expiresAt) > Date.now());
  const taintPaise = Math.max(0, Number(senderTaint.roots && Object.values(senderTaint.roots).reduce((a,b)=>a+b,0) || 0));
  const localFlagActive = [result.from,result.to].some(id=>{const f=localFlags.get(id);return f&&f.expiresAt>Date.now()&&f.status==='ACTIVE';});
  const policyMandate = store.registry.has(result.from) || store.registry.has(result.to);
  const evidence = { crossRailExit: rail !== 'UPI', taintPaise, activeAttestation: activeAttestation || localFlagActive || store.registry.has(result.from) || store.registry.has(result.to), collector: !result.atoVictim && (senderPrint.role === 'COLLECTOR' || receiverPrint.role === 'COLLECTOR'), distributor: !result.atoVictim && (senderPrint.role === 'DISTRIBUTOR' || receiverPrint.role === 'DISTRIBUTOR'), cacheStale: !!(senderAlert?.isStale || receiverAlert?.isStale), drunixUnhealthy: false, atoVictim: result.atoVictim };
  evidence.attestation = alertRows.find(a=>a.status==='ACTIVE'&&!a.disputed&&Date.parse(a.expiresAt)>Date.now()) || null;
  const policy = decidePolicy({ scores:{tvp:result.agents.tvp.score,behavior:result.agents.behavior.score,graph:result.agents.graph.score}, evidence:{...evidence,policyMandate} });
  if (policy.verdict === 'BLOCK') { result.verdict='BLOCK'; result.reason=policy.reason; result.reasons=[...new Set([...result.reasons,policy.reasonCode])]; }
  else if (result.atoVictim && policy.verdict === 'STEP_UP') { result.verdict='STEP_UP'; result.reason=policy.reason; result.reasons=[...new Set([...result.reasons,policy.reasonCode])]; }
  else if (['HOLD','STEP_UP'].includes(policy.verdict) && result.verdict === 'APPROVE') { result.verdict=policy.verdict; result.reason=policy.reason; result.reasons=[...new Set([...result.reasons,policy.reasonCode])]; }
  const dpipMatch = dpip.screen(senderToken);
  if (dpipMatch.match) result.reasons = [...new Set([...result.reasons, `DPIP mock signal: ${dpipMatch.reason}`])];
  await dispatchScreening({result,evidence,rail,drunix,policyMandate,localOnly:localOnlyLedgerRecord});
  result.railGate = await enforce(result.verdict, rail, rail === 'UMI_DVP' ? umi : null);
  result.rail = rail;
  delete result.evidence;
  return result;
}

function recordReview(item, verdict, ledger) {
  const now = Date.now() / 1000;
  item.verdict = verdict;
  item.ledger = ledger;
  item.status = verdict === 'APPROVE' ? 'Analyst approved · DRUNIX verified' : 'Rejected · DRUNIX verified';
  counters.held = Math.max(0, counters.held - 1);
  if (verdict === 'APPROVE') {
    counters.approved++;
    const sender = store.account(item.from);
    store.addScreenedTransaction({ id: item.id, from: item.from, to: item.to, amount: item.amount, t: now, truth: 'unknown', hour: new Date().getHours(), deviceId: sender?.homeDev, simId: sender?.homeSim, verdict });
    const block = { height: counters.approved, transactionId: item.id, amount: item.amount, at: new Date().toISOString(), previousHash, hash: createHash('sha256').update(`${previousHash}|${item.id}|${item.amount}|review`).digest('hex') };
    previousHash = block.hash; persist(blockPath, block); item.block = block;
  } else {
    counters.blocked++; counters.stoppedAmount += item.amount;
    localFlags.set(item.to, { status: 'ACTIVE', t: now, expiresAt: Date.now() + 15 * 60 * 1000, why: 'Analyst rejected held transaction', source: 'TrustMesh analyst review' });
  }
  item.audit = addAudit({ transactionId: item.id, from: item.from, to: item.to, amount: item.amount, verdict, review: verdict === 'APPROVE' ? 'analyst-approved' : 'analyst-rejected', ledgerTransactionId: ledger?.verified ? item.id : null });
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

function sendStatic(res, pathname) {
  const requested = pathname === '/' ? '/index.html' : decodeURIComponent(pathname), file = path.resolve(ROOT, 'public', `.${requested}`), base = path.resolve(ROOT, 'public') + path.sep;
  if (!file.startsWith(base)) return json(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (e, content) => { if (e) return json(res, 404, { error: 'Not found' }); const ext = path.extname(file).toLowerCase(), types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' }; res.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream' }); res.end(content); });
}
const app = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`), p = url.pathname;
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' }); return res.end(); }
    if (req.method === 'GET' && p === '/api/health') return json(res, 200, { ok: true, service: 'trustmesh-workbench', uptime: process.uptime(), ledger: drunix.publicStatus(), umi: umi.publicStatus() });
    if (req.method === 'GET' && p === '/api/umi/status') return json(res, 200, umi.publicStatus());
    if (req.method === 'GET' && p === '/api/umi/health') {
      try { return json(res, 200, await umi.health()); }
      catch (error) { return json(res, error.statusCode || 502, { reachable: false, endpoint: umi.healthUrl, error: error.message }); }
    }
    if (req.method === 'GET' && p === '/api/umi/pending') return json(res, 200, {
      enabled: umi.enabled,
      settlements: [...umiPending.entries()].map(([id, item]) => ({ transactionId: id, settlementId: item.settlementId, assetType: item.assetType, useCaseId: item.useCaseId, status: item.status, stagedAt: item.stagedAt, lastError: item.lastError || null, submission: item.submission || null })).reverse(),
    });
    if (req.method === 'GET' && p === '/api/overview') return json(res, 200, overview());
    if (req.method === 'GET' && p === '/api/replay/status') return json(res, 200, { ...replayState, mode: drunix.enabled ? 'DRUNIX' : 'LOCAL PREVIEW' });
    if (req.method === 'POST' && p === '/api/replay/reset') { replayState.replayId = randomUUID(); replayState.rootId = `REPLAY-${randomUUID().slice(0, 8)}`; replayState.step = 0; replayState.log = []; replayState.attestation = null; return json(res, 200, { ...replayState, mode: drunix.enabled ? 'DRUNIX' : 'LOCAL PREVIEW' }); }
    if (req.method === 'POST' && p === '/api/replay/step') {
      const stages = ['Root credit: SBI → mule', 'Split: mule → distributor', 'Cross-rail exit: distributor → beneficiary', 'Publish time-limited risk attestation', 'Dispute attestation', 'Clear attestation after review'];
      if (replayState.step >= stages.length) return json(res, 409, { error: 'Replay is complete; reset it to run again.', replay: replayState });
      const stage = replayState.step, rootId = replayState.rootId, now = Date.now(); let detail;
      if (stage === 0) {
        const event = eventStore.append({ eventId: `${replayState.replayId}:root`, transactionId: `${replayState.replayId}:root`, institutionId: 'SBI', rail: 'UPI', sourceAccount: tokenizeEntity('REPLAY-SBI-SOURCE'), destinationAccount: tokenizeEntity('REPLAY-MULE'), amountPaise: 1000000, eventTimestamp: now, ledgerSeq: eventStore.offset + 1, status: 'SETTLED' });
        adjacencyIndex.insert(event); taintLedger.openRoot({ rootId, creditEventId: event.eventId, account: event.destinationAccount, amountPaise: event.amountPaise, ts: now, reportingBank: 'SBI' }); taintLedger.applyCredit({ ...event, rootTaint: { [rootId]: event.amountPaise } }); detail = { eventId: event.eventId, amountPaise: event.amountPaise, bank: 'SBI' };
      } else if (stage === 1 || stage === 2) {
        const from = stage === 1 ? 'REPLAY-MULE' : 'REPLAY-DISTRIBUTOR', to = stage === 1 ? 'REPLAY-DISTRIBUTOR' : 'REPLAY-BENEFICIARY';
        const event = eventStore.append({ eventId: `${replayState.replayId}:hop${stage}`, transactionId: `${replayState.replayId}:hop${stage}`, institutionId: stage === 1 ? 'HDFC' : 'ICICI', rail: stage === 1 ? 'UPI' : 'IMPS', sourceAccount: tokenizeEntity(from), destinationAccount: tokenizeEntity(to), amountPaise: stage === 1 ? 600000 : 400000, eventTimestamp: now + stage, ledgerSeq: eventStore.offset + 1, status: 'SETTLED', parentTxId: `${replayState.replayId}:root` });
        adjacencyIndex.insert(event); taintLedger.applyDebit(event); detail = { eventId: event.eventId, rail: event.rail, bank: event.institutionId, amountPaise: event.amountPaise };
      } else {
        const entityToken = tokenizeEntity('REPLAY-BENEFICIARY');
        if (stage === 3) {
          const result = await drunix.publishAttestation({ attestationId: `${replayState.replayId}:attestation`, entityToken, rootEventId: rootId, hopIndex: 2, rail: 'IMPS', taintedAmountPaise: 400000, muleRole: 'DISTRIBUTOR', expiresAt: new Date(now + 86400000).toISOString(), status: 'ACTIVE', version: 1 });
          replayState.attestation = `${replayState.replayId}:attestation`; detail = { attestationId: replayState.attestation, verified: !!result.verified, mode: drunix.enabled ? 'DRUNIX' : 'LOCAL PREVIEW' };
          if (drunix.enabled && !result.verified) return json(res, 503, { error: result.error || 'DRUNIX did not verify attestation publication.', replay: replayState });
        } else if (stage === 4) {
          const result = await drunix.disputeAttestation(replayState.attestation, 'Replay dispute: beneficiary challenges the mule attribution.'); detail = { attestationId: replayState.attestation, verified: !!result.verified, status: result.status || 'DISPUTED', mode: drunix.enabled ? 'DRUNIX' : 'LOCAL PREVIEW' };
          if (drunix.enabled && !result.verified) return json(res, 503, { error: result.error || 'DRUNIX did not verify the dispute.', replay: replayState });
        } else {
          const result = await drunix.resolveAttestation(rootId, 'CLEAR', 'Replay review cleared the beneficiary.'); detail = { attestationId: replayState.attestation, verified: !!result.verified, status: result.status || 'CLEARED', mode: drunix.enabled ? 'DRUNIX' : 'LOCAL PREVIEW' };
          if (drunix.enabled && !result.verified) return json(res, 503, { error: result.error || 'DRUNIX did not verify the resolution.', replay: replayState });
        }
      }
      replayState.step++; replayState.log.push({ step: replayState.step, stage: stages[stage], at: new Date().toISOString(), detail });
      return json(res, 200, { ...replayState, mode: drunix.enabled ? 'DRUNIX' : 'LOCAL PREVIEW' });
    }
    if (req.method === 'GET' && p === '/api/graph') return json(res, 200, graph(url.searchParams.get('focus') || '', Number(url.searchParams.get('hops') || 2)));
    if (req.method === 'GET' && p === '/api/search') return json(res, 200, { results: store.search(url.searchParams.get('q') || '', 12).map(viewNode) });
    if (req.method === 'GET' && p.startsWith('/api/entities/')) { const result = entity(decodeURIComponent(p.slice('/api/entities/'.length))); return result ? json(res, 200, result) : json(res, 404, { error: 'Entity not found' }); }
    if (req.method === 'GET' && p === '/api/transactions') return json(res, 200, { decisions: recentDecisions.slice(0, Math.min(100, Number(url.searchParams.get('limit') || 30))) });
    if (req.method === 'GET' && p === '/api/registry') return json(res, 200, { freshness: consortiumConsumer.status(), records: [...store.registry].map(([id, r]) => ({ id, label: store.account(id)?.label || id, bank: store.account(id)?.bank, reason: r.why, source: r.source, at: iso(r.t) })).slice(-100).reverse() });
    if (req.method === 'POST' && p === '/api/events/settle') {
      const body = await readBody(req);
      if (!String(body.sourceAccount || body.sourceToken || '').trim() || !String(body.destinationAccount || body.destinationToken || '').trim()) return json(res,400,{error:'source and destination identities are required'});
      const source=body.sourceToken || tokenizeEntity(body.sourceAccount), destination=body.destinationToken || tokenizeEntity(body.destinationAccount);
      if(body.sourceToken&&!/^tm1:[^:]+:[0-9a-f]{64}$/.test(source)||body.destinationToken&&!/^tm1:[^:]+:[0-9a-f]{64}$/.test(destination))return json(res,400,{error:'sourceToken and destinationToken must be consortium tokens'});
      const event = eventStore.append({ eventId: body.eventId || randomUUID(), transactionId: body.transactionId || randomUUID(), institutionId: body.institutionId || 'LOCAL', rail: body.rail || 'UPI', sourceAccount: source, destinationAccount: destination, amountPaise: Number(body.amountPaise), eventTimestamp: body.eventTimestamp ? Date.parse(body.eventTimestamp) : Date.now(), ledgerSeq: Number(body.ledgerSeq || eventStore.offset + 1), status: 'SETTLED', parentTxId: body.parentTxId || null });
      adjacencyIndex.insert(event);
      if (body.rootEventId) { taintLedger.openRoot({ rootId: body.rootEventId, creditEventId: event.eventId, account: event.destinationAccount, amountPaise: event.amountPaise, ts: event.eventTimestamp, reportingBank: event.institutionId }); taintLedger.applyCredit({ ...event, rootTaint: { [body.rootEventId]: event.amountPaise } }); }
      else if(taintLedger.snapshot(event.sourceAccount).balancePaise>=event.amountPaise)taintLedger.applyDebit(event);
      graphPrint.markDirty(event.sourceAccount); graphPrint.markDirty(event.destinationAccount);
      return json(res, 201, { eventId: event.eventId, status: event.status, rail: event.rail, amountPaise: event.amountPaise });
    }
    if (req.method === 'POST' && p === '/api/events/reverse') {
      const body=await readBody(req), original=eventStore.events.find(e=>e.eventId===body.eventId||e.transactionId===body.transactionId);
      if(!original)return json(res,404,{error:'Settled event not found'});
      const event=eventStore.append({...original,eventId:randomUUID(),transactionId:`${original.transactionId}:reversal`,eventTimestamp:Date.now(),ledgerSeq:eventStore.offset+1,status:'REVERSED',parentTxId:original.eventId});
      return json(res,200,{eventId:event.eventId,status:event.status,reversal:taintLedger.applyReversal(event)});
    }
    if (req.method === 'GET' && p === '/api/trail') {
      const rootId=String(url.searchParams.get('root')||''),root=eventStore.events.find(e=>e.eventId===rootId||e.transactionId===rootId);
      const rows=root?reconstructTrail(root.eventId,{events:eventStore.events,root,hopDepth:4,branchLimit:50}):[];
      return json(res,200,{root:rootId||null,rows:stitchTrail(rows.map(x=>({hop:x.hop,event:x.event,amountPaise:x.event.amountPaise,fromToken:x.event.sourceAccount,toToken:x.event.destinationAccount,rail:x.event.rail,bank:x.event.institutionId})))});
    }
    if (req.method === 'GET' && p.startsWith('/api/taint/')) return json(res,200,taintLedger.snapshot(decodeURIComponent(p.slice('/api/taint/'.length))));
    if (req.method === 'POST' && p === '/api/attestations') {
      const body=await readBody(req); if(!/^tm1:[^:]+:[0-9a-f]{64}$/.test(String(body.entityToken||'')))return json(res,400,{error:'entityToken must be a consortium pseudonym'});
      const result=await drunix.publishAttestation({...body,attestationId:body.attestationId||randomUUID(),status:'ACTIVE',version:1});return json(res,result.verified?201:503,result);
    }
    if (req.method === 'POST' && p.startsWith('/api/attestations/') && p.endsWith('/dispute')) {
      const id=decodeURIComponent(p.slice('/api/attestations/'.length,-'/dispute'.length)),body=await readBody(req);const result=await drunix.disputeAttestation(id,String(body.note||''));return json(res,result.verified?200:503,result);
    }
    if (req.method === 'POST' && p.startsWith('/api/attestations/') && p.endsWith('/resolve')) {
      const id=decodeURIComponent(p.slice('/api/attestations/'.length,-'/resolve'.length)),body=await readBody(req);const result=await drunix.resolveAttestation(id,String(body.outcome||''),String(body.note||''));return json(res,result.verified?200:503,result);
    }
    if (req.method === 'GET' && p === '/api/attestations') return json(res,200,{attestations:await drunix.listAttestations(String(url.searchParams.get('token')||''))});
    if (req.method === 'GET' && p === '/api/consumer/status') {
      try { await consortiumConsumer.poll(); } catch(error) { return json(res,200,{...consortiumConsumer.status(),isStale:true,healthy:false,error:error.message}); }
      return json(res,200,{...consortiumConsumer.status(),healthy:drunix.enabled});
    }
    if (req.method === 'GET' && p === '/api/audit') { const rows = fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean).slice(-100).reverse().map(line => JSON.parse(line)) : []; return json(res, 200, { records: rows }); }
    if (req.method === 'GET' && p === '/api/blocks') { const rows = fs.existsSync(blockPath) ? fs.readFileSync(blockPath, 'utf8').trim().split('\n').filter(Boolean).slice(-100).reverse().map(line => JSON.parse(line)) : []; return json(res, 200, { blocks: rows }); }
    if (req.method === 'GET' && p === '/api/ledger') return json(res, 200, { enabled: drunix.enabled, capabilities: drunix.capabilities(), records: readJsonl(ledgerPath) });
    if (req.method === 'GET' && p === '/api/drunix/state') {
      if (!drunix.enabled) return json(res, 200, { enabled: false, mode: drunix.mode, capabilities: drunix.capabilities(), decisions: [], holds: [], registry: [], audit: [] });
      const [decisions, holds, registry, audit] = await Promise.all([
        drunix.listDecisions(), drunix.listPendingHolds(), drunix.listRegistry(), drunix.listAudit(),
      ]);
      return json(res, 200, { enabled: true, mode: drunix.mode, capabilities: drunix.capabilities(), decisions, holds, registry, audit });
    }
    if (req.method === 'GET' && p === '/api/umi/records') return json(res, 200, { records: readJsonl(umiPath) });
    if (req.method === 'GET' && p === '/api/reviews') return json(res, 200, { reviews: reviewQueue.slice(0, 100) });
    if (req.method === 'POST' && p === '/api/transactions/analyze') {
      const result = await screenWithDrunix(await readBody(req));
      result.status = ledgerStatusText(result);
      return json(res, 200, recordScreening(result));
    }
    if (req.method === 'POST' && p === '/api/umi/preflight') {
      const body = await readBody(req), intent = umi.parseSettlement(body);
      const result = await screenWithDrunix({ from: intent.from, to: intent.to, amount: intent.amount, rail: 'UMI_DVP',
        newDevice: body.newDevice, newSim: body.newSim, impossibleTravel: body.impossibleTravel, scriptedInput: body.scriptedInput }, { maxAmount: 100000000 });
      result.umiIntent = { ...intent, request: intent.body };
      delete result.umiIntent.body;
      result.umi = result.verdict === 'APPROVE'
        ? stageUmiSettlement(result.id, result.umiIntent)
        : { status: result.verdict === 'HOLD' || result.verdict === 'STEP_UP' ? 'REVIEW' : 'BLOCKED', settlementId: intent.settlementId,
            message: result.verdict === 'HOLD' ? 'UMI settlement is paused until analyst review.' : result.verdict === 'STEP_UP' ? 'Customer verification is required before a UMI settlement can proceed.' : 'Risk BLOCK prevents ReqSettle.' };
      result.status = result.verdict === 'APPROVE'
        ? 'Risk approved · UMI settlement staged'
        : result.verdict === 'HOLD' ? 'Risk hold · UMI settlement paused' : result.verdict === 'STEP_UP' ? 'Customer step-up · UMI settlement paused' : 'Risk blocked · UMI settlement stopped';
      const saved = recordScreening(result);
      if (result.verdict === 'HOLD' || result.verdict === 'STEP_UP') {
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
      const body = await readBody(req), transactionId = String(body.transactionId || ''), intent = umiPending.get(transactionId);
      if (!intent) return json(res, 404, { error: 'No approved UMI settlement is staged for that TrustMesh decision.' });
      if (intent.status === 'SUBMITTING') return json(res, 409, { error: 'UMI settlement submission is already in progress.' });
      if (intent.status === 'SUBMITTED') return json(res, 409, { error: 'UMI settlement was already submitted; do not resubmit it.' });
      intent.status = 'SUBMITTING';
      try {
        const drunixLock = await drunix.authorizeSettlement(transactionId, intent.settlementId);
        intent.submission = await umi.submitSettlement(intent);
        const drunixConfirm = await drunix.confirmSettlement(transactionId, intent.settlementId, intent.submission.requestId);
        intent.status = 'SUBMITTED';
        intent.drunixSettlement = { lock: drunixLock, confirm: drunixConfirm };
        delete intent.lastError;
        intent.submittedAt = intent.submission.submittedAt;
        persistUmiRecord({ transactionId, settlementId: intent.settlementId, status: intent.status, submittedAt: intent.submittedAt, httpStatus: intent.submission.httpStatus, requestId: intent.submission.requestId, drunixSettlementStatus: drunixConfirm.settlementStatus });
        const decision = recentDecisions.find(row => row.id === transactionId);
        if (decision) decision.umi = { status: intent.status, settlementId: intent.settlementId, submittedAt: intent.submittedAt };
        return json(res, 200, { transactionId, status: intent.status, settlementId: intent.settlementId, submission: intent.submission, drunixSettlement: intent.drunixSettlement });
      } catch (error) {
        intent.status = 'ERROR'; intent.lastError = error.message;
        persistUmiRecord({ transactionId, settlementId: intent.settlementId, status: intent.status, at: new Date().toISOString(), error: error.message });
        return json(res, error.statusCode || 502, { transactionId, status: intent.status, settlementId: intent.settlementId, error: error.message });
      }
    }
    if (req.method === 'POST' && p === '/api/reviews/reject') {
      const body = await readBody(req), i = reviewQueue.findIndex(row => row.id === body.id);
      if (i < 0) return json(res, 404, { error: 'Review item not found' });
      const item = reviewQueue[i], ledger = drunix.enabled ? await drunix.resolveHold(item, 'BLOCK', 'Analyst rejected held transaction') : localOnlyLedgerRecord(item);
      reviewQueue.splice(i, 1);
      const reviewed = recordReview(item, 'BLOCK', ledger); delete reviewed.umiIntent;
      return json(res, 200, reviewed);
    }
    if (req.method === 'POST' && p.startsWith('/api/reviews/')) {
      const id = decodeURIComponent(p.slice('/api/reviews/'.length)), i = reviewQueue.findIndex(row => row.id === id); if (i < 0) return json(res, 404, { error: 'Review item not found' });
      const item = reviewQueue[i], ledger = drunix.enabled ? await drunix.resolveHold(item, 'APPROVE', 'Analyst approved held transaction') : localOnlyLedgerRecord(item);
      reviewQueue.splice(i, 1);
      const reviewed = recordReview(item, 'APPROVE', ledger); delete reviewed.umiIntent;
      return json(res, 200, reviewed);
    }
    if (req.method === 'GET' && p.startsWith('/api/')) return json(res, 404, { error: 'API route not found' });
    return sendStatic(res, p);
  } catch (error) { return json(res, error.statusCode || 400, { error: error.message || 'Request failed', code: error.code || 'REQUEST_FAILED' }); }
});
const HOST = process.env.HOST || '127.0.0.1';
app.listen(PORT, HOST, () => console.log(`TrustMesh workbench listening at http://${HOST}:${PORT} (${store.transactions.length.toLocaleString()} synthetic transactions)`));
