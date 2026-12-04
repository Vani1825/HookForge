import { sanitizeErrorMessage, sanitizeUrl } from '../../utils/redaction.js';

function resolveDeliveryStateString(state) {
  if (!state) return 'UNKNOWN';
  return typeof state === 'string' ? state : state.toString();
}

/**
 * Build chronological, sanitized structured diagnostic logs from real delivery
 * lifecycle timestamps, retry metadata, diagnostics, and attempt history.
 *
 * @param {Object} detailedDelivery - Detailed delivery object formatted by deliveryService
 * @returns {Array<Object>} Chronological sanitized log entries
 */
export function buildDeliveryLogs(detailedDelivery) {
  if (!detailedDelivery || typeof detailedDelivery !== 'object') {
    return [];
  }

  const state = resolveDeliveryStateString(detailedDelivery.state || detailedDelivery.lifecycle?.state);
  const lifecycle = detailedDelivery.lifecycle || {};
  const diagnostics = detailedDelivery.diagnostics || {};
  const retry = detailedDelivery.retry || {};
  const attempts = Array.isArray(detailedDelivery.attempts) ? detailedDelivery.attempts : [];

  const createdAt =
    detailedDelivery.createdAt ||
    detailedDelivery.created_at ||
    lifecycle.createdAt ||
    lifecycle.created_at ||
    new Date().toISOString();

  const updatedAt =
    detailedDelivery.updatedAt ||
    detailedDelivery.updated_at ||
    lifecycle.updatedAt ||
    lifecycle.updated_at ||
    createdAt;

  const scheduledAt =
    detailedDelivery.scheduledAt ||
    detailedDelivery.scheduled_at ||
    lifecycle.scheduledAt ||
    lifecycle.scheduled_at ||
    null;

  const nextAttemptAt =
    detailedDelivery.nextAttemptAt ||
    detailedDelivery.next_attempt_at ||
    lifecycle.nextAttemptAt ||
    lifecycle.next_attempt_at ||
    retry.nextAttemptAt ||
    retry.next_attempt_at ||
    null;

  const endpointUrlRaw =
    detailedDelivery.endpointUrl ||
    detailedDelivery.endpoint_url ||
    detailedDelivery.endpoint?.url ||
    detailedDelivery.request?.url ||
    null;
  const sanitizedEndpointUrl = endpointUrlRaw ? sanitizeUrl(endpointUrlRaw) : null;
  const endpointTarget =
    sanitizedEndpointUrl || detailedDelivery.endpointId || detailedDelivery.endpoint_id || 'configured endpoint';

  const attemptCount =
    Number(
      detailedDelivery.attemptCount ??
        detailedDelivery.attempt_count ??
        retry.attemptCount ??
        retry.attempt_count ??
        attempts.length
    ) || 0;

  const logs = [];

  if (scheduledAt) {
    logs.push({
      timestamp: createdAt,
      level: 'INFO',
      event: 'DELIVERY_SCHEDULED',
      message: `Delivery scheduled for ${scheduledAt} to ${endpointTarget}`,
    });
  }

  const initialStateLabel = scheduledAt ? 'SCHEDULED' : attempts.length > 0 ? 'PENDING' : state;
  logs.push({
    timestamp: createdAt,
    level: 'INFO',
    event: 'DELIVERY_CREATED',
    message: `Delivery created for ${endpointTarget}${detailedDelivery.seq !== undefined ? ` (seq #${detailedDelivery.seq})` : ''} in state ${initialStateLabel}`,
  });

  const sortedAttempts = [...attempts].sort((a, b) => {
    const numA = Number(a.attemptNo ?? a.attempt_no ?? a.attemptNumber ?? 0);
    const numB = Number(b.attemptNo ?? b.attempt_no ?? b.attemptNumber ?? 0);
    if (numA !== numB) return numA - numB;
    const tA = new Date(a.startedAt || a.started_at || a.attemptedAt || createdAt).getTime();
    const tB = new Date(b.startedAt || b.started_at || b.attemptedAt || createdAt).getTime();
    return tA - tB;
  });

  for (const att of sortedAttempts) {
    const attemptNo = Number(att.attemptNo ?? att.attempt_no ?? att.attemptNumber ?? 1);
    const statusCode = att.statusCode ?? att.status_code ?? null;
    const latencyMs = Number(att.latencyMs ?? att.latency_ms ?? att.durationMs ?? 0) || 0;
    const timestamp = att.startedAt || att.started_at || att.attemptedAt || createdAt;
    const sanitizedError = sanitizeErrorMessage(att.error ?? att.errorMessage ?? null);
    const isSuccess = statusCode !== null && statusCode >= 200 && statusCode < 300;

    const summary =
      statusCode !== null
        ? `HTTP ${statusCode}${sanitizedError ? ` (${sanitizedError})` : ''}`
        : sanitizedError || 'Request failed without HTTP status';

    logs.push({
      timestamp,
      level: isSuccess ? 'INFO' : 'ERROR',
      event: isSuccess ? 'DISPATCH_ATTEMPT_SUCCEEDED' : 'DISPATCH_ATTEMPT_FAILED',
      message: `Attempt #${attemptNo} ${isSuccess ? 'succeeded' : 'failed'} with ${summary} (${latencyMs}ms)`,
      attemptNumber: attemptNo,
      attempt_no: attemptNo,
      statusCode,
      status_code: statusCode,
      latencyMs,
      latency_ms: latencyMs,
    });
  }

  const lastAttemptTs =
    sortedAttempts.length > 0
      ? sortedAttempts[sortedAttempts.length - 1].startedAt ||
        sortedAttempts[sortedAttempts.length - 1].started_at ||
        sortedAttempts[sortedAttempts.length - 1].attemptedAt ||
        updatedAt
      : updatedAt;

  const terminalTs =
    new Date(updatedAt).getTime() >= new Date(lastAttemptTs).getTime() ? updatedAt : lastAttemptTs;

  const sanitizedLastError = sanitizeErrorMessage(
    diagnostics.lastError ?? diagnostics.last_error ?? detailedDelivery.lastError ?? detailedDelivery.last_error ?? null
  );

  if (state === 'RETRYING') {
    logs.push({
      timestamp: terminalTs,
      level: 'WARN',
      event: 'RETRY_SCHEDULED',
      message: `Retry scheduled${nextAttemptAt ? ` for ${nextAttemptAt}` : ''}${sanitizedLastError ? ` after error: ${sanitizedLastError}` : ''}`,
    });
  } else if (state === 'SUCCEEDED') {
    logs.push({
      timestamp: terminalTs,
      level: 'INFO',
      event: 'DELIVERY_SUCCEEDED',
      message: `Delivery completed successfully after ${attemptCount} attempt${attemptCount === 1 ? '' : 's'}`,
    });
  } else if (state === 'DEAD') {
    logs.push({
      timestamp: terminalTs,
      level: 'ERROR',
      event: 'DELIVERY_DEAD',
      message: `Delivery moved to Dead Letter Queue after ${attemptCount} attempt${attemptCount === 1 ? '' : 's'}${sanitizedLastError ? `: ${sanitizedLastError}` : ''}`,
    });
  } else if (state === 'CANCELLED') {
    logs.push({
      timestamp: terminalTs,
      level: 'WARN',
      event: 'DELIVERY_CANCELLED',
      message: 'Delivery cancelled prior to dispatch completion',
    });
  }

  return logs;
}

export default { buildDeliveryLogs };
