/**
 * Event domain model.
 * Immutable POJO representing an event.
 */

import crypto from 'crypto';

export function createEvent(data = {}) {
  return Object.freeze({
    id: data.id || crypto.randomUUID(),
    tenantId: data.tenantId,
    payloadJson: data.payloadJson,
    idempotencyKey: data.idempotencyKey,
    createdAt: data.createdAt || new Date().toISOString(),
  });
}

export default { createEvent };
