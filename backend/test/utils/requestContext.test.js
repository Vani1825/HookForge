import { describe, expect, it, vi } from 'vitest';
import { requestContext, requestIdMiddleware } from '../../src/utils/requestContext.js';

function runMiddleware(header) {
  const req = { get: vi.fn().mockReturnValue(header) };
  const res = { setHeader: vi.fn() };
  let store;
  requestIdMiddleware(req, res, () => { store = requestContext.getStore(); });
  return { req, res, store };
}

describe('request ID correlation', () => {
  it('accepts a bounded safe caller request ID and exposes it in async context', () => {
    const { req, res, store } = runMiddleware('client:request-123');
    expect(req.id).toBe('client:request-123');
    expect(res.setHeader).toHaveBeenCalledWith('X-Request-ID', req.id);
    expect(store).toEqual({ requestId: req.id });
  });

  it('replaces invalid caller IDs with a generated UUID', () => {
    const { req, res } = runMiddleware('bad id\r\nheader');
    expect(req.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(res.setHeader).toHaveBeenCalledWith('X-Request-ID', req.id);
  });
});
