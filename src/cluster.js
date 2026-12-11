import { BoundedMap, memoryReport } from './bounds.js';
import { CANONICAL_TOPOLOGY, DEFAULT_LIMITS } from './config.js';
import { forwardingSignature } from './route-selection.js';
import { NetworkModel } from './network.js';
import { RouteReflector } from './rr-engine.js';

function linkKey(left, right) {
  return [left, right].sort().join('|');
}

export class Cluster {
  constructor(options = {}) {
    this.mode = options.mode ?? 'strict';
    if (this.mode !== 'strict' && this.mode !== 'legacy') {
      throw new Error(`unknown cluster mode: ${this.mode}`);
    }
    this.limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) };
    this.topology = options.topology ?? CANONICAL_TOPOLOGY;
    this.now = 0;
    this.messageSequence = 0;
    this.network = new NetworkModel();
    this.rrs = new Map();
    this.rrOrder = [];

    this.addRR({ ...this.topology.rrA, clusterId: this.topology.clusterId });
    this.addRR({ ...this.topology.rrB, clusterId: this.topology.clusterId });
    this.bootstrapClusterSessions();

    this.watermarks = new BoundedMap({
      name: 'route-watermarks',
      maxEntries: this.limits.maxTombstones,
      maxBytes: this.limits.tableMaxBytes,
    });
    this.links = new Map([[linkKey(this.topology.rrA.id, this.topology.rrB.id), true]]);
    this.partitionOutbox = new BoundedMap({
      name: 'partition-outbox',
      maxEntries: this.limits.maxClusterMessages,
      maxBytes: this.limits.tableMaxBytes,
    });

    this.traceRing = [];
    this.maxTraceEvents = this.limits.maxTraceEvents;
    this.violations = [];
    this.history = [];
    this.maxHistorySnapshots = this.limits.maxHistorySnapshots;
    this.keys = new Set();
    this.metrics = {
      faultStartedAt: null,
      firstSafeConvergedAt: null,
      convergedAt: null,
      durationMs: null,
      consensusChecks: 0,
      lastMismatches: [],
    };
  }

  addRR(spec) {
    const reflector = new RouteReflector(this, spec, this.limits);
    this.rrs.set(spec.id, reflector);
    this.rrOrder.push(spec.id);
    return reflector;
  }

  rr(id) {
    const reflector = this.rrs.get(id);
    if (!reflector) throw new Error(`unknown route reflector: ${id}`);
    return reflector;
  }

  bootstrapClusterSessions() {
    const [first, second] = this.rrOrder;
    this.rr(first).sessions.set(`ibgp:${second}`, {
      id: `ibgp:${second}`,
      rrId: first,
      peerId: `cluster-peer:${second}`,
      generation: 1,
      epoch: 1,
      state: 'up',
      grCapable: false,
      llgrCapable: false,
      openedAt: 0,
      lastEventAt: 0,
    });
    this.rr(second).sessions.set(`ibgp:${first}`, {
      id: `ibgp:${first}`,
      rrId: second,
      peerId: `cluster-peer:${first}`,
      generation: 1,
      epoch: 1,
      state: 'up',
      grCapable: false,
      llgrCapable: false,
      openedAt: 0,
      lastEventAt: 0,
    });
  }

  trace(record) {
    const entry = { t: this.now, ...record };
    this.traceRing.push(entry);
    if (this.traceRing.length > this.maxTraceEvents) this.traceRing.shift();
    if (entry.level === 'violation') {
      this.violations.push(entry);
      if (this.violations.length > this.maxTraceEvents) this.violations.shift();
    }
    return entry;
  }

  rememberKey(key) {
    this.keys.add(key);
  }

  memoryReport() {
    const tables = [
      this.watermarks,
      this.partitionOutbox,
      ...this.rrOrder.flatMap((id) => this.rr(id).memoryTables()),
    ];
    return memoryReport(tables);
  }

  dispatch(event) {
    this.now = event.time ?? this.now;
    if (event.target === 'rr-a' || event.target === 'rr-b') {
      return this.rr(event.target).handleEvent(event);
    }
    return this.handleClusterEvent(event);
  }

  markFault(time) {
    if (this.metrics.faultStartedAt === null) {
      this.metrics.faultStartedAt = time;
      this.trace({ rrId: 'cluster', code: 'fault_window_started', detail: `fault clock ${time}ms` });
    }
  }

  handleClusterEvent(event) {
    const time = event.time ?? this.now;
    switch (event.type) {
      case 'incident.mark':
        this.markFault(time);
        return null;
      case 'bfd.state':
        this.network.handle(event);
        if (event.state === 'down') this.markFault(time);
        this.recomputeAll(time);
        return this.reconcile(time, 'bfd-state');
      case 'rr.link':
        return this.handleLink(event);
      case 'cluster.reconcile':
        return this.reconcile(time, event.reason ?? 'manual-reconcile', {
          compact: event.compact ?? true,
        });
      case 'timer.gc-pending':
        return this.gcPendingDeletes(time);
      default:
        this.trace({ rrId: 'cluster', code: 'unhandled_cluster_event', detail: event.type, level: 'warning' });
        return null;
    }
  }

  isLinkUp(left, right) {
    return this.links.get(linkKey(left, right)) !== false;
  }

  handleLink(event) {
    const time = event.time;
    const up = Boolean(event.up);
    this.links.set(linkKey(event.a, event.b), up);
    for (const [rrId, peerId] of [
      [event.a, event.b],
      [event.b, event.a],
    ]) {
      const session = this.rr(rrId).sessions.get(`ibgp:${peerId}`);
      if (session) session.state = up ? 'up' : 'down';
    }
    this.trace({
      rrId: 'cluster',
      code: up ? 'rr_partition_healed' : 'rr_partition_down',
      detail: `${event.a}<->${event.b} ${up ? 'up' : 'down'}`,
      level: up ? 'info' : 'warning',
    });
    if (up) this.flushPartitionOutbox(time);
    this.recomputeAll(time);
    return this.reconcile(time, up ? 'partition-heal' : 'partition-down', { compact: false });
  }

  announceOwnership(reflector, owner, time) {
    const otherId = this.rrOrder.find((id) => id !== reflector.id);
    const message = {
      id: `own-${reflector.id}-${owner.peerId}-g${owner.generation}-${++this.messageSequence}`,
      type: 'ownership.announce',
      from: reflector.id,
      to: otherId,
      at: time,
      owner,
    };
    if (this.isLinkUp(reflector.id, otherId)) {
      this.rr(otherId).handleEvent({ type: 'ownership.announce', time, owner });
    } else {
      this.partitionOutbox.set(message.id, message);
      this.trace({
        rrId: reflector.id,
        code: 'ownership_queued_for_partition',
        detail: `${owner.peerId} g${owner.generation} queued to ${otherId}`,
        level: 'blocked',
      });
    }
  }

  flushPartitionOutbox(time) {
    const messages = [...this.partitionOutbox.values()].sort((left, right) => left.at - right.at || (left.id < right.id ? -1 : 1));
    for (const message of messages) {
      this.partitionOutbox.delete(message.id);
      this.rr(message.to).handleEvent({ type: 'ownership.announce', time, owner: message.owner });
    }
    if (messages.length > 0) {
      this.trace({ rrId: 'cluster', code: 'partition_outbox_flushed', detail: `${messages.length} ownership message(s)` });
    }
  }

  recomputeAll(time = this.now) {
    for (const rrId of this.rrOrder) this.rr(rrId).recomputeAll(time);
  }

  signatureMatrix() {
    const matrix = {};
    for (const rrId of this.rrOrder) {
      matrix[rrId] = {};
      for (const [key, intent] of this.rr(rrId).forwarding.entries()) {
        matrix[rrId][key] = forwardingSignature(intent);
      }
    }
    return matrix;
  }

  reconcile(time, reason = 'reconcile', options = {}) {
    if (options.compact) {
      for (const rrId of this.rrOrder) this.rr(rrId).compactSuperseded(time);
    }
    this.recomputeAll(time);
    const matrix = this.signatureMatrix();
    const keys = new Set([
      ...Object.keys(matrix[this.rrOrder[0]] ?? {}),
      ...Object.keys(matrix[this.rrOrder[1]] ?? {}),
      ...this.keys,
    ]);
    const mismatches = [];
    for (const key of keys) {
      const left = matrix[this.rrOrder[0]][key] ?? 'absent';
      const right = matrix[this.rrOrder[1]][key] ?? 'absent';
      if (left !== right) mismatches.push({ key, [this.rrOrder[0]]: left, [this.rrOrder[1]]: right });
    }

    this.metrics.consensusChecks += 1;
    this.metrics.lastMismatches = mismatches;
    if (this.mode === 'strict' && mismatches.length === 0 && this.metrics.faultStartedAt !== null) {
      if (this.metrics.firstSafeConvergedAt === null) {
        this.metrics.firstSafeConvergedAt = time;
        this.metrics.convergedAt = time;
        this.metrics.durationMs = time - this.metrics.faultStartedAt;
      }
    }

    this.recordHistory(time, reason, { mismatches });
    this.trace({
      rrId: 'cluster',
      code: 'cluster_reconcile',
      detail: `${reason}: ${keys.size} prefix(es), ${mismatches.length} RR signature mismatch(es)`,
      level: mismatches.length > 0 ? 'warning' : 'info',
      extra: { reason, mismatches },
    });
    return { matrix, mismatches, keys: [...keys] };
  }

  recordHistory(time, kind, extra = {}) {
    this.history.push({ t: time, kind, ...extra, signatures: this.signatureMatrix() });
    if (this.history.length > this.maxHistorySnapshots) this.history.shift();
  }

  gcPendingDeletes(time) {
    let removed = 0;
    for (const rrId of this.rrOrder) {
      const rr = this.rr(rrId);
      for (const [id, pending] of [...rr.pendingDeletes.entries()]) {
        if (pending.deadlineAt <= time) {
          rr.pendingDeletes.delete(id);
          removed += 1;
        }
      }
    }
    this.trace({ rrId: 'cluster', code: 'pending_delete_gc', detail: `removed ${removed} expired waiting-delete records` });
    return removed;
  }

  forwardPacket(packet, time = packet.at ?? this.now) {
    this.now = time;
    const preferred = packet.rrId;
    const orderedIds = [preferred, ...this.rrOrder].filter((id, index, array) => id && array.indexOf(id) === index);
    for (const rrId of orderedIds) {
      const intent = this.rr(rrId).forwarding.get(packet.key);
      if (intent?.ok) return { ...intent, rrId };
    }
    const preferredIntent = preferred ? this.rr(preferred).forwarding.get(packet.key) : null;
    return {
      ok: false,
      reason: preferredIntent?.reason ?? 'no_forwarding_path',
      rrId: preferred ?? this.rrOrder[0],
      pathCount: 0,
      nextHops: [],
      generation: null,
    };
  }
}
