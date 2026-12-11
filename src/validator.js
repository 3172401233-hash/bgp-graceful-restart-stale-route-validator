import { CANONICAL_TOPOLOGY, DEFAULT_LIMITS } from './config.js';
import { clusterListViolation } from './route-selection.js';
import { adjacencyKey } from './util.js';

const T = CANONICAL_TOPOLOGY;

function check(id, property, passed, detail = '') {
  return { id, property, passed: Boolean(passed), detail };
}

function signaturesEqualAcrossRRs(cluster) {
  const matrix = cluster.signatureMatrix();
  const keys = new Set([...cluster.keys, ...Object.keys(matrix['rr-a'] ?? {}), ...Object.keys(matrix['rr-b'] ?? {})]);
  const mismatches = [];
  for (const key of keys) {
    const left = matrix['rr-a'][key] ?? 'absent';
    const right = matrix['rr-b'][key] ?? 'absent';
    if (left !== right) mismatches.push({ key, 'rr-a': left, 'rr-b': right });
  }
  return mismatches;
}

function bfdStateAt(network, nextHop, time) {
  let state = 'up';
  const events = network.events
    .filter((event) => event.nextHop === nextHop)
    .sort((left, right) => left.time - right.time);
  for (const event of events) {
    if (event.time <= time) state = event.state;
    else break;
  }
  return state;
}

export function validateScenarioResult(result) {
  const { cluster, traffic, stablePrefixes = [], performance = null } = result;
  const limits = cluster.limits;
  const checks = [];

  const memory = cluster.memoryReport();
  checks.push(
    check(
      'memory-bounds',
      'Adj-RIB, pending deletes, sessions, policy and cluster state stay under hard caps',
      memory.withinLimits,
      memory.withinLimits
        ? `${memory.entries} entries, ${(memory.estimatedBytes / 1024).toFixed(1)} KiB estimated across ${memory.tables.length} bounded tables`
        : memory.tables.filter((table) => !table.withinEntries || !table.withinBytes).map((table) => table.name).join(','),
    ),
  );

  const convergence = cluster.metrics.durationMs;
  checks.push(
    check(
      'convergence-budget',
      `RR partition/generation recovery converges within ${limits.convergenceBudgetMs}ms`,
      convergence !== null && convergence <= limits.convergenceBudgetMs,
      convergence === null ? 'no convergence recorded' : `fault@${cluster.metrics.faultStartedAt}ms -> converged@${cluster.metrics.convergedAt}ms = ${convergence}ms`,
    ),
  );

  if (traffic) {
    checks.push(
      check(
        'switch-loss',
        `switching packet loss is below ${limits.maxLossRate * 100}%`,
        traffic.summary().lossRate <= limits.maxLossRate,
        `loss=${(traffic.summary().lossRate * 100).toFixed(4)}% (${traffic.lost}/${traffic.records.length})`,
      ),
    );
  }

  if (performance) {
    checks.push(
      check(
        'throughput-budget',
        `normal forwarding throughput remains at least ${limits.minThroughputRatio * 100}% of baseline`,
        performance.meetsThroughput,
        `ratio=${performance.throughputRatio}`,
      ),
      check(
        'p99-budget',
        `P99 latency increase is at most ${limits.maxP99IncreaseRatio * 100}%`,
        performance.meetsP99,
        `increase=${performance.p99IncreaseRatio}`,
      ),
    );
  }

  let generationViolations = [];
  let multipathViolations = [];
  for (const rrId of cluster.rrOrder) {
    const rr = cluster.rr(rrId);
    for (const intent of rr.forwarding.values()) {
      if (!intent.ok) continue;
      const generations = new Set();
      for (const adjKey of intent.adjKeys) {
        const route = rr.adjRib.get(adjKey);
        if (!route) {
          generationViolations.push(`${rrId}:${intent.key}:missing-adj:${adjKey}`);
          continue;
        }
        generations.add(route.generation);
        const owner = rr.peerGenerations.get(route.peerId);
        if (owner && route.generation !== owner.generation) {
          generationViolations.push(`${rrId}:${intent.key}:${route.peerId} route g${route.generation} owner g${owner.generation}`);
        }
      }
      if (generations.size > 1) {
        multipathViolations.push(`${rrId}:${intent.key} generations=[${[...generations].join(',')}]`);
      }
      if (intent.pathCount > limits.maxPaths) {
        multipathViolations.push(`${rrId}:${intent.key}:pathCount ${intent.pathCount}>${limits.maxPaths}`);
      }
    }
  }
  checks.push(
    check(
      'single-authoritative-generation',
      'every installed path is controlled by the current session generation for its peer',
      generationViolations.length === 0,
      generationViolations.length ? generationViolations.join('; ') : 'all forwarding intents match local generation fences',
    ),
  );
  checks.push(
    check(
      'multipath-generation-isolation',
      'multipath groups never mix incompatible route generations',
      multipathViolations.length === 0,
      multipathViolations.length ? multipathViolations.join('; ') : 'all multipath groups share one generation cohort',
    ),
  );

  const rrA = cluster.rr('rr-a');
  const rrB = cluster.rr('rr-b');
  const newPrimaryA = rrA.adjRib.get(adjacencyKey('a-edge1-g2', T.incidentKey));
  const newPrimaryB = rrB.adjRib.get(adjacencyKey('b-edge1-g2', T.incidentKey));
  const incidentDetail = [];
  if (!newPrimaryA || newPrimaryA.version !== 12 || newPrimaryA.nextHop !== T.primaryNextHop || newPrimaryA.generation !== 2) {
    incidentDetail.push(`rr-a new session route not preserved: ${JSON.stringify(newPrimaryA && { v: newPrimaryA.version, nh: newPrimaryA.nextHop, g: newPrimaryA.generation })}`);
  }
  if (!newPrimaryB || newPrimaryB.version !== 12 || newPrimaryB.nextHop !== T.primaryNextHop || newPrimaryB.generation !== 2) {
    incidentDetail.push(`rr-b new session route not preserved: ${JSON.stringify(newPrimaryB && { v: newPrimaryB.version, nh: newPrimaryB.nextHop, g: newPrimaryB.generation })}`);
  }
  for (const rr of [rrA, rrB]) {
    for (const route of rr.adjRib.values()) {
      if (route.key === T.incidentKey && route.generation < 2) {
        incidentDetail.push(`${rr.id}: old generation ${route.generation} still in Adj-RIB:${route.adjKey}`);
      }
      if (route.key === T.incidentKey && route.version < 12 && route.sessionId.includes('edge1-g2')) {
        incidentDetail.push(`${rr.id}: stale snapshot overwrote new session ${route.adjKey}`);
      }
    }
  }
  checks.push(
    check(
      'incident-new-generation-immutable',
      'old snapshots and late withdrawals cannot resurrect P or rewrite the new next-hop',
      incidentDetail.length === 0,
      incidentDetail.length ? incidentDetail.join('; ') : 'gen2/v12 next-hop 10.200.0.1 preserved on both RRs',
    ),
  );

  const consensusMismatches = signaturesEqualAcrossRRs(cluster);
  checks.push(
    check(
      'rr-unique-path-set',
      'both RRs converge to the same signature set after partition recovery',
      consensusMismatches.length === 0,
      consensusMismatches.length ? JSON.stringify(consensusMismatches) : 'RR-A and RR-B forwarding signatures match for all prefixes',
    ),
  );

  const incidentIntents = [rrA.forwarding.get(T.incidentKey), rrB.forwarding.get(T.incidentKey)];
  const expectedFinalNextHops = [T.backupNextHop, T.primaryNextHop].sort();
  const incidentPathMismatch = incidentIntents.filter(
    (intent) => !intent?.ok || JSON.stringify([...(intent.nextHops ?? [])].sort()) !== JSON.stringify(expectedFinalNextHops),
  );
  checks.push(
    check(
      'incident-unique-multipath-set',
      'incident prefix has exactly the two compatible recovered next-hops and no stale path',
      incidentPathMismatch.length === 0,
      incidentPathMismatch.length
        ? incidentIntents.map((intent) => `${intent?.rrId}:${JSON.stringify(intent?.nextHops)}`).join('; ')
        : `both RRs install ${expectedFinalNextHops.join(',')} in one gen2 multipath group`,
    ),
  );

  const loopOffenders = [];
  for (const rr of cluster.rrOrder.map((id) => cluster.rr(id))) {
    for (const route of rr.adjRib.values()) {
      const violation = clusterListViolation(route, rr);
      if (violation) loopOffenders.push(`${rr.id}:${route.key}:${violation}`);
    }
    for (const intent of rr.forwarding.values()) {
      if (intent.ok && intent.clusterList.some((clusterId, index, list) => list.indexOf(clusterId) !== index)) {
        loopOffenders.push(`${rr.id}:${intent.key}:duplicate-cluster-id-in-forwarding`);
      }
    }
  }
  checks.push(
    check(
      'cluster-list-loop-free',
      'no installed route contains a repeated cluster ID, self cluster ID or originator loop',
      loopOffenders.length === 0 && cluster.violations.length === 0,
      loopOffenders.length ? loopOffenders.join('; ') : `cluster violations=${cluster.violations.length}; blocked loop attempts=${cluster.traceRing.filter((entry) => entry.code === 'cluster_loop_blocked' || entry.code === 'reflection_loop_blocked').length}`,
    ),
  );

  const stableChanges = [];
  for (const prefix of stablePrefixes) {
    for (const rrId of cluster.rrOrder) {
      const intent = cluster.rr(rrId).forwarding.get(prefix.key);
      if (!intent?.ok || intent.generation !== 1 || intent.pathCount !== 1 || intent.nextHops[0] !== prefix.nextHop) {
        stableChanges.push(`${rrId}:${prefix.prefix}:${JSON.stringify(intent?.nextHops)}`);
      }
    }
  }
  checks.push(
    check(
      'unaffected-prefix-stable',
      'unaffected VPN prefixes retain their original generation, next-hop and single path',
      stableChanges.length === 0,
      stableChanges.length ? stableChanges.slice(0, 8).join('; ') : `${stablePrefixes.length} stable prefixes unchanged on both RRs`,
    ),
  );

  const temporalDownNhOffenders = [];
  for (const snapshot of cluster.history) {
    for (const rrId of cluster.rrOrder) {
      const signature = snapshot.signatures?.[rrId]?.[T.incidentKey];
      if (typeof signature !== 'string' || !signature.startsWith('g')) continue;
      const match = signature.match(/^g\d+:n([^:]*):p\d+$/);
      const nextHops = match ? match[1].split(',').filter(Boolean) : [];
      for (const nextHop of nextHops) {
        if (bfdStateAt(cluster.network, nextHop, snapshot.t) === 'down') {
          temporalDownNhOffenders.push(`${snapshot.t}ms:${rrId}:${nextHop}:${signature}`);
        }
      }
    }
  }
  checks.push(
    check(
      'bfd-failure-not-used-by-gr',
      'during BFD-down window no forwarding snapshot uses the failed next-hop',
      temporalDownNhOffenders.length === 0,
      temporalDownNhOffenders.length ? temporalDownNhOffenders.join('; ') : 'BFD down filters BR-1 while GR/generation state cannot override it',
    ),
  );

  const failures = checks.filter((item) => !item.passed);
  return {
    passed: failures.length === 0,
    mode: cluster.mode,
    checks,
    failures,
    summary: {
      memory,
      convergence: cluster.metrics,
      traffic: traffic ? traffic.summary() : null,
      performance,
      traceEvents: cluster.traceRing.length,
      violations: cluster.violations.length,
    },
  };
}

export function findExpectedLegacyFailures(validation) {
  return validation.failures.map((item) => item.id);
}
