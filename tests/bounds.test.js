import test from 'node:test';
import assert from 'node:assert/strict';
import { BoundedMap, CapacityError, memoryReport } from '../src/bounds.js';
import { Cluster } from '../src/cluster.js';

test('BoundedMap enforces entry count', () => {
  const table = new BoundedMap({ name: 'entries', maxEntries: 2 });
  table.set('a', { value: 1 });
  table.set('b', { value: 2 });
  assert.equal(table.size, 2);
  assert.throws(() => table.set('c', { value: 3 }), CapacityError);
  assert.equal(table.rejectedWrites, 1);
});

test('BoundedMap enforces estimated byte budget and replacement accounting', () => {
  const table = new BoundedMap({ name: 'bytes', maxBytes: 120 });
  table.set('a', 'x'.repeat(40));
  const firstBytes = table.estimatedBytes;
  assert.ok(firstBytes <= 120);
  table.set('a', 'x'.repeat(20));
  assert.ok(table.estimatedBytes < firstBytes);
  assert.ok(table.memory().withinBytes);
  assert.throws(() => table.set('b', 'y'.repeat(200)), CapacityError);
});

test('memoryReport aggregates bounded tables', () => {
  const first = new BoundedMap({ name: 'first', maxEntries: 1 });
  const second = new BoundedMap({ name: 'second', maxEntries: 2 });
  first.set('only', 1);
  second.set('one', 2);
  const report = memoryReport([first, second]);
  assert.equal(report.entries, 2);
  assert.equal(report.tables.length, 2);
  assert.equal(report.withinLimits, true);
});

test('RR Adj-RIB hard cap rejects additional route state instead of growing unbounded', () => {
  const cluster = new Cluster({
    mode: 'strict',
    limits: { maxAdjRibRoutes: 1, maxPrefixes: 1, maxPendingDeletes: 1, maxPolicyBindings: 1 },
  });
  cluster.dispatch({
    type: 'session.open',
    time: 0,
    target: 'rr-a',
    sessionId: 'peer-session',
    peerId: 'peer',
    generation: 1,
  });
  const routeEvent = (prefix) => ({
    type: 'route.update',
    time: 1,
    target: 'rr-a',
    sessionId: 'peer-session',
    peerId: 'peer',
    generation: 1,
    version: 1,
    vrf: 'V',
    prefix,
    nextHop: '10.0.0.1',
  });

  cluster.dispatch(routeEvent('10.0.0.0/24'));
  assert.equal(cluster.rr('rr-a').adjRib.size, 1);
  assert.throws(() => cluster.dispatch(routeEvent('10.0.1.0/24')), CapacityError);
  assert.equal(cluster.rr('rr-a').adjRib.size, 1);
  assert.ok(cluster.rr('rr-a').counters.memoryRejections >= 1);
});
