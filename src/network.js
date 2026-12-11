export class NetworkModel {
  constructor() {
    this.bfd = new Map();
    this.events = [];
  }

  handle(event) {
    if (event.type !== 'bfd.state') return;
    const state = event.state === 'up' ? 'up' : 'down';
    const previous = this.bfd.get(event.nextHop);
    this.bfd.set(event.nextHop, {
      nextHop: event.nextHop,
      state,
      changedAt: event.time,
      since: previous?.since ?? event.time,
    });
    this.events.push({ time: event.time, nextHop: event.nextHop, state });
  }

  isNextHopUp(nextHop) {
    const session = this.bfd.get(nextHop);
    return !session || session.state === 'up';
  }

  bfdState(nextHop) {
    return this.bfd.get(nextHop)?.state ?? 'unknown';
  }

  snapshot() {
    return Object.fromEntries([...this.bfd.entries()].map(([key, value]) => [key, { ...value }]));
  }
}
