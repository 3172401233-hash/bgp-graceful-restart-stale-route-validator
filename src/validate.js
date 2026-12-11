import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCanonicalScenario } from './scenario.js';
import { runChaosScenarios } from './chaos.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packetCount = Number(process.env.TRAFFIC_PACKETS ?? 60000);
const chaosCount = Number(process.env.CHAOS_SEEDS ?? 24);

function compactResult(result) {
  return {
    mode: result.mode,
    passed: result.validation.passed,
    checks: result.validation.checks.map((check) => ({
      id: check.id,
      passed: check.passed,
      detail: check.detail,
    })),
    convergenceMs: result.cluster.metrics.durationMs,
    traffic: result.traffic.summary(),
    performance: result.performance,
    memory: result.cluster.memoryReport(),
    traceEvents: result.cluster.traceRing.length,
  };
}

async function main() {
  const strict = runCanonicalScenario({ mode: 'strict', trafficPackets: packetCount, seed: 81426 });
  const legacy = runCanonicalScenario({ mode: 'legacy', trafficPackets: 8000, seed: 81427 });
  const chaos = runChaosScenarios(chaosCount, { trafficPackets: 800 });

  const legacyExpected = [
    'switch-loss',
    'incident-new-generation-immutable',
    'rr-unique-path-set',
    'incident-unique-multipath-set',
    'cluster-list-loop-free',
    'bfd-failure-not-used-by-gr',
  ];
  const legacyFailureIds = new Set(legacy.validation.failures.map((item) => item.id));
  const legacyDetectorWorks = legacyExpected.every((id) => legacyFailureIds.has(id));

  const report = {
    uid: '81426',
    generatedAt: new Date().toISOString(),
    strict: compactResult(strict),
    legacy: {
      passed: legacy.validation.passed,
      failureIds: legacy.validation.failures.map((item) => item.id),
      detectorReproducesIncident: legacyDetectorWorks,
      lossRate: legacy.traffic.summary().lossRate,
      violations: legacy.cluster.violations.map((entry) => ({ code: entry.code, detail: entry.detail, t: entry.t, rrId: entry.rrId })),
    },
    chaos: {
      count: chaos.count,
      passed: chaos.passed,
      maxConvergenceMs: chaos.maxConvergenceMs,
      maxLossRate: chaos.maxLossRate,
      allMemoryWithinLimits: chaos.allMemoryWithinLimits,
      failures: chaos.failed,
    },
    verdict: strict.validation.passed && chaos.passed && legacyDetectorWorks ? 'PASS' : 'FAIL',
  };

  console.log(`Strict canonical: ${strict.validation.passed ? 'PASS' : 'FAIL'}`);
  for (const check of strict.validation.checks) {
    console.log(`  ${check.passed ? '✓' : '✗'} ${check.id}: ${check.detail}`);
  }
  console.log(`Legacy detector reproduction: ${legacyDetectorWorks ? 'PASS' : 'FAIL'} (${legacy.validation.failures.length} expected failure classes)`);
  console.log(`Chaos ${chaos.count} seeds: ${chaos.passed ? 'PASS' : 'FAIL'} max convergence ${chaos.maxConvergenceMs}ms max loss ${(chaos.maxLossRate * 100).toFixed(4)}%`);
  console.log(`Verdict: ${report.verdict}`);

  const reportPath = resolve(root, 'reports', 'validation-report.json');
  await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`Report written to ${reportPath}`);

  if (report.verdict !== 'PASS') process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
