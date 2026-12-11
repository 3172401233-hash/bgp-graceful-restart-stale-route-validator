import { DEFAULT_LIMITS } from './config.js';

export function evaluatePerformanceBudgets(baselineSummary, incidentSummary, limits = DEFAULT_LIMITS) {
  const baseline = baselineSummary.latencyNs;
  const incident = incidentSummary.latencyNs;
  const baselineCapacity = baseline.mean === 0 ? 0 : 1_000_000_000 / baseline.mean;
  const incidentCapacity = incident.mean === 0 ? 0 : 1_000_000_000 / incident.mean;
  const throughputRatio = baselineCapacity === 0 ? 1 : incidentCapacity / baselineCapacity;
  const p99IncreaseRatio = baseline.p99 === 0 ? 0 : (incident.p99 - baseline.p99) / baseline.p99;

  return {
    baseline: {
      packets: baselineSummary.packets,
      p50Ns: baseline.p50,
      p99Ns: baseline.p99,
      meanNs: Number(baseline.mean.toFixed(2)),
      throughputOpsPerSecond: Math.round(baselineCapacity),
    },
    incident: {
      packets: incidentSummary.packets,
      p50Ns: incident.p50,
      p99Ns: incident.p99,
      meanNs: Number(incident.mean.toFixed(2)),
      throughputOpsPerSecond: Math.round(incidentCapacity),
      lossRate: incidentSummary.lossRate,
    },
    throughputRatio: Number(throughputRatio.toFixed(6)),
    p99IncreaseRatio: Number(p99IncreaseRatio.toFixed(6)),
    meetsThroughput: throughputRatio >= limits.minThroughputRatio,
    meetsP99: p99IncreaseRatio <= limits.maxP99IncreaseRatio,
    meetsLoss: incidentSummary.lossRate <= limits.maxLossRate,
  };
}

export function formatPerformance(performance) {
  return [
    `throughput ratio ${(performance.throughputRatio * 100).toFixed(2)}% (>= ${DEFAULT_LIMITS.minThroughputRatio * 100}%)`,
    `P99 change ${(performance.p99IncreaseRatio * 100).toFixed(2)}% (<= ${DEFAULT_LIMITS.maxP99IncreaseRatio * 100}%)`,
    `loss ${(performance.incident.lossRate * 100).toFixed(4)}% (<= ${DEFAULT_LIMITS.maxLossRate * 100}%)`,
  ].join('; ');
}
