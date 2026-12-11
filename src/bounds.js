import { byteLength } from './util.js';

export class CapacityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CapacityError';
    this.code = 'MEMORY_BOUND_EXCEEDED';
  }
}

function estimateValueBytes(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return 0;
  const type = typeof value;
  if (type === 'string') return 24 + byteLength(value);
  if (type === 'number' || type === 'boolean') return 16;
  if (type === 'bigint') return 24;
  if (type === 'function') return 64;
  if (type === 'object') {
    if (seen.has(value)) return 0;
    seen.add(value);
    if (Array.isArray(value)) {
      return 32 + value.reduce((sum, item) => sum + estimateValueBytes(item, seen), 0);
    }
    if (value instanceof Map) {
      let bytes = 40;
      for (const [key, item] of value) {
        bytes += estimateValueBytes(key, seen) + estimateValueBytes(item, seen);
      }
      return bytes;
    }
    if (value instanceof Set) {
      let bytes = 40;
      for (const item of value) bytes += estimateValueBytes(item, seen);
      return bytes;
    }
    let bytes = 40;
    for (const [key, item] of Object.entries(value)) {
      bytes += estimateValueBytes(key, seen) + estimateValueBytes(item, seen);
    }
    return bytes;
  }
  return 0;
}

/**
 * Map with hard entry and estimated-byte caps. Every RR table in the model
 * uses this container so a runaway snapshot or retry queue cannot grow without
 * an explicit bound.
 */
export class BoundedMap {
  constructor({
    name = 'bounded-map',
    maxEntries = Number.POSITIVE_INFINITY,
    maxBytes = Number.POSITIVE_INFINITY,
    entryBytes = null,
  } = {}) {
    this.name = name;
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.entryBytes = entryBytes;
    this.map = new Map();
    this.estimatedBytes = 0;
    this.rejectedWrites = 0;
  }

  #sizeOf(key, value) {
    if (this.entryBytes) return this.entryBytes(key, value);
    return estimateValueBytes(key) + estimateValueBytes(value);
  }

  set(key, value) {
    const previous = this.map.get(key);
    const candidateBytes =
      this.estimatedBytes -
      (previous === undefined ? 0 : this.#sizeOf(key, previous)) +
      this.#sizeOf(key, value);
    const candidateEntries = this.map.size + (previous === undefined ? 1 : 0);

    if (candidateEntries > this.maxEntries || candidateBytes > this.maxBytes) {
      this.rejectedWrites += 1;
      throw new CapacityError(
        `${this.name}: bound exceeded (entries ${candidateEntries}/${this.maxEntries}, bytes ${candidateBytes}/${this.maxBytes})`,
      );
    }

    if (previous !== undefined) this.estimatedBytes -= this.#sizeOf(key, previous);
    this.map.set(key, value);
    this.estimatedBytes += this.#sizeOf(key, value);
    return value;
  }

  get(key) {
    return this.map.get(key);
  }

  has(key) {
    return this.map.has(key);
  }

  delete(key) {
    const previous = this.map.get(key);
    if (previous === undefined) return false;
    this.estimatedBytes -= this.#sizeOf(key, previous);
    return this.map.delete(key);
  }

  clear() {
    this.map.clear();
    this.estimatedBytes = 0;
  }

  get size() {
    return this.map.size;
  }

  keys() {
    return this.map.keys();
  }

  values() {
    return this.map.values();
  }

  entries() {
    return this.map.entries();
  }

  forEach(callback) {
    this.map.forEach(callback);
  }

  memory() {
    return {
      name: this.name,
      entries: this.map.size,
      maxEntries: this.maxEntries,
      estimatedBytes: this.estimatedBytes,
      maxBytes: this.maxBytes,
      rejectedWrites: this.rejectedWrites,
      withinEntries: this.map.size <= this.maxEntries,
      withinBytes: this.estimatedBytes <= this.maxBytes,
    };
  }
}

export function memoryReport(tables) {
  const reports = tables.map((table) => table.memory());
  return {
    tables: reports,
    entries: reports.reduce((sum, table) => sum + table.entries, 0),
    estimatedBytes: reports.reduce((sum, table) => sum + table.estimatedBytes, 0),
    withinLimits: reports.every((table) => table.withinEntries && table.withinBytes),
    rejectedWrites: reports.reduce((sum, table) => sum + table.rejectedWrites, 0),
  };
}
