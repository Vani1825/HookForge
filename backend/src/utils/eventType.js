/**
 * Shared helper to safely extract an event type identifier from a webhook event payload.
 */
export function extractEventType(payload) {
  if (!payload) return null;

  let parsed = payload;
  if (typeof payload === 'string') {
    try {
      parsed = JSON.parse(payload);
    } catch {
      return null;
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const candidate =
    parsed.event_type ??
    parsed.eventType ??
    parsed.type ??
    parsed.event ??
    null;

  if (typeof candidate !== 'string') {
    return null;
  }

  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export default { extractEventType };
