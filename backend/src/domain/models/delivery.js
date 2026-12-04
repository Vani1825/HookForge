/**
 * Delivery domain model.
 * Immutable POJO representing a delivery.
 */

import crypto from 'crypto';
import { deliveryState } from '../deliveryState.js';

export function createDelivery(data = {}) {
  return Object.freeze({
    id: data.id || crypto.randomUUID(),
    eventId: data.eventId,
    endpointId: data.endpointId,
    endpointUrl: data.endpointUrl || null,
    lastStatusCode: data.lastStatusCode !== undefined ? data.lastStatusCode : null,
    seq: data.seq,
    state: data.state ? deliveryState.fromString(data.state) : deliveryState.PENDING,
    attemptCount: data.attemptCount !== undefined ? data.attemptCount : 0,
    scheduledAt: data.scheduledAt || null,
    nextAttemptAt: data.nextAttemptAt || new Date().toISOString(),
    leaseUntil: data.leaseUntil || null,
    lastError: data.lastError || null,
    createdAt: data.createdAt || new Date().toISOString(),
    updatedAt: data.updatedAt || new Date().toISOString(),
  });
}

export default { createDelivery };
