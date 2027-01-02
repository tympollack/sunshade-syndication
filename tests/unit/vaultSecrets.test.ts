import { describe, expect, it, vi } from 'vitest';
import type { ChannelDispatchJob } from '@digitalcanopy/syndication-core';
import {
  applyVaultTokensToCredentials,
  readChannelSecrets,
  upsertChannelSecrets,
  type SyndicationDbClient,
} from '../../apps/syndication-worker/src/lib/supabase.js';
import {
  processDispatchBatch,
  type QueueMessageHandle,
} from '../../apps/syndication-worker/src/workers/dispatchWorker.js';
import {
  handleTokenRefreshCron,
  type FetchFunction,
} from '../../apps/syndication-worker/src/workers/tokenRefreshWorker.js';
import { createSuccessMockAdapter } from '../fixtures/mock-adapters.js';

function createMessage(job: ChannelDispatchJob): QueueMessageHandle<ChannelDispatchJob> & {
  acked: boolean;
  retried: boolean;
} {
  return {
    body: job,
    acked: false,
    retried: false,
    ack() {
      this.acked = true;
    },
    retry() {
      this.retried = true;
    },
  };
}

describe('Supabase Vault channel secrets integration', () => {
  it('merges Vault tokens into platform-specific credential shapes', () => {
    expect(
      applyVaultTokensToCredentials('bluesky', { service: 'https://bsky.social' }, 'at-1', 'rt-1'),
    ).toEqual({
      service: 'https://bsky.social',
      accessToken: 'at-1',
      accessJwt: 'at-1',
      refreshToken: 'rt-1',
      refreshJwt: 'rt-1',
    });

    expect(applyVaultTokensToCredentials('x', {}, 'x-at', 'x-rt')).toEqual({
      accessToken: 'x-at',
      bearerToken: 'x-at',
      refreshToken: 'x-rt',
    });

    expect(applyVaultTokensToCredentials('meta', { pageId: '123' }, 'm-at')).toEqual({
      pageId: '123',
      accessToken: 'm-at',
      pageAccessToken: 'm-at',
      userAccessToken: 'm-at',
    });
  });

  it('calls read_channel_secrets and upsert_channel_secrets RPCs with strict error checks', async () => {
    const rpc = vi.fn().mockImplementation(async (name: string) => {
      if (name === 'read_channel_secrets') {
        return {
          data: [
            {
              connection_id: 'conn-1',
              tenant_id: 'tenant-1',
              platform: 'linkedin',
              account_handle: 'sunshade',
              status: 'active',
              token_expires_at: '2027-02-01T00:00:00.000Z',
              access_token: 'vault-access',
              refresh_token: 'vault-refresh',
              access_token_secret_id: 'sec-a',
              refresh_token_secret_id: 'sec-r',
            },
          ],
          error: null,
        };
      }
      return {
        data: {
          updated: true,
          connection_id: 'conn-1',
          access_token_secret_id: 'sec-a',
          refresh_token_secret_id: 'sec-r',
        },
        error: null,
      };
    });

    const db = { rpc } as unknown as SyndicationDbClient;

    const read = await readChannelSecrets(db, 'conn-1');
    expect(read?.access_token).toBe('vault-access');
    expect(rpc).toHaveBeenCalledWith('read_channel_secrets', { p_connection_id: 'conn-1' });

    const upserted = await upsertChannelSecrets(db, {
      connectionId: 'conn-1',
      accessToken: 'vault-access-2',
      refreshToken: 'vault-refresh-2',
      status: 'active',
      expectedUpdatedAt: '2027-01-01T00:00:00.000Z',
    });
    expect(upserted.updated).toBe(true);
    expect(rpc).toHaveBeenCalledWith('upsert_channel_secrets', {
      p_connection_id: 'conn-1',
      p_access_token: 'vault-access-2',
      p_refresh_token: 'vault-refresh-2',
      p_status: 'active',
      p_expected_updated_at: '2027-01-01T00:00:00.000Z',
    });

    const failingDb = {
      rpc: vi.fn().mockResolvedValue({ data: null, error: { message: 'permission denied' } }),
    } as unknown as SyndicationDbClient;

    await expect(readChannelSecrets(failingDb, 'conn-1')).rejects.toThrow('permission denied');
    await expect(
      upsertChannelSecrets(failingDb, { connectionId: 'conn-1', accessToken: 'tok' }),
    ).rejects.toThrow('permission denied');
  });

  it('resolves Vault-backed tokens in dispatchWorker and rejects tenant mismatch', async () => {
    const linkedinAdapter = createSuccessMockAdapter('linkedin');
    const dispatchRow = {
      id: 'd-v1',
      post_id: 'post-v1',
      tenant_id: 't-1',
      idempotency_key: 'post-v1:c-li',
      status: 'pending',
      attempt: 1,
    };

    const buildDb = (secretTenantId: string) =>
      ({
        rpc: vi.fn().mockResolvedValue({
          data: [
            {
              connection_id: 'c-li',
              tenant_id: secretTenantId,
              platform: 'linkedin',
              account_handle: 'sunshade',
              status: 'active',
              token_expires_at: null,
              access_token: 'vault-li-token',
              refresh_token: 'vault-li-refresh',
              access_token_secret_id: 'sec-access',
              refresh_token_secret_id: 'sec-refresh',
            },
          ],
          error: null,
        }),
        from: (table: string) => {
          if (table === 'channel_connections') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: 'c-li',
                        tenant_id: 't-1',
                        platform: 'linkedin',
                        account_handle: 'sunshade',
                        account_urn: 'urn:li:organization:42',
                        status: 'active',
                        access_token_secret_id: 'sec-access',
                        refresh_token_secret_id: 'sec-refresh',
                        encrypted_credentials: {},
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
            };
          }
          if (table === 'channel_dispatches') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({ data: { ...dispatchRow }, error: null }),
                  }),
                }),
              }),
              update: (updates: Record<string, unknown>) => ({
                eq: () => ({
                  eq: () => ({
                    select: async () => {
                      Object.assign(dispatchRow, updates);
                      return { data: [{ id: dispatchRow.id }], error: null };
                    },
                  }),
                }),
              }),
            };
          }
          if (table === 'publication_posts') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: { id: 'post-v1', status: 'queued', updated_at: 'v1' },
                      error: null,
                    }),
                  }),
                }),
              }),
              update: () => ({
                eq: () => ({
                  eq: () => ({
                    eq: () => ({
                      eq: () => ({
                        select: async () => ({ data: [{ id: 'post-v1' }], error: null }),
                      }),
                    }),
                  }),
                }),
              }),
            };
          }
          throw new Error(`Unexpected table ${table}`);
        },
      }) as unknown as SyndicationDbClient;

    const job: ChannelDispatchJob = {
      dispatch_id: 'd-v1',
      post_id: 'post-v1',
      tenant_id: 't-1',
      channel_connection_id: 'c-li',
      platform: 'linkedin',
      idempotency_key: 'post-v1:c-li',
      attempt: 1,
      payload: { text: 'Vault dispatch test' },
    };

    // Tenant mismatch must fail closed without invoking adapter
    const mismatchMsg = createMessage(job);
    const mismatchOutcomes = await processDispatchBatch([mismatchMsg], {
      adapters: {
        bluesky: createSuccessMockAdapter('bluesky'),
        linkedin: linkedinAdapter,
        x: createSuccessMockAdapter('x'),
        meta: createSuccessMockAdapter('meta'),
      },
      db: buildDb('t-other'),
    });
    expect(mismatchOutcomes[0]?.action).toBe('failed');
    expect(linkedinAdapter.calls).toHaveLength(0);

    // Matching tenant resolves decrypted token from Vault RPC
    dispatchRow.status = 'pending';
    const okMsg = createMessage(job);
    const okOutcomes = await processDispatchBatch([okMsg], {
      adapters: {
        bluesky: createSuccessMockAdapter('bluesky'),
        linkedin: linkedinAdapter,
        x: createSuccessMockAdapter('x'),
        meta: createSuccessMockAdapter('meta'),
      },
      db: buildDb('t-1'),
    });
    expect(okOutcomes[0]?.action).toBe('acked');
    expect(linkedinAdapter.calls).toHaveLength(1);
    expect(linkedinAdapter.calls[0]?.credentials?.['accessToken']).toBe('vault-li-token');
  });

  it('refreshes Vault-backed tokens via upsert_channel_secrets without plaintext table updates', async () => {
    const now = new Date('2027-01-02T06:00:00.000Z');
    const tableUpdateSpy = vi.fn();
    const rpcSpy = vi.fn().mockImplementation(async (name: string) => {
      if (name === 'read_channel_secrets') {
        return {
          data: [
            {
              connection_id: 'c-bsky-vault',
              tenant_id: 't-1',
              platform: 'bluesky',
              account_handle: 'sunshade.bsky.social',
              status: 'active',
              token_expires_at: '2027-01-02T07:00:00.000Z',
              access_token: 'old-access-jwt',
              refresh_token: 'old-refresh-jwt',
              access_token_secret_id: 'sec-a',
              refresh_token_secret_id: 'sec-r',
            },
          ],
          error: null,
        };
      }
      return {
        data: {
          updated: true,
          connection_id: 'c-bsky-vault',
          access_token_secret_id: 'sec-a',
          refresh_token_secret_id: 'sec-r',
        },
        error: null,
      };
    });

    const mockDb = {
      rpc: rpcSpy,
      from: () => ({
        select: () => ({
          eq: () => ({
            not: () => ({
              lte: async () => ({
                data: [
                  {
                    id: 'c-bsky-vault',
                    tenant_id: 't-1',
                    platform: 'bluesky',
                    account_handle: 'sunshade.bsky.social',
                    status: 'active',
                    token_expires_at: '2027-01-02T07:00:00.000Z',
                    updated_at: '2027-01-02T05:00:00.000Z',
                    access_token_secret_id: 'sec-a',
                    refresh_token_secret_id: 'sec-r',
                    encrypted_credentials: { service: 'https://bsky.social' },
                  },
                ],
                error: null,
              }),
            }),
          }),
        }),
        update: tableUpdateSpy,
      }),
    } as unknown as SyndicationDbClient;

    const mockFetch: FetchFunction = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          accessJwt: 'new-vault-access-jwt',
          refreshJwt: 'new-vault-refresh-jwt',
        }),
        { status: 200 },
      ),
    );

    const summary = await handleTokenRefreshCron({}, { db: mockDb, fetchFn: mockFetch, now: () => now });
    expect(summary.refreshed).toBe(1);
    expect(tableUpdateSpy).not.toHaveBeenCalled();
    expect(rpcSpy).toHaveBeenCalledWith(
      'upsert_channel_secrets',
      expect.objectContaining({
        p_connection_id: 'c-bsky-vault',
        p_access_token: 'new-vault-access-jwt',
        p_refresh_token: 'new-vault-refresh-jwt',
        p_status: 'active',
        p_expected_updated_at: '2027-01-02T05:00:00.000Z',
      }),
    );
  });
});
