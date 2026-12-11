class MinHeap {
  constructor() {
    this.items = [];
  }

  push(event) {
    const items = this.items;
    items.push(event);
    let index = items.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.less(items[index], items[parent])) {
        [items[index], items[parent]] = [items[parent], items[index]];
        index = parent;
      } else {
        break;
      }
    }
  }

  pop() {
    const items = this.items;
    if (items.length === 0) return undefined;
    const root = items[0];
    const last = items.pop();
    if (items.length > 0) {
      items[0] = last;
      let index = 0;
      const length = items.length;
      while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < length && this.less(items[left], items[smallest])) smallest = left;
        if (right < length && this.less(items[right], items[smallest])) smallest = right;
        if (smallest === index) break;
        [items[index], items[smallest]] = [items[smallest], items[index]];
        index = smallest;
      }
    }
    return root;
  }

  get size() {
    return this.items.length;
  }

  less(left, right) {
    return (
      left.time < right.time ||
      (left.time === right.time &&
        (left.priority < right.priority ||
          (left.priority === right.priority && left.id < right.id)))
    );
  }
}

export class SimClock {
  constructor() {
    this.now = 0;
    this.sequence = 0;
    this.heap = new MinHeap();
    this.processed = 0;
  }

  scheduleAt(time, type, payload = {}, options = {}) {
    if (!Number.isFinite(time) || time < this.now) {
      throw new Error(`cannot schedule ${type} at ${time} before clock ${this.now}`);
    }
    const event = {
      id: ++this.sequence,
      time,
      type,
      payload,
      priority: options.priority ?? 0,
    };
    this.heap.push(event);
    return event.id;
  }

  schedule(delayMs, type, payload = {}, options = {}) {
    return this.scheduleAt(this.now + delayMs, type, payload, options);
  }

  pending() {
    return this.heap.size;
  }

  run(handler, { until = Number.POSITIVE_INFINITY, maxEvents = Number.MAX_SAFE_INTEGER } = {}) {
    let processed = 0;
    while (this.heap.size > 0 && this.heap.items[0].time <= until && processed < maxEvents) {
      const event = this.heap.pop();
      this.now = event.time;
      this.processed += 1;
      processed += 1;
      handler(event);
    }
    return processed;
  }
}
