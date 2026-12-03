import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export const requestContext = new AsyncLocalStorage();

export function requestIdMiddleware(req, res, next) {
  const supplied = req.get?.('x-request-id');
  const requestId = typeof supplied === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(supplied)
    ? supplied
    : randomUUID();
  req.id = requestId;
  res.setHeader('X-Request-ID', requestId);
  requestContext.run({ requestId }, next);
}
