import { mulberry32, summarizeSamples } from './util.js';

function hashPacketId(packetId) {
  let hash = 2166136261;
  for (let index = 0; index < packetId.length; index += 1) {
    hash ^= packetId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Deterministic traffic probe. Packet timing is generated before the event
 * run so every scenario can be replayed from its seed. The latency charge is
 * a bounded model of RIB lookup, generation fencing and multipath expansion.
 */
export class TrafficSimulator {
  constructor({
    packets = 120000,
    durationMs = 3000,
    seed = 81426,
    prefixes = [],
    affectedKey = null,
    affectedWeight = 0.2,
    mode = 'strict',
  } = {}) {
    this.packets = packets;
    this.durationMs = durationMs;
    this.seed = seed;
    this.prefixes = prefixes;
    this.affectedKey = affectedKey;
    this.affectedWeight = affectedWeight;
    this.mode = mode;
    this.random = mulberry32(seed);
    this.records = [];
    this.samplesNs = [];
    this.windowSamples = { baseline: [], switch: [], recovery: [] };
    this.lost = 0;
    this.looped = 0;
    this.delivered = 0;
  }

  generatePackets() {
    const packets = [];
    const stablePrefixes = this.prefixes.filter((prefix) => prefix.key !== this.affectedKey);
    for (let index = 0; index < this.packets; index += 1) {
      const normalized = (index + this.random()) / this.packets;
      const at = Math.min(this.durationMs, Math.max(0, Math.floor(normalized * this.durationMs)));
      const chooseAffected = this.affectedKey && this.random() < this.affectedWeight;
      let prefix;
      if (chooseAffected) {
        prefix = this.prefixes.find((item) => item.key === this.affectedKey) ?? this.prefixes[0];
      } else if (stablePrefixes.length > 0) {
        prefix = stablePrefixes[Math.floor(this.random() * stablePrefixes.length)];
      } else {
        prefix = this.prefixes[Math.floor(this.random() * this.prefixes.length)];
      }
      packets.push({
        id: `pkt-${this.seed}-${index}`,
        index,
        at,
        key: prefix.key,
        prefix: prefix.prefix,
        vrf: prefix.vrf,
        rrId: this.random() < 0.5 ? 'rr-a' : 'rr-b',
      });
    }
    return packets;
  }

  latencyFor(decision, packet) {
    const jitterNs = (hashPacketId(packet.id) % 9000) * 1000;
    const baseNs = 80_000;
    const guardNs = this.mode === 'strict' ? 5_200 : 1_200;
    const pathNs = decision.ok ? 2_200 + decision.pathCount * 420 : 0;
    const retryNs = decision.ok ? 0 : 18_000;
    return baseNs + jitterNs + guardNs + pathNs + retryNs;
  }

  record(cluster, packet, windows = { faultStartMs: 1000, convergedAtMs: 1750 }) {
    cluster.now = packet.at;
    const decision = cluster.forwardPacket(packet, packet.at);
    const latencyNs = this.latencyFor(decision, packet);
    const record = {
      id: packet.id,
      at: packet.at,
      key: packet.key,
      rrId: decision.rrId ?? packet.rrId,
      ok: decision.ok !== false,
      reason: decision.reason ?? null,
      loop: Boolean(decision.loop),
      pathCount: decision.pathCount ?? 0,
      latencyNs,
    };
    this.records.push(record);
    this.samplesNs.push(latencyNs);
    const window =
      packet.at < windows.faultStartMs
        ? 'baseline'
        : packet.at < windows.convergedAtMs
          ? 'switch'
          : 'recovery';
    this.windowSamples[window].push(latencyNs);
    if (!record.ok) this.lost += 1;
    if (record.loop) this.looped += 1;
    if (record.ok) this.delivered += 1;
    return record;
  }

  summary() {
    const overall = summarizeSamples(this.samplesNs);
    const windows = Object.fromEntries(
      Object.entries(this.windowSamples).map(([name, samples]) => [name, summarizeSamples(samples)]),
    );
    const total = this.records.length;
    return {
      packets: total,
      delivered: this.delivered,
      lost: this.lost,
      looped: this.looped,
      lossRate: total === 0 ? 0 : this.lost / total,
      loopRate: total === 0 ? 0 : this.looped / total,
      latencyNs: overall,
      windows,
    };
  }
}
