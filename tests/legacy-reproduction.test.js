import test from 'node:test';
import assert from 'node:assert/strict';
import { runCanonicalScenario } from '../src/scenario.js';

const expectedFailureIds = [
  'switch-loss',
  'incident-new-generation-immutable',
  'rr-unique-path-set',
  'incident-unique-multipath-set',
  'cluster-list-loop-free',
  'bfd-failure-not-used-by-gr',
];

test('legacy engine reproduces the stale generation, loop and oscillation hazards', () => {
  const legacy = runCanonicalScenario({ mode: 'legacy', trafficPackets: 5000 });
  assert.equal(legacy.validation.passed, false);
  const ids = new Set(legacy.validation.failures.map((check) => check.id));
  for (const id of expectedFailureIds) {
    assert.ok(ids.has(id), `legacy should fail ${id}; got ${[...ids].join(',')}`);
  }
  assert.ok(legacy.traffic.summary().lossRate > 0.0001);
  assert.ok(legacy.cluster.violations.length > 0);

  const loopOffender = legacy.validation.failures.find((check) => check.id === 'cluster-list-loop-free');
  assert.match(loopOffender.detail, /cluster/);
});

test('strict engine blocks the same event script while legacy installs looped state', () => {
  const strict = runCanonicalScenario({ mode: 'strict', trafficPackets: 1000 });
  const legacy = runCanonicalScenario({ mode: 'legacy', trafficPackets: 1000 });
  assert.equal(strict.validation.passed, true);
  assert.equal(legacy.validation.passed, false);
  assert.ok(legacy.cluster.rr('rr-b').adjRib.size > strict.cluster.rr('rr-b').adjRib.size);
});
