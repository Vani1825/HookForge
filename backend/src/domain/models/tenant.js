/**
 * Tenant domain model.
 * Immutable POJO representing a tenant.
 */

import crypto from 'crypto';

export function createTenant(data = {}) {
  return Object.freeze({
    id: data.id || crypto.randomUUID(),
    name: data.name,
  });
}

export default { createTenant };
