import test from 'node:test';
import assert from 'node:assert/strict';
import { runChaosScenarios, runChaosScenario } from '../src/chaos.js';

test('deterministic chaos seeds all converge safely within SLO and memory bounds', () => {
  const chaos = runChaosScenarios(16, { trafficPackets: 700 });
  assert.equal(chaos.passed, true, chaos.failed.map((item) => `seed ${item.seed}: ${item.failures.map((f) => f.id).join(',')}`).join('\n'));
  assert.ok(chaos.maxConvergenceMs <= 2000);
  assert.ok(chaos.maxLossRate <= 0.0001);
  assert.equal(chaos.allMemoryWithinLimits, true);
});

test('chaos replay is deterministic for a fixed seed', () => {
  const first = runChaosScenario(42, { trafficPackets: 300 });
  const second = runChaosScenario(42, { trafficPackets: 300 });
  assert.deepEqual(
    { passed: first.passed, convergenceMs: first.convergenceMs, lossRate: first.lossRate, stableCount: first.stableCount },
    { passed: second.passed, convergenceMs: second.convergenceMs, lossRate: second.lossRate, stableCount: second.stableCount },
  );
  assert.equal(first.passed, true);
});
