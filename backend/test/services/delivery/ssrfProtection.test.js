/**
 * Comprehensive SSRF Protection, DNS Rebinding, Redirect Safety, and Public URL Tests.
 * Covers trailing-dot FQDNs, IPv6 tunneling/NAT64/deprecated IPv4-compatible ranges,
 * obfuscated IP formats, multi-record DNS resolution, connection pinning, redirect SSRF chains,
 * and ensures legitimate public domain and IP literal webhook URLs pass cleanly.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'node:http';
import https from 'node:https';
import EventEmitter from 'node:events';
import request from 'supertest';
import express from 'express';
import {
  validateUrl,
  validateAndResolveUrl,
} from '../../../src/utils/ssrf.js';
import { send } from '../../../src/services/delivery/httpWebhookSender.js';
import endpointsRouter from '../../../src/routes/endpoints.js';

vi.mock('../../../src/middleware/auth.js', () => ({
  apiKeyAuth: (req, _res, next) => {
    req.tenantId = '123e4567-e89b-12d3-a456-426614174000';
    next();
  },
  TENANT_ID_ATTRIBUTE: 'tenantId',
}));

vi.mock('../../../src/repositories/jdbc/endpointRepository.js', () => ({
  default: {
    insert: vi.fn(async (tenantId, url, secret, rateLimitRps) => ({
      id: '987e6543-e89b-12d3-a456-426614174999',
      tenantId,
      url,
      secret,
      active: true,
      rateLimitRps,
      circuitState: 'CLOSED',
      consecutiveFailures: 0,
      createdAt: new Date().toISOString(),
    })),
    findByIdAndTenant: vi.fn(async (id, tenantId) => ({
      id,
      tenantId,
      url: 'https://hooks.example.com/events',
      secret: 'whsec_test123',
      active: true,
      rateLimitRps: 10,
      circuitState: 'CLOSED',
      consecutiveFailures: 0,
      createdAt: new Date().toISOString(),
    })),
    update: vi.fn(async (updates) => ({
      ...updates,
      createdAt: new Date().toISOString(),
    })),
    findAllByTenant: vi.fn(async () => []),
  },
}));

describe('SSRF Protection, DNS Rebinding & Redirect Security', () => {
  let activeServers = [];

  function startServer(handler) {
    return new Promise((resolve, reject) => {
      const server = http.createServer(handler);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        activeServers.push(server);
        resolve({ server, port: address.port, address: '127.0.0.1' });
      });
      server.on('error', reject);
    });
  }

  afterEach(async () => {
    for (const server of activeServers) {
      await new Promise((res) => server.close(res));
    }
    activeServers = [];
    vi.restoreAllMocks();
  });

  describe('Blocked SSRF Hostnames, IPs, and Tunneling Vectors', () => {
    it('blocks localhost, trailing-dot FQDN bypasses, and internal hostnames', async () => {
      const blockedUrls = [
        'http://localhost/webhook',
        'http://localhost./webhook',
        'http://sub.localhost./webhook',
        'http://localhost.localdomain/webhook',
        'http://ip6-localhost/webhook',
        'http://ip6-loopback/webhook',
        'https://service.local/hook',
        'https://service.local./hook',
        'https://billing.internal/hook',
        'https://billing.internal./hook',
        'https://api.cluster.local/hook',
        'https://db.svc.cluster.local/hook',
        'http://kubernetes.default.svc/api',
        'http://wpad/wpad.dat',
        'http://hidden.onion/webhook',
      ];

      for (const url of blockedUrls) {
        await expect(validateUrl(url)).rejects.toThrow(/blocked/i);
      }
    });

    it('blocks cloud metadata endpoints unconditionally (even with allowLocal)', async () => {
      const metadataUrls = [
        'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
        'http://metadata.google.internal/computeMetadata/v1/',
        'http://metadata.google.internal./computeMetadata/v1/',
        'http://metadata.goog/computeMetadata/v1/',
        'http://metadata.azure.internal/metadata/instance',
        'http://instance-data/latest/meta-data/',
        'http://[fd00:ec2::254]/latest/meta-data/',
        'http://[::ffff:169.254.169.254]/latest/meta-data/',
        'http://[::169.254.169.254]/latest/meta-data/',
        'http://[64:ff9b::169.254.169.254]/latest/meta-data/',
      ];

      for (const url of metadataUrls) {
        await expect(validateUrl(url, { allowLocal: true })).rejects.toThrow(
          /blocked/i
        );
      }
    });

    it('blocks private IPv4 ranges, link-local, CGNAT, and obfuscated IP forms', async () => {
      const blockedUrls = [
        'http://10.0.0.1/hook',
        'http://172.16.0.1/hook',
        'http://172.31.255.254/hook',
        'http://192.168.0.1/hook',
        'http://100.64.0.1/hook',
        'http://169.254.10.20/hook',
        'http://0.0.0.0/hook',
        'http://0x7f000001/hook',
        'http://2130706433/hook',
        'http://0177.0.0.1/hook',
        'http://0x7f.0.0.1/hook',
        'http://127.1/hook',
      ];

      for (const url of blockedUrls) {
        await expect(validateUrl(url)).rejects.toThrow(
          /blocked|Obfuscated IP/i
        );
      }
    });

    it('blocks deprecated IPv4-compatible IPv6, NAT64, Teredo, and reserved IPv6 ranges', async () => {
      const blockedV6Urls = [
        'http://[::127.0.0.1]/hook',
        'http://[::10.0.0.1]/hook',
        'http://[64:ff9b::127.0.0.1]/hook',
        'http://[64:ff9b::10.0.0.1]/hook',
        'http://[64:ff9b:1::1]/hook',
        'http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/hook',
        'http://[100::1]/hook',
        'http://[fe80::1]/hook',
        'http://[fc00::1]/hook',
      ];

      for (const url of blockedV6Urls) {
        await expect(validateUrl(url)).rejects.toThrow(/blocked/i);
      }
    });
  });

  describe('DNS Resolution & DNS Rebinding Protection', () => {
    it('blocks hostnames returning mixed public + private DNS records', async () => {
      const dnsLookup = async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '172.16.10.5', family: 4 },
      ];

      await expect(
        validateUrl('https://dual-dns.example.com/webhook', { dnsLookup })
      ).rejects.toThrow(/private or reserved/i);
    });

    it('prevents DNS rebinding by pinning the socket to the first validated IP', async () => {
      let lookupCalls = 0;
      let serverReceivedHost = null;

      const { port } = await startServer((req, res) => {
        serverReceivedHost = req.headers.host;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });

      const dnsLookup = async () => {
        lookupCalls += 1;
        if (lookupCalls > 1) {
          // Simulated DNS rebinding flip after first resolution
          return [{ address: '169.254.169.254', family: 4 }];
        }
        return [{ address: '127.0.0.1', family: 4 }];
      };

      const result = await send(
        `http://rebinding-attack.example:${port}/webhook`,
        '{"event":"test"}',
        {},
        3000,
        { allowLocal: true, dnsLookup }
      );

      expect(lookupCalls).toBe(1);
      expect(result.statusCode).toBe(200);
      expect(result.error).toBeNull();
      expect(serverReceivedHost).toBe(`rebinding-attack.example:${port}`);
    });
  });

  describe('Redirect SSRF Protection', () => {
    it('blocks redirects targeting private domains resolved via DNS', async () => {
      const { port } = await startServer((_req, res) => {
        res.writeHead(302, { Location: 'http://rebound-hop.example/admin' });
        res.end();
      });

      const dnsLookup = async (host) => {
        if (host === 'rebound-hop.example') {
          return [{ address: '10.20.30.40', family: 4 }];
        }
        return [{ address: '127.0.0.1', family: 4 }];
      };

      const result = await send(
        `http://initial-hop.example:${port}/webhook`,
        '{}',
        {},
        3000,
        { allowLocal: true, dnsLookup }
      );

      expect(result.statusCode).toBeNull();
      expect(result.error).toContain('Blocked by SSRF protection');
      expect(result.error).toContain('private or reserved');
    });

    it('blocks HTTPS to HTTP downgrade redirects', async () => {
      const httpsSpy = vi.spyOn(https, 'request').mockImplementation((_opts, cb) => {
        const req = new EventEmitter();
        req.write = vi.fn();
        req.destroy = vi.fn();
        req.end = vi.fn(() => {
          process.nextTick(() => {
            const res = new EventEmitter();
            res.statusCode = 307;
            res.headers = { location: 'http://downgraded.example.com/hook' };
            cb(res);
            res.emit('end');
          });
        });
        return req;
      });

      const result = await send(
        'https://secure.example.com/hook',
        '{"hello":"world"}',
        { 'X-Webhook-Signature': 't=123,v1=abc' },
        3000,
        { dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }] }
      );

      httpsSpy.mockRestore();
      expect(result.statusCode).toBeNull();
      expect(result.error).toContain('Insecure redirect downgrade from HTTPS to HTTP');
    });

    it('strips X-Webhook-Signature and X-Webhook-Secret on cross-origin redirect', async () => {
      let hop2Headers = null;

      const { port: port2 } = await startServer((req, res) => {
        hop2Headers = req.headers;
        res.writeHead(200);
        res.end('ok');
      });

      const { port: port1 } = await startServer((_req, res) => {
        res.writeHead(307, { Location: `http://hop2.example:${port2}/dest` });
        res.end();
      });

      const result = await send(
        `http://hop1.example:${port1}/start`,
        '{"ok":true}',
        {
          'X-Webhook-Signature': 't=100,v1=deadbeef',
          'X-Webhook-Secret': 'whsec_leak',
          Authorization: 'Bearer secret',
          'X-Trace-Id': 'trace-123',
        },
        3000,
        {
          allowLocal: true,
          dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
        }
      );

      expect(result.statusCode).toBe(200);
      expect(hop2Headers['x-trace-id']).toBe('trace-123');
      expect(hop2Headers['x-webhook-signature']).toBeUndefined();
      expect(hop2Headers['x-webhook-secret']).toBeUndefined();
      expect(hop2Headers.authorization).toBeUndefined();
    });
  });

  describe('Legitimate Public Destinations Compatibility', () => {
    it('allows valid public domain and public IPv4/IPv6 URLs', async () => {
      const publicDnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];

      const validUrls = [
        'https://hooks.stripe.com/webhooks/acct_123',
        'https://api.partner-service.io:8443/v2/webhooks?source=hookforge',
        'http://webhooks.example.org/events',
        'https://93.184.216.34/webhook',
        'https://[2606:2800:220:1:248:1893:25c8:1946]/webhook',
      ];

      for (const url of validUrls) {
        const res = await validateAndResolveUrl(url, { dnsLookup: publicDnsLookup });
        expect(res.pinnedAddress).toBeTruthy();
      }
    });

    it('accepts valid public IP literals and public domains on POST and PATCH /endpoints', async () => {
      const dns = (await import('dns')).default;
      vi.spyOn(dns.promises, 'lookup').mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
      ]);

      const app = express();
      app.use(express.json());
      app.use('/endpoints', endpointsRouter);

      // Public domain create
      await request(app)
        .post('/endpoints')
        .send({ url: 'https://hooks.example.com/events' })
        .expect(201);

      // Public IPv4 literal PATCH (previously blocked by validator.isURL default require_tld)
      await request(app)
        .patch('/endpoints/987e6543-e89b-12d3-a456-426614174999')
        .send({ url: 'https://93.184.216.34/webhook' })
        .expect(200);

      // SSRF blocked on POST and PATCH
      await request(app)
        .post('/endpoints')
        .send({ url: 'http://169.254.169.254/latest/meta-data/' })
        .expect(400);

      await request(app)
        .patch('/endpoints/987e6543-e89b-12d3-a456-426614174999')
        .send({ url: 'http://localhost./internal' })
        .expect(400);
    });
  });
});
