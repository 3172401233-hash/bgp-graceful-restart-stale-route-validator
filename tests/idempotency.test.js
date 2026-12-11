import test from 'node:test';
import assert from 'node:assert/strict';
import { Cluster } from '../src/cluster.js';
import { buildSetupEvents, buildStablePrefixes } from '../src/scenario.js';
import { adjacencyKey, routeKeyOf } from '../src/util.js';

test('duplicate route updates are idempotent in Adj-RIB and watermark state', () => {
  const cluster = new Cluster({ mode: 'strict' });
  const events = buildSetupEvents(buildStablePrefixes(2));
  for (const event of events) cluster.dispatch(event);

  const routeEvent = events.find((event) => event.type === 'route.update' && event.target === 'rr-a');
  const rr = cluster.rr('rr-a');
  const key = routeKeyOf(routeEvent);
  const adjKey = adjacencyKey(routeEvent.sessionId, key);
  const watermarkKey = `${routeEvent.peerId}\u0000${key}`;
  const beforeSize = rr.adjRib.size;
  const watermarkSizeBefore = cluster.watermarks.size;
  const watermarkVersionBefore = cluster.watermarks.get(watermarkKey)?.version;

  cluster.dispatch(routeEvent);
  cluster.dispatch(routeEvent);

  assert.equal(rr.adjRib.size, beforeSize);
  assert.equal(rr.adjRib.get(adjKey).version, routeEvent.version);
  assert.equal(cluster.watermarks.size, watermarkSizeBefore);
  assert.equal(cluster.watermarks.get(watermarkKey)?.version, watermarkVersionBefore);
});

test('late old-generation withdrawal cannot delete the current new-generation route', () => {
  const cluster = new Cluster({ mode: 'strict' });
  const key = 'CUST-A\u0000vpn-ipv4\u000010.20.0.0/24';
  cluster.dispatch({ type: 'session.open', time: 0, target: 'rr-a', sessionId: 'new-session', peerId: 'peer', generation: 2 });
  cluster.dispatch({
    type: 'route.update',
    time: 1,
    target: 'rr-a',
    sessionId: 'new-session',
    peerId: 'peer',
    generation: 2,
    version: 12,
    vrf: 'CUST-A',
    prefix: '10.20.0.0/24',
    nextHop: '10.200.0.1',
  });
  cluster.dispatch({
    type: 'route.withdraw',
    time: 2,
    target: 'rr-a',
    sessionId: 'new-session',
    peerId: 'peer',
    generation: 1,
    version: 11,
    vrf: 'CUST-A',
    prefix: '10.20.0.0/24',
  });

  const route = cluster.rr('rr-a').adjRib.get(adjacencyKey('new-session', key));
  assert.ok(route);
  assert.equal(route.version, 12);
  assert.equal(route.nextHop, '10.200.0.1');
  assert.equal(cluster.rr('rr-a').counters.lateWithdrawalIgnored, 1);
  assert.equal(cluster.rr('rr-a').forwarding.get(key).ok, true);
});
