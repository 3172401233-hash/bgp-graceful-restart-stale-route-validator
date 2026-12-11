import { runCanonicalScenario } from './scenario.js';
import { runChaosScenarios } from './chaos.js';
import { formatPerformance } from './performance.js';

function printChecks(validation) {
  for (const check of validation.checks) {
    console.log(`${check.passed ? 'PASS' : 'FAIL'}  ${check.id.padEnd(34)} ${check.detail}`);
  }
}

export function main() {
  console.log('BGP RR graceful-restart stale-route validator — canonical strict run');
  const strict = runCanonicalScenario({ mode: 'strict', trafficPackets: 20000, seed: 81426 });
  printChecks(strict.validation);
  console.log('\nMetrics:');
  console.log(`  convergence: ${strict.cluster.metrics.durationMs}ms (budget 2000ms)`);
  console.log(`  traffic: ${strict.traffic.summary().delivered}/${strict.traffic.summary().packets} delivered, loss ${(strict.traffic.summary().lossRate * 100).toFixed(4)}%`);
  console.log(`  performance: ${formatPerformance(strict.performance)}`);
  const memory = strict.cluster.memoryReport();
  console.log(`  memory: ${memory.entries} entries, ${(memory.estimatedBytes / 1024).toFixed(1)} KiB estimated, bounds=${memory.withinLimits}`);

  console.log('\nLegacy unsafe engine reproduction:');
  const legacy = runCanonicalScenario({ mode: 'legacy', trafficPackets: 8000, seed: 81427 });
  const expected = [
    'switch-loss',
    'incident-new-generation-immutable',
    'rr-unique-path-set',
    'incident-unique-multipath-set',
    'cluster-list-loop-free',
    'bfd-failure-not-used-by-gr',
  ];
  const observed = new Set(legacy.validation.failures.map((item) => item.id));
  for (const id of expected) {
    console.log(`${observed.has(id) ? 'REPRODUCED' : 'MISSING   '}  ${id}`);
  }
  console.log(`  legacy loss=${(legacy.traffic.summary().lossRate * 100).toFixed(2)}%, violations=${legacy.cluster.violations.length}`);

  console.log('\nDeterministic chaos:');
  const chaos = runChaosScenarios(12, { trafficPackets: 500 });
  console.log(`  seeds=${chaos.count} passed=${chaos.passed} maxConvergence=${chaos.maxConvergenceMs}ms maxLoss=${(chaos.maxLossRate * 100).toFixed(4)}% memory=${chaos.allMemoryWithinLimits}`);

  if (!strict.validation.passed || !chaos.passed) {
    console.error('\nVALIDATION FAILED');
    process.exitCode = 1;
  } else {
    console.log('\nAll strict safety, SLO, memory and chaos checks passed.');
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
