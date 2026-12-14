'use strict';

const RAILS = new Set(['UPI', 'IMPS', 'NEFT', 'UMI_DVP']);
const NEXT = { PROPOSED: new Set(['AUTHORIZED']), AUTHORIZED: new Set(['SETTLED', 'FAILED']), SETTLED: new Set(['REVERSED']), FAILED: new Set(), REVERSED: new Set() };
function createEvent(fields) {
  if (!fields || !fields.eventId || !fields.transactionId || !fields.institutionId) throw new TypeError('eventId, transactionId, and institutionId are required');
  if (!RAILS.has(fields.rail || 'UPI')) throw new TypeError(`Unsupported rail: ${fields.rail}`);
  if (!Number.isSafeInteger(fields.amountPaise) || fields.amountPaise <= 0) throw new TypeError('amountPaise must be a positive safe integer');
  if (!fields.sourceAccount || !fields.destinationAccount) throw new TypeError('sourceAccount and destinationAccount are required');
  const eventTimestamp = Number(fields.eventTimestamp), ledgerSeq = Number(fields.ledgerSeq || 0), status = fields.status || 'PROPOSED';
  if (!Number.isFinite(eventTimestamp) || !Number.isSafeInteger(ledgerSeq) || ledgerSeq < 0) throw new TypeError('eventTimestamp and non-negative integer ledgerSeq are required');
  if (!Object.hasOwn(NEXT, status)) throw new TypeError(`Unsupported event status: ${status}`);
  return { eventId: String(fields.eventId), transactionId: String(fields.transactionId), institutionId: String(fields.institutionId), rail: fields.rail || 'UPI', sourceAccount: String(fields.sourceAccount), destinationAccount: String(fields.destinationAccount), amountPaise: fields.amountPaise, eventTimestamp, ledgerSeq, status, parentTxId: fields.parentTxId || null };
}
function transition(event, nextStatus) { if (!NEXT[event.status]?.has(nextStatus)) throw new Error(`Illegal event transition ${event.status} -> ${nextStatus}`); return { ...event, status: nextStatus }; }
function compareEvents(a, b) { return a.eventTimestamp - b.eventTimestamp || a.ledgerSeq - b.ledgerSeq; }
module.exports = { RAILS, createEvent, transition, compareEvents };
