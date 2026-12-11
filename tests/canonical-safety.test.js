import test from 'node:test';
import assert from 'node:assert/strict';
import { runCanonicalScenario } from '../src/scenario.js';
import { CANONICAL_TOPOLOGY } from '../src/config.js';
import { adjacencyKey } from '../src/util.js';

const KEY = CANONICAL_TOPOLOGY.incidentKey;

test('strict canonical incident satisfies every safety and SLO check', () => {
  const result = runCanonicalScenario({ mode: 'strict', trafficPackets: 6000 });
  assert.equal(result.validation.passed, true, result.validation.failures.map((item) => `${item.id}: ${item.detail}`).join('\n'));

  const metrics = result.cluster.metrics;
  assert.ok(metrics.durationMs !== null && metrics.durationMs <= 2000);
  assert.equal(metrics.durationMs, 750);

  const traffic = result.traffic.summary();
  assert.ok(traffic.lossRate <= 0.0001);
  assert.equal(traffic.lost, 0);

  assert.ok(result.performance.meetsThroughput);
  assert.ok(result.performance.meetsP99);
  assert.ok(result.performance.throughputRatio >= 0.8);
  assert.ok(result.performance.p99IncreaseRatio <= 0.1);

  const memory = result.cluster.memoryReport();
  assert.equal(memory.withinLimits, true);
  assert.ok(memory.tables.length >= 14);
  for (const table of memory.tables) {
    assert.ok(table.entries <= table.maxEntries);
    assert.ok(table.estimatedBytes <= table.maxBytes);
  }
});

test('both RRs install one compatible gen2 multipath set with unique next hops', () => {
  const result = runCanonicalScenario({ mode: 'strict', trafficPackets: 1000 });
  for (const rrId of ['rr-a', 'rr-b']) {
    const intent = result.cluster.rr(rrId).forwarding.get(KEY);
    assert.equal(intent.ok, true);
    assert.equal(intent.generation, 2);
    assert.equal(intent.pathCount, 2);
    assert.deepEqual([...intent.nextHops].sort(), [CANONICAL_TOPOLOGY.backupNextHop, CANONICAL_TOPOLOGY.primaryNextHop].sort());
    assert.equal(new Set(intent.nextHops).size, 2);
  }
});

test('new session route is preserved and stale snapshot/late withdrawal are fenced', () => {
  const result = runCanonicalScenario({ mode: 'strict', trafficPackets: 1000 });
  const rrA = result.cluster.rr('rr-a');
  const newRoute = rrA.adjRib.get(adjacencyKey('a-edge1-g2', KEY));
  assert.match(newRoute.version + '', /12/);
  assert.equal(newRoute.version, 12);
  assert.equal(newRoute.generation, 2);
  assert.equal(newRoute.nextHop, CANONICAL_TOPOLOGY.primaryNextHop);
  assert.ok(rrA.counters.rejectedGeneration >= 1);
  assert.ok(rrA.counters.lateWithdrawalIgnored >= 1);

  const blockedLoops = result.cluster.traceRing.filter((entry) => entry.code.includes('loop_blocked'));
  assert.ok(blockedLoops.length >= 2);
  assert.equal(result.cluster.violations.length, 0);
});

test('all 48 unaffected VPN prefixes remain unchanged on both RRs', () => {
  const result = runCanonicalScenario({ mode: 'strict', trafficPackets: 1000 });
  assert.equal(result.stablePrefixes.length, 48);
  for (const prefix of result.stablePrefixes) {
    for (const rrId of ['rr-a', 'rr-b']) {
      const intent = result.cluster.rr(rrId).forwarding.get(prefix.key);
      assert.equal(intent.ok, true, `${rrId} ${prefix.prefix}`);
      assert.equal(intent.generation, 1);
      assert.equal(intent.pathCount, 1);
      assert.deepEqual(intent.nextHops, [prefix.nextHop]);
    }
  }
});
