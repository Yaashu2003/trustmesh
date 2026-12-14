'use strict';
module.exports = Object.freeze({ windowsMs: Object.freeze({ velocity: 120000, graph: 90000, short: 300000, hour: 3600000, day: 86400000 }), thresholds: Object.freeze({ collectorSenders: 8, distributorDepletion: 0.85, highTaintRatioBps: 1000 }), defaultTtlMs: 7 * 86400000, hopDepth: 4, branchLimit: 50, minimumMaterialPaise: 100, stalenessLimitMs: 60000, accountEdgeCap: 10000 });
