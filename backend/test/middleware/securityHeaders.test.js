import { describe, it, expect, vi, afterEach } from 'vitest';
import { securityHeaders } from '../../src/middleware/securityHeaders.js';
import config from '../../src/config/index.js';

describe('securityHeaders middleware', () => {
  const originalNodeEnv = config.nodeEnv;

  afterEach(() => {
    config.nodeEnv = originalNodeEnv;
  });

  it('sets baseline browser protections and a restrictive API CSP', () => {
    config.nodeEnv = 'development';
    const headers = {};
    const res = { setHeader: vi.fn((name, value) => { headers[name] = value; }) };
    const next = vi.fn();

    securityHeaders({}, res, next);

    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['Referrer-Policy']).toBe('no-referrer');
    expect(headers['Content-Security-Policy']).toContain("default-src 'none'");
    expect(headers['Strict-Transport-Security']).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });

  it('enables HSTS in production', () => {
    config.nodeEnv = 'production';
    const headers = {};
    const res = { setHeader: vi.fn((name, value) => { headers[name] = value; }) };

    securityHeaders({}, res, vi.fn());

    expect(headers['Strict-Transport-Security']).toBe('max-age=31536000');
  });
});
