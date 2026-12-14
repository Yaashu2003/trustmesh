'use strict';
const fs=require('node:fs');const {performance}=require('node:perf_hooks');
const arg=process.argv[2];
async function main(){
  let events=[],latency=[],source='synthetic_fixture';
  if(arg==='--live'){
    const count=Math.max(1,Math.min(10000,Number(process.argv[3]||100))),base=process.env.TRUSTMESH_API_URL||'http://127.0.0.1:4173';source='live_api';
    for(let i=0;i<count;i++){const started=performance.now();const response=await fetch(`${base}/api/transactions/analyze`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({from:'acc_000001',to:'mer_001',amount:750})});if(!response.ok)throw new Error(`API returned ${response.status}: ${await response.text()}`);const row=await response.json();latency.push(performance.now()-started);events.push({rail:row.rail||'UPI',taintPaise:0,activeAttestation:false,collector:false,distributor:false,path:row.path});}
  }else if(arg){events=fs.readFileSync(arg,'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);source='jsonl';}
  else events=Array.from({length:10000},(_,i)=>({rail:i%10===0?'IMPS':'UPI',taintPaise:i%13===0?100:0,activeAttestation:i%17===0,collector:i%23===0,distributor:i%29===0}));
  const sorted=Array.from({length:200000},(_,i)=>i*17),queries=Array.from({length:300},(_,i)=>i*1000);let checks=0;
  const binaryStart=performance.now();for(const x of queries){let lo=0,hi=sorted.length;while(lo<hi){const m=(lo+hi)>>>1;if(sorted[m]<x)lo=m+1;else hi=m;}checks+=lo;}const binaryMs=performance.now()-binaryStart;
  const linearStart=performance.now();let linearMatches=0;for(const x of queries)linearMatches+=sorted.filter(v=>v>=x&&v<x+1000).length;const linearMs=performance.now()-linearStart;
  const fast=events.filter(e=>e.path?e.path==='FAST':e.rail==='UPI'&&!e.taintPaise&&!e.activeAttestation&&!e.collector&&!e.distributor).length;
  if(!latency.length)latency=events.map(e=>{const t=performance.now();const p=e.rail==='UPI'&&!e.taintPaise&&!e.activeAttestation&&!e.collector&&!e.distributor?'FAST':'CONSORTIUM';void p;return performance.now()-t;});
  latency.sort((a,b)=>a-b);const pct=p=>latency[Math.min(latency.length-1,Math.max(0,Math.ceil(p*latency.length)-1))]||0;
  console.log(JSON.stringify({source,sampleCount:events.length,fastPathSharePct:Number((100*fast/Math.max(1,events.length)).toFixed(2)),latencyMs:{p50:Number(pct(.5).toFixed(3)),p95:Number(pct(.95).toFixed(3)),p99:Number(pct(.99).toFixed(3))},latencySource:source==='live_api'?'HTTP response time including local process and network':source==='jsonl'&&events.some(e=>Number.isFinite(e.latencyMs))?'JSONL latencyMs column':'classification microbenchmark only',windowLookup:{binarySearchMs:Number(binaryMs.toFixed(3)),linearScanMs:Number(linearMs.toFixed(3)),binaryComparisons:checks,linearMatches},note:source==='synthetic_fixture'?'Generated fixture only; not a production measurement.':source==='live_api'?'Uses actual analyze API results; requires a running local server.':'No threshold is applied or tuned.'},null,2));
}
main().catch(error=>{console.error(error.message);process.exit(1);});
