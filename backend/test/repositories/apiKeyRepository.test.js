import { describe, it, expect, vi, beforeEach } from 'vitest';

const { queryMock, transactionMock, revokedUsageMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  transactionMock: vi.fn(),
  revokedUsageMock: vi.fn(),
}));

vi.mock('../../src/config/database.js', () => ({ query: queryMock, transaction: transactionMock }));
vi.mock('../../src/services/security/securityAlertService.js', () => ({
  recordRevokedKeyUsage: revokedUsageMock,
}));

import { findByKeyHash, rotateApiKey } from '../../src/repositories/jdbc/apiKeyRepository.js';

describe('API key status lookup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    revokedUsageMock.mockResolvedValue(undefined);
    transactionMock.mockImplementation((callback) => callback({ query: queryMock }));
  });

  it('returns revoked status so authentication can reject legacy key fallback', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [{ id: 'key-1', tenant_id: 'tenant-1', name: 'Compromised', revoked_at: new Date() }],
    });

    await expect(findByKeyHash('sha256-hash')).resolves.toEqual({ revoked: true });
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining('WHERE ak.key_hash = $1'), ['sha256-hash']);
    expect(revokedUsageMock).toHaveBeenCalledWith('tenant-1', {
      keyId: 'key-1',
      keyName: 'Compromised',
    });
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('returns an active tenant and asynchronously updates key usage', async () => {
    queryMock
      .mockResolvedValueOnce({
        rows: [{ id: 'key-2', tenant_id: 'tenant-2', name: 'Active', tenant_name: 'Workspace', revoked_at: null }],
      })
      .mockResolvedValueOnce({ rowCount: 1 });

    await expect(findByKeyHash('active-hash')).resolves.toMatchObject({
      id: 'key-2',
      tenantId: 'tenant-2',
      tenantName: 'Workspace',
      revoked: false,
    });
    expect(queryMock).toHaveBeenNthCalledWith(
      2,
      'UPDATE api_keys SET last_used_at = NOW() WHERE id = $1',
      ['key-2']
    );
  });

  it('returns null for an unknown API key hash', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    await expect(findByKeyHash('unknown-hash')).resolves.toBeNull();
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('revokes and creates a replacement inside one database transaction', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'old-key', tenant_id: 'tenant-1', name: 'Production', revoked_at: null }] })
      .mockResolvedValueOnce({ rowCount: 1 })
      .mockResolvedValueOnce({
        rows: [{ id: 'new-key', tenant_id: 'tenant-1', name: 'Production', key_prefix: 'whkey_', created_at: new Date() }],
      });

    await expect(rotateApiKey({
      keyId: 'old-key',
      tenantId: 'tenant-1',
      newKeyPrefix: 'whkey_',
      newKeyHash: 'replacement-hash',
    })).resolves.toMatchObject({ id: 'new-key', previousKeyId: 'old-key' });

    expect(transactionMock).toHaveBeenCalledOnce();
    expect(queryMock).toHaveBeenNthCalledWith(1, expect.stringContaining('FOR UPDATE'), ['old-key', 'tenant-1']);
    expect(queryMock).toHaveBeenNthCalledWith(2, expect.stringContaining('SET revoked_at = NOW()'), ['old-key', 'tenant-1']);
    expect(queryMock).toHaveBeenNthCalledWith(3, expect.stringContaining('INSERT INTO api_keys'), [
      'tenant-1', 'Production', 'whkey_', 'replacement-hash',
    ]);
  });

  it('does not insert a replacement when the existing key is already revoked', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [{ id: 'old-key', tenant_id: 'tenant-1', name: 'Production', revoked_at: new Date() }],
    });

    await expect(rotateApiKey({
      keyId: 'old-key', tenantId: 'tenant-1', newKeyPrefix: 'whkey_', newKeyHash: 'replacement-hash',
    })).rejects.toThrow('Cannot rotate an already revoked API key');
    expect(queryMock).toHaveBeenCalledOnce();
  });
});
