'use strict';
const fs = require('node:fs'); const path = require('node:path'); const { compareEvents, createEvent } = require('../events/canonical-event.cjs');
class EventStore {
  constructor({ file = null } = {}) { this.file = file; this.events = []; this.offset = 0; if (file && fs.existsSync(file)) for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)) { const e = JSON.parse(line); this.events.push(e); this.offset++; } }
  append(fields) { const e = createEvent(fields); if (this.events.some(x => x.eventId === e.eventId)) throw new Error(`Duplicate eventId: ${e.eventId}`); this.events.push(e); this.offset++; if (this.file) { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.appendFileSync(this.file, `${JSON.stringify(e)}\n`); } return { ...e }; }
  bySource(account, from = -Infinity, to = Infinity) { return this.events.filter(e => e.sourceAccount === account && e.eventTimestamp >= from && e.eventTimestamp <= to).sort(compareEvents); }
  byDestination(account, from = -Infinity, to = Infinity) { return this.events.filter(e => e.destinationAccount === account && e.eventTimestamp >= from && e.eventTimestamp <= to).sort(compareEvents); }
  replayFrom(offset = 0) { return this.events.slice(Math.max(0, offset)).map(e => ({ ...e })); }
}
module.exports = { EventStore };
