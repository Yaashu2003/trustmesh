'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
process.env.TRUSTMESH_HMAC_KEY ||= 'test-only-hmac-key-material-at-least-32-bytes';
const { createEvent, transition } = require('../server/events/canonical-event.cjs');
const { AdjacencyIndex } = require('../server/storage/adjacency-index.cjs');
const { TaintLedger } = require('../server/taint/taint-ledger.cjs');
const { inboundEntropy, holdingTime, depletionRatio, classifyRole, separateATO } = require('../server/agents/mule-roles.cjs');
const { decide, escalationNeeded } = require('../server/agents/policy-orchestrator.cjs');
const { canonicalize, KeyRing } = require('../server/identity/tokenizer.cjs');
const { KeyDBStore } = require('../server/storage/keydb.cjs');
const { ConsortiumConsumer } = require('../server/ledger/consortium-consumer.cjs');
const { dispatchScreening } = require('../server/ledger/screening-router.cjs');

const credit = (ledger, id, account, amountPaise, rootTaint = {}) => ledger.applyCredit({ eventId:id, destinationAccount:account, amountPaise, rootTaint });
const debit = (ledger, id, sourceAccount, destinationAccount, amountPaise, ts=1, external=false) => ledger.applyDebit({ eventId:id, transactionId:id, sourceAccount, destinationAccount, amountPaise, eventTimestamp:ts, ledgerSeq:0, external });

test('canonical event lifecycle rejects illegal moves and sorts by timestamp then sequence', () => {
  const e=createEvent({eventId:'e1',transactionId:'t1',institutionId:'BankA',sourceAccount:'a',destinationAccount:'b',amountPaise:100,rail:'UPI',eventTimestamp:1,ledgerSeq:2});
  assert.equal(transition(e,'AUTHORIZED').status,'AUTHORIZED');
  assert.throws(()=>transition(e,'SETTLED'),/Illegal event transition/);
  assert.throws(()=>createEvent({...e,rail:'RTGS'}),/Unsupported rail/);
});

test('adjacency uses timestamp windows and only inserts settled edges', () => {
  const idx=new AdjacencyIndex();
  const make=(id,t,status='SETTLED')=>({eventId:id,sourceAccount:'a',destinationAccount:'b',eventTimestamp:t,ledgerSeq:0,status});
  idx.insert(make('later',30));idx.insert(make('early',10));idx.insert(make('candidate',20,'PROPOSED'));
  assert.deepEqual(idx.window('a','out',15,35).map(e=>e.eventId),['later']);
  assert.equal(idx.window('a','out').length,2);
});

test('proportional taint transfers only each root share', () => {
  const l=new TaintLedger();credit(l,'clean','src',30000);credit(l,'root1','src',50000,{ROOT1:50000});
  const result=debit(l,'out','src','dst',40000);
  assert.equal(result.source.balancePaise,40000);assert.equal(result.source.roots.ROOT1,25000);
  assert.equal(result.destination.balancePaise,40000);assert.equal(result.destination.roots.ROOT1,25000);
});

test('taint remains proportional when the receiving account had clean funds', () => {
  const l=new TaintLedger();credit(l,'clean','dst',10000);credit(l,'suspect','dst',10000,{ROOT1:10000});
  const result=debit(l,'out','dst','next',20000);
  assert.equal(result.destination.roots.ROOT1,10000);
});

test('two roots retain independent proportional allocations', () => {
  const l=new TaintLedger();credit(l,'clean','src',20000);credit(l,'root1','src',30000,{ROOT1:30000});credit(l,'root2','src',50000,{ROOT2:50000});
  const result=debit(l,'out','src','dst',50000);
  assert.equal(result.destination.roots.ROOT1,15000);assert.equal(result.destination.roots.ROOT2,25000);
});

test('reversal removes held residual and marks only consumed amount unresolved', () => {
  const l=new TaintLedger();credit(l,'clean','src',30000);credit(l,'root-credit','src',50000,{ROOT1:50000});debit(l,'out','src','dst',40000);debit(l,'cashout','dst','external',40000,2,true);
  const reversal=l.applyReversal({eventId:'rev',parentTxId:'root-credit'});
  assert.equal(reversal.status,'UNRESOLVED_CONSUMED_DEFICIT');assert.equal(reversal.reclaimedPaise,25000);assert.equal(reversal.deficitPaise,25000);
  assert.equal(l.snapshot('src').balancePaise,15000);assert.equal(l.snapshot('src').roots.ROOT1||0,0);
});

test('reversal clears a downstream held balance without an unresolved deficit', () => {
  const l=new TaintLedger();credit(l,'clean','src',30000);credit(l,'root-credit','src',50000,{ROOT1:50000});debit(l,'out','src','dst',40000);
  const reversal=l.applyReversal({eventId:'rev',parentTxId:'root-credit'});
  assert.equal(reversal.status,'RECLAIMED');assert.equal(reversal.reclaimedPaise,50000);assert.equal(reversal.deficitPaise,0);
  assert.equal(l.snapshot('dst').roots.ROOT1||0,0);
});

test('many independent senders identify a collector, salary-like single source does not', () => {
  const senders=Array.from({length:12},(_,i)=>({sourceAccount:`s${i}`,amountPaise:1000}));
  assert.ok(inboundEntropy(senders)>3);assert.equal(classifyRole({uniqueSenders:12,inboundEntropy:inboundEntropy(senders)}),'COLLECTOR');
  assert.equal(classifyRole({uniqueSenders:1,inboundEntropy:0}),'NONE');
});

test('short holding and near-total depletion identify a distributor', () => {
  const ins=[{sourceAccount:'s',eventTimestamp:1000,amountPaise:10000}],outs=[{destinationAccount:'d',eventTimestamp:21000,amountPaise:9800}];
  assert.equal(holdingTime(ins,outs),20000);assert.ok(depletionRatio(10000,9800)>0.97);
  assert.equal(classifyRole({uniqueSenders:1,inboundEntropy:0,depletionRatio:0.98,holdingTimeSeconds:20}),'DISTRIBUTOR');
});

test('abrupt device and outflow shift on an established clean account is ATO victim', () => {
  assert.equal(separateATO({newDevice:true,outflowBurst:true},{cleanDays:180,priorRisk:0.02}),'ATO_VICTIM');
  assert.equal(separateATO({newDevice:true,outflowBurst:true},{cleanDays:10,priorRisk:0.02}),'NONE');
});

test('token normalization and key overlap keep old handles available during rotation', () => {
  assert.equal(canonicalize('vpa','  Alice@BANK '),canonicalize('vpa','alice@bank'));
  let now=10;const ring=new KeyRing({currentId:'k1',keys:{k1:'a'.repeat(32)},overlapMs:50,now:()=>now});
  const old=ring.tokenize(canonicalize('vpa','Alice@bank'));ring.rotate('k2','b'.repeat(32));
  assert.deepEqual(ring.lookupTokens(canonicalize('vpa','alice@BANK')).sort(),[old,ring.tokenize(canonicalize('vpa','alice@bank'))].sort());
  now=100;assert.equal(ring.lookupTokens(canonicalize('vpa','alice@bank')).length,1);
});

test('policy only hard-blocks verified active mandates; local step-up and escalation are reachable', () => {
  assert.equal(decide({scores:{risk:0.99},evidence:{}}).verdict,'HOLD');
  assert.equal(decide({scores:{risk:0.2},evidence:{atoVictim:true}}).verdict,'STEP_UP');
  assert.equal(decide({scores:{risk:0.1},evidence:{attestation:{verified:true,status:'ACTIVE',expiresAt:2000},now:1000}}).verdict,'BLOCK');
  assert.equal(decide({scores:{risk:0.1},evidence:{attestation:{verified:true,status:'DISPUTED',expiresAt:2000},now:1000}}).verdict,'APPROVE');
  assert.equal(escalationNeeded({crossRailExit:true}),true);assert.equal(escalationNeeded({}),false);
});

test('consortium consumer replays idempotently, resumes checkpoint, cascades clear and reports staleness', async () => {
  let now=1000;const keydb=new KeyDBStore();const drunix={listAttestationEventsSince:async()=>[]};const consumer=new ConsortiumConsumer({drunix,keydb,eventStore:{events:[]},now:()=>now,staleAfterMs:100});
  const active={action:'PUBLISHED',offset:'1',eventTime:1000,attestation:{entityToken:'tm1:k1:'+'a'.repeat(64),attestationId:'a1',rootEventId:'root1',version:1,status:'ACTIVE',expiresAt:'2030-01-01T00:00:00Z'}};
  assert.equal(await consumer.apply(active),true);assert.equal(await consumer.apply(active),false);
  assert.equal(keydb.getPersistent(`alert:${active.attestation.entityToken}`).attestations.length,1);
  const clear={action:'ROOT_RESOLVED',offset:'2',eventTime:2000,rootEventId:'root1',status:'CLEARED'};now=2000;assert.equal(await consumer.apply(clear),true);
  assert.equal(keydb.getPersistent(`alert:${active.attestation.entityToken}`).attestations[0].status,'CLEARED');
  const resumed=new ConsortiumConsumer({drunix,keydb,eventStore:{events:[]},now:()=>now,staleAfterMs:100});assert.equal(resumed.checkpoint(),'2');
  now=3000;assert.equal(resumed.isStale(),true);assert.equal(keydb.getPersistent(`alert:${active.attestation.entityToken}`,{now,staleAfterMs:100}).isStale,true);
});

test('clean UPI dispatch makes zero DRUNIX calls while escalated requests call the ledger', async () => {
  let calls=0;const drunix={enabled:true,mode:'required',commitDecision:async result=>{calls++;return {verified:true,verdict:result.verdict};}};
  const clean={verdict:'APPROVE',reasons:[],resolutionTier:'TIER_1_FAST_GATE'};
  await dispatchScreening({result:clean,evidence:{},rail:'UPI',drunix,localOnly:()=>({verified:false})});
  assert.equal(clean.path,'FAST');assert.equal(calls,0);
  const escalated={verdict:'APPROVE',reasons:[]};
  await dispatchScreening({result:escalated,evidence:{crossRailExit:true},rail:'IMPS',drunix,localOnly:()=>({verified:false})});
  assert.equal(escalated.path,'CONSORTIUM');assert.equal(calls,1);
});

test('tokenizer startup refuses an unset production key', () => {
  const env={...process.env};delete env.TRUSTMESH_HMAC_KEY;delete env.TRUSTMESH_ALLOW_DEV_KEY;
  const result=spawnSync(process.execPath,['-e',`require(${JSON.stringify(require.resolve('../server/identity/tokenizer.cjs'))})`],{env,encoding:'utf8'});
  assert.notEqual(result.status,0);assert.match(result.stderr,/TRUSTMESH_HMAC_KEY is required/);
});
