import { BoundedMap } from './bounds.js';
import {
  clusterListViolation,
  compareRoutePreference,
  evaluatePolicy,
  normalizeRoute,
  sameMultipathMetrics,
} from './route-selection.js';
import { adjacencyKey, ownerKey, routeKeyOf } from './util.js';

export class RouteReflector {
  constructor(cluster, { id, routerId, clusterId }, limits) {
    this.cluster = cluster;
    this.id = id;
    this.routerId = routerId;
    this.clusterId = clusterId;
    this.limits = limits;
    this.online = true;
    this.sessions = new BoundedMap({
      name: `sessions:${id}`,
      maxEntries: limits.maxSessions,
      maxBytes: limits.tableMaxBytes,
    });
    this.peerGenerations = new BoundedMap({
      name: `peer-generations:${id}`,
      maxEntries: limits.maxPeers,
      maxBytes: limits.tableMaxBytes,
    });
    this.adjRib = new BoundedMap({
      name: `adj-rib-in:${id}`,
      maxEntries: limits.maxAdjRibRoutes,
      maxBytes: limits.tableMaxBytes,
    });
    this.localRib = new BoundedMap({
      name: `local-rib:${id}`,
      maxEntries: limits.maxPrefixes,
      maxBytes: limits.tableMaxBytes,
    });
    this.forwarding = new BoundedMap({
      name: `forwarding:${id}`,
      maxEntries: limits.maxPrefixes,
      maxBytes: limits.tableMaxBytes,
    });
    this.pendingDeletes = new BoundedMap({
      name: `pending-deletes:${id}`,
      maxEntries: limits.maxPendingDeletes,
      maxBytes: limits.tableMaxBytes,
    });
    this.policyState = new BoundedMap({
      name: `policy-state:${id}`,
      maxEntries: limits.maxPolicyBindings,
      maxBytes: limits.tableMaxBytes,
    });
    this.counters = {
      accepted: 0,
      rejectedGeneration: 0,
      rejectedVersion: 0,
      rejectedLoop: 0,
      rejectedPolicy: 0,
      withdrawn: 0,
      lateWithdrawalIgnored: 0,
      fenceActions: 0,
      memoryRejections: 0,
    };
  }

  memoryTables() {
    return [
      this.sessions,
      this.peerGenerations,
      this.adjRib,
      this.localRib,
      this.forwarding,
      this.pendingDeletes,
      this.policyState,
    ];
  }

  trace(code, detail, level = 'info', extra = {}) {
    return this.cluster.trace({ ...extra, rrId: this.id, code, detail, level });
  }

  handleEvent(event) {
    this.cluster.now = event.time ?? this.cluster.now;
    switch (event.type) {
      case 'session.open':
        return this.openSession(event);
      case 'session.down':
        return this.closeSession(event);
      case 'rr.restart':
        return this.restart(event);
      case 'route.update':
      case 'route.refresh.snapshot':
        return this.receiveRouteEvent(event);
      case 'route.withdraw':
        return this.withdrawRoute(event);
      case 'ownership.announce':
        return this.mergeOwnership(event.owner ?? event.payload);
      case 'route.reflect':
        return this.receiveReflection(event);
      case 'timer.gr':
      case 'timer.llgr':
        return this.expireStaleTimer(event);
      default:
        this.trace('unhandled_rr_event', `unknown event ${event.type}`, 'warning');
        return null;
    }
  }

  openSession(event) {
    const time = event.time;
    const session = {
      id: event.sessionId,
      rrId: this.id,
      peerId: event.peerId,
      generation: event.generation ?? 1,
      epoch: event.epoch ?? event.generation ?? 1,
      state: 'up',
      grCapable: Boolean(event.gr),
      llgrCapable: Boolean(event.llgr),
      openedAt: time,
      lastEventAt: time,
    };
    this.sessions.set(session.id, session);
    this.online = true;

    const previous = this.peerGenerations.get(event.peerId);
    const owner = {
      peerId: event.peerId,
      generation: session.generation,
      sessionId: session.id,
      rrId: this.id,
      updatedAt: time,
      grCapable: session.grCapable,
    };
    if (!previous || owner.generation >= previous.generation) {
      this.peerGenerations.set(event.peerId, owner);
    }

    if (this.cluster.mode === 'strict' && (!previous || session.generation > previous.generation)) {
      this.fencePeerGeneration(event.peerId, session.generation, time, `session-open:${session.id}`);
    }

    this.cluster.announceOwnership(this, owner, time);
    this.trace(
      'session_open',
      `${event.peerId} via ${session.id} generation ${session.generation}`,
      'info',
      { peerId: event.peerId, sessionId: session.id, generation: session.generation },
    );
    this.recomputeAll(time);
    return session;
  }

  closeSession(event) {
    const session = this.sessions.get(event.sessionId);
    if (session) {
      session.state = event.gr ? 'gr-stale' : 'down';
      session.closedAt = event.time;
      session.lastEventAt = event.time;
    }
    this.trace('session_down', `${event.sessionId} state ${session?.state ?? 'unknown'}`);
    this.recomputeAll(event.time);
  }

  restart(event) {
    this.online = false;
    for (const session of this.sessions.values()) {
      if (session.rrId === this.id) {
        session.state = event.gr === false ? 'down' : 'gr-stale';
        session.closedAt = event.time;
      }
    }
    for (const route of this.adjRib.values()) {
      route.grRetained = true;
    }
    this.forwarding.clear();
    this.localRib.clear();
    this.trace('rr_restart', `RR ${this.id} restarting; GR/LLGR adjacency retained`, 'warning');
  }

  fencePeerGeneration(peerId, generation, time, reason) {
    let fenced = 0;
    for (const route of this.adjRib.values()) {
      if (route.peerId !== peerId || route.generation >= generation || route.superseded) continue;
      route.superseded = true;
      route.state = 'superseded_generation';
      route.rejectReason = `old_generation_${route.generation}_lt_${generation}`;
      const deleteId = `pending:${route.adjKey}`;
      this.pendingDeletes.set(deleteId, {
        id: deleteId,
        routeKey: route.key,
        adjKey: route.adjKey,
        sessionId: route.sessionId,
        peerId,
        generation: route.generation,
        requestedAt: time,
        deadlineAt: time + this.limits.pendingDeleteTtlMs,
        reason,
      });
      fenced += 1;
    }
    this.counters.fenceActions += 1;
    if (fenced > 0) {
      this.trace(
        'generation_fence',
        `fenced ${fenced} old-generation route(s) for ${peerId} at generation ${generation}`,
        'blocked',
        { peerId, generation, fenced },
      );
      this.recomputeAll(time);
    }
    return fenced;
  }

  mergeOwnership(owner) {
    if (!owner?.peerId) return;
    const current = this.peerGenerations.get(owner.peerId);
    if (!current || owner.generation > current.generation) {
      this.peerGenerations.set(owner.peerId, { ...owner, rrId: this.id });
      if (this.cluster.mode === 'strict') {
        this.fencePeerGeneration(owner.peerId, owner.generation, owner.updatedAt ?? this.cluster.now, 'ownership-merge');
      }
      this.trace('ownership_merged', `${owner.peerId} generation ${owner.generation} via ${owner.rrId}`);
    }
  }

  receiveRouteEvent(event) {
    const time = event.time;
    const inputs =
      event.routes ??
      (event.route ? [event.route] : event.type === 'route.update' ? [event] : []);
    for (const input of inputs) {
      const route = normalizeRoute({ ...input, rrId: this.id }, time);
      route.adjKey = adjacencyKey(route.sessionId, route.key);
      this.cluster.rememberKey(route.key);

      const policy = evaluatePolicy(route);
      route.policyName = policy.name;
      route.policyDecision = policy.decision;
      if (policy.decision === 'deny') {
        this.counters.rejectedPolicy += 1;
        this.trace('policy_rejected', `${route.key}: ${policy.reason}`, 'blocked', { key: route.key });
        continue;
      }

      const loopViolation = clusterListViolation(route, this);
      if (this.cluster.mode === 'strict' && loopViolation) {
        this.counters.rejectedLoop += 1;
        this.trace('cluster_loop_blocked', `${route.key}: ${loopViolation}`, 'blocked', {
          key: route.key,
          code: loopViolation,
          clusterList: route.clusterList,
        });
        continue;
      }

      const owner = this.peerGenerations.get(route.peerId);
      if (this.cluster.mode === 'strict' && owner && route.generation < owner.generation) {
        this.counters.rejectedGeneration += 1;
        this.trace(
          'stale_generation_rejected',
          `${route.key} from ${route.peerId} gen ${route.generation} < owner ${owner.generation}`,
          'blocked',
          { key: route.key, peerId: route.peerId, incomingGeneration: route.generation, ownerGeneration: owner.generation },
        );
        continue;
      }

      const watermarkKey = ownerKey(route.peerId, route.key);
      const watermark = this.cluster.watermarks.get(watermarkKey);
      if (this.cluster.mode === 'strict' && watermark && route.version < watermark.version) {
        this.counters.rejectedVersion += 1;
        this.trace(
          'stale_snapshot_version_rejected',
          `${route.key} version ${route.version} <= watermark ${watermark.version}`,
          'blocked',
          { key: route.key, incomingVersion: route.version, watermarkVersion: watermark.version },
        );
        continue;
      }

      try {
        this.adjRib.set(route.adjKey, route);
        this.policyState.set(`${policy.name}:${route.key}:g${route.generation}`, {
          policy: policy.name,
          key: route.key,
          generation: route.generation,
          decision: policy.decision,
          evaluatedAt: time,
        });
      } catch (error) {
        this.counters.memoryRejections += 1;
        this.trace('memory_bound_rejected', error.message, 'violation', { key: route.key });
        throw error;
      }

      this.cluster.watermarks.set(watermarkKey, {
        key: route.key,
        peerId: route.peerId,
        version: Math.max(watermark?.version ?? 0, route.version),
        generation: route.generation,
        sessionId: route.sessionId,
        updatedAt: time,
        withdrawn: false,
      });
      this.counters.accepted += 1;
      this.trace(
        'adj_rib_accepted',
        `${route.key} via ${route.sessionId} gen ${route.generation} v${route.version} nh ${route.nextHop}`,
        'info',
        { key: route.key, adjKey: route.adjKey, generation: route.generation, version: route.version, nextHop: route.nextHop },
      );
      this.recomputeKey(route.key, time);
    }
    this.cluster.recordHistory(time, event.type);
  }

  withdrawRoute(event) {
    const time = event.time;
    const key = event.key ?? routeKeyOf(event);
    const sessionId = event.sessionId;
    const adjKey = adjacencyKey(sessionId, key);
    const target = this.adjRib.get(adjKey);

    if (this.cluster.mode === 'strict' && target) {
      const staleGeneration = event.generation !== undefined && event.generation < target.generation;
      const staleVersion = event.version !== undefined && event.version < target.version;
      if (staleGeneration || staleVersion) {
        this.counters.lateWithdrawalIgnored += 1;
        this.trace(
          'late_withdrawal_ignored',
          `withdraw ${key} gen ${event.generation ?? '?'} v${event.version ?? '?'} cannot modify current gen ${target.generation} v${target.version} nh ${target.nextHop}`,
          'blocked',
          { key, sessionId, targetGeneration: target.generation, targetVersion: target.version },
        );
        this.recomputeKey(key, time);
        return;
      }
    }

    if (this.cluster.mode === 'legacy') {
      for (const [currentAdjKey, route] of [...this.adjRib.entries()]) {
        if (route.key !== key) continue;
        this.adjRib.delete(currentAdjKey);
        this.counters.withdrawn += 1;
      }
      this.trace('legacy_prefix_withdraw_all_generations', `removed all generations for ${key}`, 'violation', { key });
    } else if (target) {
      this.adjRib.delete(adjKey);
      this.counters.withdrawn += 1;
      for (const [deleteId, pending] of [...this.pendingDeletes.entries()]) {
        if (pending.routeKey === key && pending.sessionId === sessionId) this.pendingDeletes.delete(deleteId);
      }
      this.trace('route_withdrawn', `${key} from ${sessionId}`, 'info', { key, sessionId });
    } else {
      this.counters.lateWithdrawalIgnored += 1;
      this.trace('withdrawal_idempotent_miss', `${key} from ${sessionId} has no Adj-RIB entry`, 'blocked', {
        key,
        sessionId,
      });
    }

    const watermarkKey = ownerKey(event.peerId ?? target?.peerId ?? 'unknown-peer', key);
    const watermark = this.cluster.watermarks.get(watermarkKey);
    const eventVersion = event.version ?? watermark?.version ?? 0;
    if (!watermark || eventVersion >= watermark.version) {
      this.cluster.watermarks.set(watermarkKey, {
        key,
        peerId: event.peerId ?? target?.peerId,
        version: eventVersion,
        generation: event.generation ?? watermark?.generation ?? 0,
        sessionId,
        updatedAt: time,
        withdrawn: true,
      });
    }
    this.recomputeKey(key, time);
    this.cluster.recordHistory(time, 'route.withdraw');
  }

  receiveReflection(event) {
    const route = normalizeRoute(event.route ?? event, event.time);
    route.source = 'reflection';
    route.rrId = this.id;
    route.adjKey = adjacencyKey(route.sessionId, route.key);
    this.cluster.rememberKey(route.key);

    const violation = clusterListViolation(route, this);
    if (this.cluster.mode === 'strict' && violation) {
      this.counters.rejectedLoop += 1;
      this.trace('reflection_loop_blocked', `${route.key}: ${violation}`, 'blocked', {
        key: route.key,
        code: violation,
      });
      return;
    }

    this.adjRib.set(route.adjKey, route);
    this.trace('reflection_accepted', `${route.key} cluster-list [${route.clusterList.join(',')}]`);
    this.recomputeKey(route.key, event.time);
  }

  expireStaleTimer(event) {
    const time = event.time;
    const staleRoutes = [];
    for (const route of this.adjRib.values()) {
      const session = this.sessions.get(route.sessionId);
      if (session?.state === 'gr-stale') staleRoutes.push(route);
    }
    for (const route of staleRoutes) {
      if (this.cluster.mode === 'strict' || event.type === 'timer.llgr') {
        this.adjRib.delete(route.adjKey);
      }
    }
    this.trace(event.type, `reclaimed ${staleRoutes.length} stale GR/LLGR adjacency routes`, 'info');
    this.recomputeAll(time);
  }

  isRouteEligible(route, now) {
    if (this.cluster.mode === 'legacy') return true;
    if (!this.online) return false;
    if (route.superseded) return false;
    if (route.policyDecision === 'deny') return false;
    if (clusterListViolation(route, this)) return false;

    const session = this.sessions.get(route.sessionId);
    if (!session) return false;
    if (session.state === 'down') return false;
    if (session.state === 'gr-stale' && !this.cluster.network.isNextHopUp(route.nextHop)) {
      return false;
    }

    const owner = this.peerGenerations.get(route.peerId);
    if (owner && route.generation < owner.generation) return false;
    if (!this.cluster.network.isNextHopUp(route.nextHop)) return false;
    return true;
  }

  recomputeKey(key, now = this.cluster.now) {
    const candidates = [];
    for (const route of this.adjRib.values()) {
      if (route.key !== key) continue;
      route.eligible = this.isRouteEligible(route, now);
      route.rejectReason = route.eligible ? null : this.rejectReasonFor(route, now);
      candidates.push(route);
    }

    const eligible = candidates.filter((route) => route.eligible);
    if (eligible.length === 0) {
      this.localRib.delete(key);
      this.forwarding.set(key, {
        key,
        rrId: this.id,
        ok: false,
        reason: candidates.length === 0 ? 'route-absent' : 'no-eligible-path',
        at: now,
        generation: null,
        pathCount: 0,
        nextHops: [],
        adjKeys: [],
      });
      return null;
    }

    eligible.sort(compareRoutePreference);
    const best = eligible[0];
    const group = eligible
      .filter((route) => route === best || sameMultipathMetrics(route, best))
      .filter((route) => route.generation === best.generation)
      .slice(0, this.limits.maxPaths);

    const intent = {
      key,
      vrf: best.vrf,
      prefix: best.prefix,
      rrId: this.id,
      ok: true,
      at: now,
      generation: best.generation,
      pathCount: group.length,
      nextHops: group.map((route) => route.nextHop),
      adjKeys: group.map((route) => route.adjKey),
      sessionIds: [...new Set(group.map((route) => route.sessionId))],
      peerIds: [...new Set(group.map((route) => route.peerId))],
      clusterList: [...best.clusterList],
      bestVersion: best.version,
      candidateCount: candidates.length,
      eligibleCount: eligible.length,
    };
    this.localRib.set(key, {
      key,
      bestAdjKey: best.adjKey,
      bestNextHop: best.nextHop,
      generation: best.generation,
      at: now,
      candidateCount: candidates.length,
      eligibleCount: eligible.length,
    });
    this.forwarding.set(key, intent);
    return intent;
  }

  rejectReasonFor(route, now) {
    if (!this.online) return 'rr-offline';
    if (route.superseded) return 'generation-superseded';
    const loop = clusterListViolation(route, this);
    if (loop) return loop;
    const session = this.sessions.get(route.sessionId);
    if (!session) return 'missing-session';
    if (session.state === 'down') return 'session-down';
    const owner = this.peerGenerations.get(route.peerId);
    if (owner && route.generation < owner.generation) return 'stale-generation';
    if (!this.cluster.network.isNextHopUp(route.nextHop)) return 'bfd-next-hop-down';
    if (route.policyDecision === 'deny') return 'policy-denied';
    return 'ineligible';
  }

  recomputeAll(now = this.cluster.now) {
    const keys = new Set();
    for (const route of this.adjRib.values()) keys.add(route.key);
    for (const key of this.forwarding.keys()) keys.add(key);
    const intents = new Map();
    for (const key of keys) intents.set(key, this.recomputeKey(key, now));
    return intents;
  }

  compactSuperseded(now) {
    let removed = 0;
    for (const route of [...this.adjRib.values()]) {
      const owner = this.peerGenerations.get(route.peerId);
      if (this.cluster.mode === 'strict' && owner && route.generation < owner.generation) {
        this.adjRib.delete(route.adjKey);
        removed += 1;
      }
    }
    for (const [deleteId, pending] of [...this.pendingDeletes.entries()]) {
      if (pending.deadlineAt <= now || removed > 0) this.pendingDeletes.delete(deleteId);
    }
    if (removed > 0) this.trace('adj_rib_compacted', `removed ${removed} superseded old-generation routes`, 'info');
    return removed;
  }

  memory() {
    return this.memoryTables();
  }
}
