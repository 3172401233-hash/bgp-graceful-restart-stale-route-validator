import { Cluster } from './cluster.js';
import { CANONICAL_TOPOLOGY } from './config.js';
import { SimClock } from './sim-clock.js';
import { TrafficSimulator } from './traffic.js';
import { routeKeyOf } from './util.js';
import { validateScenarioResult } from './validator.js';
import { evaluatePerformanceBudgets } from './performance.js';

const T = CANONICAL_TOPOLOGY;

export function buildStablePrefixes(count = T.stableCount) {
  return Array.from({ length: count }, (_, index) => {
    const third = Math.floor(index / 256);
    const fourth = (index % 256) + 1;
    const prefix = `10.100.${third}.${fourth}/32`;
    return {
      vrf: 'CUST-STABLE',
      af: 'vpn-ipv4',
      prefix,
      key: routeKeyOf({ vrf: 'CUST-STABLE', af: 'vpn-ipv4', prefix }),
      nextHop: `10.100.${third}.${fourth}`,
    };
  });
}

function sessionEvent(time, target, sessionId, peerId, generation, extra = {}) {
  return {
    type: 'session.open',
    time,
    target,
    sessionId,
    peerId,
    generation,
    epoch: generation,
    gr: true,
    ...extra,
  };
}

function routeEvent(time, target, sessionId, peerId, generation, version, route) {
  return {
    type: 'route.update',
    time,
    target,
    sessionId,
    peerId,
    generation,
    version,
    ...route,
  };
}

export function buildSetupEvents(stablePrefixes = buildStablePrefixes()) {
  const events = [];
  for (const rrId of ['rr-a', 'rr-b']) {
    const suffix = rrId === 'rr-a' ? 'a' : 'b';
    events.push(sessionEvent(0, rrId, `${suffix}-stable`, 'stable-edge', 1));
    events.push(sessionEvent(0, rrId, `${suffix}-edge1-g1`, 'edge-1', 1));
    events.push(sessionEvent(0, rrId, `${suffix}-edge2-g1`, 'edge-2', 1));
  }

  for (const prefix of stablePrefixes) {
    for (const rrId of ['rr-a', 'rr-b']) {
      const suffix = rrId === 'rr-a' ? 'a' : 'b';
      events.push(
        routeEvent(0, rrId, `${suffix}-stable`, 'stable-edge', 1, 100 + stablePrefixes.indexOf(prefix), {
          vrf: prefix.vrf,
          af: prefix.af,
          prefix: prefix.prefix,
          nextHop: prefix.nextHop,
          originatorId: '10.0.0.20',
          clusterList: [],
          localPref: 100,
          asPath: [65001, 65002],
          med: 0,
          igpCost: 10,
        }),
      );
    }
  }

  for (const rrId of ['rr-a', 'rr-b']) {
    const suffix = rrId === 'rr-a' ? 'a' : 'b';
    events.push(
      routeEvent(0, rrId, `${suffix}-edge1-g1`, 'edge-1', 1, 10, {
        vrf: T.incidentVrf,
        af: 'vpn-ipv4',
        prefix: T.incidentPrefix,
        nextHop: T.primaryNextHop,
        originatorId: '10.0.0.10',
        clusterList: [],
        localPref: 100,
        asPath: [65001, 65002],
        med: 0,
        igpCost: 10,
      }),
    );
    events.push(
      routeEvent(0, rrId, `${suffix}-edge2-g1`, 'edge-2', 1, 7, {
        vrf: T.incidentVrf,
        af: 'vpn-ipv4',
        prefix: T.incidentPrefix,
        nextHop: T.backupNextHop,
        originatorId: '10.0.0.11',
        clusterList: [],
        localPref: 100,
        asPath: [65001, 65002],
        med: 0,
        igpCost: 10,
      }),
    );
  }
  return events;
}

export function buildCanonicalEvents(options = {}) {
  const stablePrefixes = options.stablePrefixes ?? buildStablePrefixes(options.stableCount ?? T.stableCount);
  const events = buildSetupEvents(stablePrefixes);

  events.push({
    type: 'route.withdraw',
    time: 900,
    target: 'rr-b',
    sessionId: 'b-edge1-g1',
    peerId: 'edge-1',
    vrf: T.incidentVrf,
    af: 'vpn-ipv4',
    prefix: T.incidentPrefix,
    generation: 1,
    version: 11,
  });

  events.push({ type: 'incident.mark', time: 1000, reason: 'rr-cluster-rolling-restart' });
  events.push({ type: 'rr.restart', time: 1000, target: 'rr-a', gr: true, llgr: true });
  events.push({ type: 'rr.link', time: 1050, a: 'rr-a', b: 'rr-b', up: false, reason: 'restart-partition' });
  events.push({ type: 'bfd.state', time: 1150, nextHop: T.primaryNextHop, state: 'down', discriminator: 'bfd-br1' });

  events.push(sessionEvent(1200, 'rr-a', 'a-stable', 'stable-edge', 1));
  events.push(sessionEvent(1200, 'rr-a', 'a-edge1-g2', 'edge-1', 2, { gr: true }));
  events.push(sessionEvent(1200, 'rr-a', 'a-edge2-g2', 'edge-2', 2, { gr: true }));

  events.push(
    routeEvent(1210, 'rr-a', 'a-edge1-g2', 'edge-1', 2, 12, {
      vrf: T.incidentVrf,
      prefix: T.incidentPrefix,
      nextHop: T.primaryNextHop,
      originatorId: '10.0.0.10',
      clusterList: [],
      localPref: 100,
      asPath: [65001, 65002],
      igpCost: 10,
    }),
  );
  events.push(
    routeEvent(1210, 'rr-a', 'a-edge2-g2', 'edge-2', 2, 8, {
      vrf: T.incidentVrf,
      prefix: T.incidentPrefix,
      nextHop: T.backupNextHop,
      originatorId: '10.0.0.11',
      clusterList: [],
      localPref: 100,
      asPath: [65001, 65002],
      igpCost: 10,
    }),
  );

  events.push({
    type: 'route.withdraw',
    time: 1290,
    target: 'rr-a',
    sessionId: 'a-edge1-g1',
    peerId: 'edge-1',
    vrf: T.incidentVrf,
    prefix: T.incidentPrefix,
    generation: 1,
    version: 11,
    reason: 'delayed-old-generation-withdrawal',
  });

  events.push({
    type: 'route.refresh.snapshot',
    time: 1305,
    target: 'rr-a',
    sessionId: 'a-edge1-g2',
    peerId: 'edge-1',
    snapshot: { id: 'refresh-snapshot-before-withdraw', generation: 1, baseVersion: 10 },
    routes: [
      {
        vrf: T.incidentVrf,
        prefix: T.incidentPrefix,
        peerId: 'edge-1',
        sessionId: 'a-edge1-g2',
        generation: 1,
        version: 10,
        nextHop: T.primaryNextHop,
        originatorId: '10.0.0.10',
        clusterList: [],
        localPref: 100,
        asPath: [65001, 65002],
        igpCost: 10,
        snapshotId: 'refresh-snapshot-before-withdraw',
      },
    ],
  });

  events.push({
    type: 'route.withdraw',
    time: 1320,
    target: 'rr-a',
    sessionId: 'a-edge1-g2',
    peerId: 'edge-1',
    vrf: T.incidentVrf,
    prefix: T.incidentPrefix,
    generation: 1,
    version: 11,
    reason: 'late-interleaved-withdrawal',
  });

  events.push({
    type: 'route.reflect',
    time: 1400,
    target: 'rr-b',
    route: {
      vrf: 'CUST-B',
      prefix: T.loopPrefix,
      peerId: 'loop-edge',
      sessionId: 'ibgp:rr-a',
      generation: 1,
      version: 2,
      nextHop: '10.30.0.1',
      originatorId: '10.0.0.10',
      clusterList: ['CLUSTER-1'],
      source: 'reflection',
      localPref: 100,
      asPath: [65001, 65003],
      igpCost: 10,
    },
  });
  events.push({
    type: 'route.reflect',
    time: 1410,
    target: 'rr-a',
    route: {
      vrf: 'CUST-B',
      prefix: T.loopPrefix,
      peerId: 'loop-edge',
      sessionId: 'ibgp:rr-b',
      generation: 1,
      version: 3,
      nextHop: '10.30.0.1',
      originatorId: '10.0.0.10',
      clusterList: ['CLUSTER-1', 'CLUSTER-1'],
      source: 'reflection',
      localPref: 100,
      asPath: [65001, 65003],
      igpCost: 10,
    },
  });

  events.push({ type: 'rr.restart', time: 1600, target: 'rr-b', gr: true, llgr: true });
  events.push(sessionEvent(1700, 'rr-b', 'b-stable', 'stable-edge', 1));
  events.push(sessionEvent(1700, 'rr-b', 'b-edge1-g2', 'edge-1', 2, { gr: true }));
  events.push(sessionEvent(1700, 'rr-b', 'b-edge2-g2', 'edge-2', 2, { gr: true }));
  events.push(
    routeEvent(1710, 'rr-b', 'b-edge1-g2', 'edge-1', 2, 12, {
      vrf: T.incidentVrf,
      prefix: T.incidentPrefix,
      nextHop: T.primaryNextHop,
      originatorId: '10.0.0.10',
      clusterList: [],
      localPref: 100,
      asPath: [65001, 65002],
      igpCost: 10,
    }),
  );
  events.push(
    routeEvent(1710, 'rr-b', 'b-edge2-g2', 'edge-2', 2, 8, {
      vrf: T.incidentVrf,
      prefix: T.incidentPrefix,
      nextHop: T.backupNextHop,
      originatorId: '10.0.0.11',
      clusterList: [],
      localPref: 100,
      asPath: [65001, 65002],
      igpCost: 10,
    }),
  );

  events.push({ type: 'rr.link', time: 1750, a: 'rr-a', b: 'rr-b', up: true, reason: 'partition-recovery' });
  events.push({ type: 'bfd.state', time: 1800, nextHop: T.primaryNextHop, state: 'up', discriminator: 'bfd-br1-recovered' });
  events.push({
    type: 'cluster.reconcile',
    time: 1900,
    reason: 'recovery-barrier-unique-path-set',
    compact: true,
  });
  events.push({ type: 'timer.gr', time: 2000, target: 'rr-a' });
  events.push({ type: 'timer.gr', time: 2000, target: 'rr-b' });
  events.push({ type: 'timer.gc-pending', time: 2100 });
  events.push({ type: 'timer.llgr', time: 2500, target: 'rr-a' });
  events.push({ type: 'timer.llgr', time: 2500, target: 'rr-b' });
  return events;
}

export function buildTrafficPrefixes(stablePrefixes = buildStablePrefixes()) {
  return [
    ...stablePrefixes,
    {
      vrf: T.incidentVrf,
      af: 'vpn-ipv4',
      prefix: T.incidentPrefix,
      key: T.incidentKey,
      nextHop: T.primaryNextHop,
    },
  ];
}

export function runCanonicalScenario(options = {}) {
  const mode = options.mode ?? 'strict';
  const stablePrefixes = options.stablePrefixes ?? buildStablePrefixes(options.stableCount ?? T.stableCount);
  const events = options.events ?? buildCanonicalEvents({ stablePrefixes, stableCount: options.stableCount });
  const prefixes = options.prefixes ?? buildTrafficPrefixes(stablePrefixes);
  const cluster = new Cluster({ mode, limits: options.limits, topology: options.topology });
  const clock = new SimClock();

  for (const event of events) {
    clock.scheduleAt(event.time, event.type, event);
  }

  const traffic = new TrafficSimulator({
    packets: options.trafficPackets ?? 60000,
    durationMs: options.durationMs ?? 3000,
    seed: options.seed ?? 81426,
    prefixes,
    affectedKey: T.incidentKey,
    affectedWeight: options.affectedWeight ?? 0.2,
    mode,
  });
  const packets = traffic.generatePackets();
  for (const packet of packets) {
    clock.scheduleAt(
      packet.at,
      'traffic.probe',
      { type: 'traffic.probe', time: packet.at, packet },
      { priority: 10 },
    );
  }

  clock.run((clockEvent) => {
    const event = clockEvent.payload;
    if (event.type === 'traffic.probe') {
      traffic.record(cluster, event.packet, {
        faultStartMs: 1000,
        convergedAtMs: cluster.metrics.convergedAt ?? 1750,
      });
    } else {
      cluster.dispatch(event);
    }
  }, { until: options.until ?? 3000 });

  const baseline = options.baselineTraffic ?? runBaselineTraffic({
    packets: Math.min(options.trafficPackets ?? 60000, 20000),
    seed: (options.seed ?? 81426) + 17,
    stablePrefixes,
    limits: options.limits,
  });
  const performance = evaluatePerformanceBudgets(baseline.summary, traffic.summary());
  const validation = validateScenarioResult({ cluster, traffic, events, stablePrefixes, performance, options });

  return {
    mode,
    cluster,
    clock,
    events,
    stablePrefixes,
    prefixes,
    traffic,
    baselineTraffic: baseline,
    validation,
    performance,
  };
}

export function runBaselineTraffic(options = {}) {
  const stablePrefixes = options.stablePrefixes ?? buildStablePrefixes();
  const cluster = new Cluster({ mode: 'strict', limits: options.limits });
  for (const event of buildSetupEvents(stablePrefixes)) cluster.dispatch(event);
  const prefixes = buildTrafficPrefixes(stablePrefixes);
  const traffic = new TrafficSimulator({
    packets: options.packets ?? 20000,
    durationMs: options.durationMs ?? 1000,
    seed: options.seed ?? 9001,
    prefixes,
    affectedKey: T.incidentKey,
    affectedWeight: 0.2,
    mode: 'strict',
  });
  const packets = traffic.generatePackets();
  for (const packet of packets) traffic.record(cluster, packet, { faultStartMs: 10_000, convergedAtMs: 20_000 });
  return { cluster, traffic, summary: traffic.summary() };
}
