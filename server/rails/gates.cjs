'use strict';
const { RAILS } = require('../events/canonical-event.cjs');
function gateFor(rail='UPI') { const key=String(rail).toUpperCase(); if(!RAILS.has(key))throw new TypeError(`Unsupported rail: ${key}`); return Object.freeze({ rail:key, simulated:key==='IMPS'||key==='NEFT', async authorize(decision,umiClient=null){ if(!['APPROVE','STEP_UP','HOLD','BLOCK'].includes(decision))throw new TypeError(`Unsupported decision: ${decision}`); if(key==='UMI_DVP'&&decision==='APPROVE'&&!umiClient)throw new Error('UMI_DVP approval requires the UMI gate'); return {authorized:decision==='APPROVE',decision,rail:key,simulated:key==='IMPS'||key==='NEFT'}; } }); }
async function enforce(decision,rail='UPI',umiClient=null){return gateFor(rail).authorize(decision,umiClient);}
module.exports={gateFor,enforce};
