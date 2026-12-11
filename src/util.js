export function byteLength(value) {
  return new TextEncoder().encode(value).length;
}

export function compareStrings(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function routeKeyOf({ vrf = 'default', af = 'vpn-ipv4', prefix }) {
  return `${vrf}\u0000${af}\u0000${prefix}`;
}

export function adjacencyKey(sessionId, key) {
  return `${sessionId}\u0000${key}`;
}

export function ownerKey(peerId, key) {
  return `${peerId}\u0000${key}`;
}

export function mulberry32(seed) {
  let state = seed >>> 0;
  return function random() {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function percentile(samples, probability) {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil((probability / 100) * sorted.length) - 1);
  return sorted[index];
}

export function summarizeSamples(samples) {
  if (samples.length === 0) {
    return { count: 0, p50: 0, p99: 0, max: 0, total: 0, mean: 0 };
  }
  const total = samples.reduce((sum, value) => sum + value, 0);
  return {
    count: samples.length,
    p50: percentile(samples, 50),
    p99: percentile(samples, 99),
    max: Math.max(...samples),
    total,
    mean: total / samples.length,
  };
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export class BgpValidationError extends Error {
  constructor(message, code = 'VALIDATION_ERROR') {
    super(message);
    this.name = 'BgpValidationError';
    this.code = code;
  }
}
