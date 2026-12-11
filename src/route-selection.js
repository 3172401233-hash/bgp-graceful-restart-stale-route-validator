import { compareStrings, routeKeyOf } from './util.js';

export const DEFAULT_POLICY_NAME = 'rr-generation-guard';

export function normalizeRoute(input = {}, receivedAt = 0) {
  const vrf = input.vrf ?? 'CUST-A';
  const af = input.af ?? 'vpn-ipv4';
  const prefix = input.prefix ?? '0.0.0.0/0';
  return {
    key: input.key ?? routeKeyOf({ vrf, af, prefix }),
    vrf,
    af,
    prefix,
    peerId: input.peerId ?? 'unknown-peer',
    sessionId: input.sessionId ?? 'unknown-session',
    rrId: input.rrId ?? null,
    generation: input.generation ?? 1,
    version: input.version ?? 0,
    nextHop: input.nextHop ?? '0.0.0.0',
    originatorId: input.originatorId ?? input.peerId ?? 'unknown-originator',
    clusterList: Array.isArray(input.clusterList) ? [...input.clusterList] : [],
    localPref: input.localPref ?? 100,
    med: input.med ?? 0,
    asPath: Array.isArray(input.asPath) ? [...input.asPath] : [65000],
    igpCost: input.igpCost ?? 10,
    communities: Array.isArray(input.communities) ? [...input.communities] : [],
    source: input.source ?? 'external',
    snapshotId: input.snapshotId ?? null,
    receivedAt: input.receivedAt ?? receivedAt,
    lastUpdatedAt: receivedAt,
    state: 'received',
    eligible: false,
    rejectReason: null,
    superseded: false,
    grRetained: Boolean(input.grRetained),
    policyName: DEFAULT_POLICY_NAME,
    policyDecision: 'accept',
    adjKey: null,
  };
}

export function evaluatePolicy(route) {
  if (route.communities.includes('DENY-ROUTE')) {
    return { name: 'rr-import-policy', decision: 'deny', reason: 'deny-community' };
  }
  return {
    name: DEFAULT_POLICY_NAME,
    decision: 'accept',
    reason: 'generation-and-loop-guarded',
  };
}

/**
 * Deterministic BGP-ish preference. Tie-breakers after the normal path
 * attributes make the model reproducible; they are not used to combine paths.
 */
export function compareRoutePreference(left, right) {
  if (left.localPref !== right.localPref) return right.localPref - left.localPref;
  if (left.asPath.length !== right.asPath.length) {
    return left.asPath.length - right.asPath.length;
  }
  if (left.med !== right.med) return left.med - right.med;
  const sourceRank = (route) => (route.source === 'external' ? 0 : 1);
  if (sourceRank(left) !== sourceRank(right)) return sourceRank(left) - sourceRank(right);
  if (left.igpCost !== right.igpCost) return left.igpCost - right.igpCost;
  return (
    compareStrings(left.nextHop, right.nextHop) ||
    compareStrings(left.peerId, right.peerId) ||
    compareStrings(left.sessionId, right.sessionId) ||
    compareStrings(left.adjKey ?? '', right.adjKey ?? '')
  );
}

/** Paths may share a multipath group only when their routing-generation cohort matches. */
export function sameMultipathMetrics(left, right) {
  return (
    left.generation === right.generation &&
    left.localPref === right.localPref &&
    left.asPath.length === right.asPath.length &&
    left.med === right.med &&
    left.source === right.source &&
    left.igpCost === right.igpCost
  );
}

export function clusterListViolation(route, reflector) {
  const list = route.clusterList ?? [];
  if (new Set(list).size !== list.length) return 'duplicate_cluster_id';
  if (route.originatorId && route.originatorId === reflector.routerId) {
    return 'originator_loop';
  }
  if (route.source === 'reflection' && list.includes(reflector.clusterId)) {
    return 'cluster_list_self';
  }
  return null;
}

export function forwardingSignature(intent) {
  if (!intent || intent.ok === false) {
    return `down:${intent?.reason ?? 'missing'}`;
  }
  const nextHops = [...intent.nextHops].sort();
  return `g${intent.generation}:n${nextHops.join(',')}:p${intent.pathCount}`;
}

export function stableRouteSignature(route) {
  return [
    route.key,
    route.generation,
    route.version,
    route.nextHop,
    route.localPref,
    route.asPath.length,
    route.med,
    route.igpCost,
  ].join('|');
}
