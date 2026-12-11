import { buildCanonicalEvents } from './scenario.js';
import { runCanonicalScenario } from './scenario.js';
import { pathToFileURL } from 'node:url';
import { mulberry32 } from './util.js';

function cloneEvent(event) {
  const clone = { ...event };
  if (event.route) clone.route = { ...event.route, clusterList: [...(event.route.clusterList ?? [])] };
  if (event.routes) clone.routes = event.routes.map((route) => ({ ...route, clusterList: [...(route.clusterList ?? [])] }));
  return clone;
}

/**
 * Deterministic chaos around the canonical incident. It adds small clock
 * jitter, replayed stale messages and duplicate barriers while preserving the
 * causal session-before-route ordering and the two-second recovery window.
 */
export function buildChaosEvents(seed, stableCount = 32) {
  const random = mulberry32((seed * 7919 + 104729) >>> 0);
  const events = buildCanonicalEvents({ stableCount }).map(cloneEvent);

  for (const event of events) {
    if (event.time > 0) {
      event.time = Math.max(1, event.time + Math.floor(random() * 17) - 8);
    }
  }

  const snapshot = events.find((event) => event.type === 'route.refresh.snapshot');
  const lateWithdrawal = events.filter((event) => event.type === 'route.withdraw').at(-1);
  const newSession = events.find((event) => event.type === 'session.open' && event.sessionId === 'a-edge1-g2');

  if (snapshot && random() < 0.85) {
    const replay = cloneEvent(snapshot);
    replay.time = snapshot.time + 20 + Math.floor(random() * 120);
    replay.chaosReplay = 'stale-snapshot';
    events.push(replay);
  }
  if (lateWithdrawal && random() < 0.85) {
    const replay = cloneEvent(lateWithdrawal);
    replay.time = lateWithdrawal.time + 20 + Math.floor(random() * 160);
    replay.chaosReplay = 'late-withdrawal';
    events.push(replay);
  }
  if (newSession && random() < 0.6) {
    const replay = cloneEvent(newSession);
    replay.chaosReplay = 'session-reopen-duplicate';
    events.push(replay);
  }
  if (random() < 0.5) {
    events.push({
      type: 'bfd.state',
      time: 1980 + Math.floor(random() * 100),
      nextHop: '10.200.0.2',
      state: 'down',
      chaosProbe: 'backup-bfd-flap',
    });
    events.push({
      type: 'bfd.state',
      time: 2120 + Math.floor(random() * 120),
      nextHop: '10.200.0.2',
      state: 'up',
      chaosProbe: 'backup-bfd-recover',
    });
  }

  return events.sort((left, right) => left.time - right.time);
}

export function runChaosScenario(seed, options = {}) {
  const stableCount = options.stableCount ?? 16 + (seed % 65);
  const events = buildChaosEvents(seed, stableCount);
  const result = runCanonicalScenario({
    mode: 'strict',
    seed: 100000 + seed,
    trafficPackets: options.trafficPackets ?? 600,
    stableCount,
    events,
    durationMs: 3000,
  });
  return {
    seed,
    stableCount,
    passed: result.validation.passed,
    failures: result.validation.failures.map((item) => ({ id: item.id, detail: item.detail })),
    convergenceMs: result.cluster.metrics.durationMs,
    lossRate: result.traffic.summary().lossRate,
    memoryWithinLimits: result.cluster.memoryReport().withinLimits,
    traceEvents: result.cluster.traceRing.length,
  };
}

export function runChaosScenarios(count = 24, options = {}) {
  const results = Array.from({ length: count }, (_, index) => runChaosScenario(options.seedBase ?? index + 1, options));
  const failed = results.filter((result) => !result.passed);
  return {
    count,
    passed: failed.length === 0,
    results,
    failed,
    maxConvergenceMs: Math.max(...results.map((result) => result.convergenceMs ?? 0)),
    maxLossRate: Math.max(...results.map((result) => result.lossRate)),
    allMemoryWithinLimits: results.every((result) => result.memoryWithinLimits),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const seedCount = Number(process.argv[2] ?? process.env.CHAOS_SEEDS ?? 24);
  const trafficPackets = Number(process.env.TRAFFIC_PACKETS ?? 800);
  const chaos = runChaosScenarios(seedCount, { trafficPackets });
  console.log(`chaos seeds=${chaos.count} passed=${chaos.passed}`);
  console.log(`maxConvergenceMs=${chaos.maxConvergenceMs} maxLossRate=${chaos.maxLossRate}`);
  console.log(`allMemoryWithinLimits=${chaos.allMemoryWithinLimits}`);
  for (const failure of chaos.failed) {
    console.error(`seed ${failure.seed} failed:`, failure.failures);
  }
  if (!chaos.passed) process.exitCode = 1;
}
