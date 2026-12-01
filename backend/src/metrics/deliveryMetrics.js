/**
 * Delivery metrics hook.
 *
 * Provides thin helper functions called from the existing Phase 3 dispatcher
 * and outcome handler to record Prometheus delivery counters and histograms.
 * This is ADDITIVE: existing JSON metrics routes, services and repositories
 * are completely unchanged.
 *
 * Functions exported here are designed to be no-ops when the registry has
 * been cleared (e.g., in isolated unit tests).
 *
 * Metric names recorded:
 *   hookforge_webhook_deliveries_total          (counter, label: outcome)
 *   hookforge_webhook_delivery_attempts_total   (counter, labels: status_class, outcome)
 *   hookforge_webhook_delivery_duration_seconds (histogram, label: outcome)
 */

import {
  webhookDeliveriesTotal,
  webhookDeliveryAttemptsTotal,
  webhookDeliveryDurationSeconds,
  normaliseStatusClass,
} from '../metrics/prometheus.js';

/**
 * Record a completed terminal webhook delivery.
 * Call this once per delivery when it reaches a terminal state
 * (SUCCESS or DEAD / exhausted retries).
 *
 * @param {'SUCCESS'|'DEAD'|string} outcome
 */
export function recordDeliveryOutcome(outcome) {
  try {
    const label = outcome || 'unknown';
    webhookDeliveriesTotal.inc({ outcome: label });
  } catch {
    // Never let metrics errors crash the delivery pipeline
  }
}

/**
 * Record a single webhook delivery attempt, including its HTTP status and
 * round-trip latency.
 *
 * @param {Object} params
 * @param {number|null} params.statusCode   HTTP status code (null for timeout/error)
 * @param {'SUCCESS'|'RETRY'|'DEAD'|string} params.outcome  Outcome classification
 * @param {number}  params.latencyMs        Round-trip latency in milliseconds
 */
export function recordDeliveryAttempt({ statusCode, outcome, latencyMs }) {
  try {
    const statusClass = normaliseStatusClass(statusCode);
    const outcomeLabel = outcome || 'unknown';

    webhookDeliveryAttemptsTotal.inc({
      status_class: statusClass,
      outcome: outcomeLabel,
    });

    const latencySec = (latencyMs ?? 0) / 1000;
    webhookDeliveryDurationSeconds.observe({ outcome: outcomeLabel }, latencySec);
  } catch {
    // Never let metrics errors crash the delivery pipeline
  }
}

export default { recordDeliveryOutcome, recordDeliveryAttempt };
