import { describe, expect, it, vi } from 'vitest';
import type { ChannelDispatchJob } from '@digitalcanopy/syndication-core';
import type { SyndicationDbClient } from '../../lib/supabase.js';
import type { WorkerEnv } from '../../types.js';
import { handleAdminDlqRequest } from '../adminDlq.js';

const MASTER_KEY = 'super-secret-master-key';

interface MockPost {
  id: string;
  tenant_id: string;
  source_type: string;
  source_ref_id: string;
  title: string;
  body: string;
  canonical_url: string;
  short_url: string | null;
  media_urls: string[];
  status: string;
  error_log: string | null;
  metadata: Record<string, unknown>;
}

interface MockDispatch {
  id: string;
  post_id: string;
  tenant_id: string;
  channel_connection_id: string;
  platform: string;
  status: string;
  attempt: number;
  idempotency_key: string;
  error_message: string | null;
  dispatched_at: string | null;
}

function createMockDb(posts: MockPost[], dispatches: MockDispatch[]): SyndicationDbClient {
  return {
    from: (table: string) => {
      if (table === 'publication_posts') {
        return {
          select: () => ({
            in: (_col: string, statuses: string[]) => {
              const filtered = posts.filter((p) => statuses.includes(p.status));
              return {
                eq: (col: string, val: string) =>
                  Promise.resolve({
                    data: filtered.filter((p) => (p as unknown as Record<string, unknown>)[col] === val),
                    error: null,
                  }),
                then: (resolve: (val: { data: MockPost[]; error: null }) => unknown) =>
                  resolve({ data: filtered, error: null }),
              };
            },
            eq: (_col: string, id: string) => ({
              maybeSingle: async () => ({
                data: posts.find((p) => p.id === id) ?? null,
                error: null,
              }),
            }),
          }),
          update: (updates: Partial<MockPost>) => ({
            eq: (_col1: string, id: string) => ({
              eq: async (_col2: string, tenantId: string) => {
                const target = posts.find((p) => p.id === id && p.tenant_id === tenantId);
                if (target) {
                  Object.assign(target, updates);
                }
                return { error: null };
              },
            }),
          }),
        };
      }

      if (table === 'channel_dispatches') {
        return {
          select: () => ({
            eq: (_col1: string, tenantId: string) => ({
              eq: async (_col2: string, postId: string) => ({
                data: dispatches.filter((d) => d.tenant_id === tenantId && d.post_id === postId),
                error: null,
              }),
            }),
          }),
          update: (updates: Partial<MockDispatch>) => ({
            eq: (_col1: string, tenantId: string) => ({
              eq: (_col2: string, idempotencyKey: string) => ({
                select: async () => {
                  const target = dispatches.find(
                    (d) => d.tenant_id === tenantId && d.idempotency_key === idempotencyKey,
                  );
                  if (!target) return { data: [], error: null };
                  Object.assign(target, updates);
                  return { data: [{ id: target.id }], error: null };
                },
              }),
            }),
          }),
        };
      }

      throw new Error(`Unexpected table ${table}`);
    },
  } as unknown as SyndicationDbClient;
}

function makeFixture(): { posts: MockPost[]; dispatches: MockDispatch[] } {
  const posts: MockPost[] = [
    {
      id: 'post-partial',
      tenant_id: 'tenant-1',
      source_type: 'tracker',
      source_ref_id: 'SYN-1',
      title: 'Partial Post',
      body: 'Body content',
      canonical_url: 'https://sunshade.icu/post-1',
      short_url: null,
      media_urls: [],
      status: 'partial_failure',
      error_log: null,
      metadata: {},
    },
    {
      id: 'post-halted',
      tenant_id: 'tenant-1',
      source_type: 'substack_rss',
      source_ref_id: 'rss-1',
      title: 'Halted Post',
      body: 'Body content',
      canonical_url: 'http://bad.example',
      short_url: null,
      media_urls: [],
      status: 'trust_halted',
      error_log: 'trust_score=40 < threshold=70',
      metadata: {},
    },
  ];
  const dispatches: MockDispatch[] = [
    {
      id: 'd-bsky-ok',
      post_id: 'post-partial',
      tenant_id: 'tenant-1',
      channel_connection_id: 'conn-bsky',
      platform: 'bluesky',
      status: 'published',
      attempt: 1,
      idempotency_key: 'post-partial:conn-bsky',
      error_message: null,
      dispatched_at: '2027-01-01T12:00:00.000Z',
    },
    {
      id: 'd-li-fail',
      post_id: 'post-partial',
      tenant_id: 'tenant-1',
      channel_connection_id: 'conn-li',
      platform: 'linkedin',
      status: 'failed',
      attempt: 3,
      idempotency_key: 'post-partial:conn-li',
      error_message: 'HTTP 503',
      dispatched_at: null,
    },
    {
      id: 'd-x-success',
      post_id: 'post-partial',
      tenant_id: 'tenant-1',
      channel_connection_id: 'conn-x',
      platform: 'x',
      status: 'success',
      attempt: 1,
      idempotency_key: 'post-partial:conn-x',
      error_message: null,
      dispatched_at: '2027-01-01T12:00:00.000Z',
    },
  ];
  return { posts, dispatches };
}

describe('adminDlq routes', () => {
  it('rejects unconfigured server key with 403 and missing/invalid caller credentials with 401', async () => {
    const req = new Request('https://publish.sunshade.icu/api/v1/admin/dlq', { method: 'GET' });
    const unconfigured = await handleAdminDlqRequest(req, {});
    expect(unconfigured.status).toBe(403);

    const missing = await handleAdminDlqRequest(req, { MASTER_API_KEY: MASTER_KEY });
    expect(missing.status).toBe(401);

    const wrong = await handleAdminDlqRequest(
      new Request('https://publish.sunshade.icu/api/v1/admin/dlq', {
        method: 'GET',
        headers: { Authorization: 'Bearer wrong-key' },
      }),
      { MASTER_API_KEY: MASTER_KEY },
    );
    expect(wrong.status).toBe(401);
  });

  it('lists partial_failure, failed, and trust_halted posts with per-channel status', async () => {
    const { posts, dispatches } = makeFixture();
    const db = createMockDb(posts, dispatches);

    const res = await handleAdminDlqRequest(
      new Request('https://publish.sunshade.icu/api/v1/admin/dlq', {
        method: 'GET',
        headers: { 'X-SunShade-API-Key': MASTER_KEY },
      }),
      { MASTER_API_KEY: MASTER_KEY },
      { db },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      total: number;
      items: Array<{ id: string; status: string; channels: Array<{ platform: string; status: string; attempt: number }> }>;
    };
    expect(body.total).toBe(2);
    expect(body.items.map((i) => i.status)).toEqual(['partial_failure', 'trust_halted']);
    expect(body.items[0]?.channels).toHaveLength(3);
  });

  it('refuses to retry already-published or already-success channels with HTTP 409 without dispatching', async () => {
    const { posts, dispatches } = makeFixture();
    const db = createMockDb(posts, dispatches);
    const sendBatch = vi.fn();
    const env: WorkerEnv = {
      SUNSHADE_MASTER_API_KEY: MASTER_KEY,
      SYNDICATION_QUEUE: { sendBatch } as unknown as Queue<ChannelDispatchJob>,
    };

    for (const channel of ['bluesky', 'x']) {
      const res = await handleAdminDlqRequest(
        new Request('https://publish.sunshade.icu/api/v1/admin/dlq/post-partial/retry', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${MASTER_KEY}`,
          },
          body: JSON.stringify({ channel }),
        }),
        env,
        { db },
      );
      expect(res.status).toBe(409);
    }

    expect(sendBatch).not.toHaveBeenCalled();
  });

  it('re-enqueues ONLY the requested failed channel and rolls back on queue error', async () => {
    const { posts, dispatches } = makeFixture();
    const db = createMockDb(posts, dispatches);
    const sendBatch = vi.fn().mockResolvedValue(undefined);
    const env: WorkerEnv = {
      SUNSHADE_MASTER_API_KEY: MASTER_KEY,
      SYNDICATION_QUEUE: { sendBatch } as unknown as Queue<ChannelDispatchJob>,
    };

    const res = await handleAdminDlqRequest(
      new Request('https://publish.sunshade.icu/api/v1/admin/dlq/post-partial/retry', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${MASTER_KEY}`,
        },
        body: JSON.stringify({ channel: 'linkedin' }),
      }),
      env,
      { db },
    );

    expect(res.status).toBe(202);
    expect(sendBatch).toHaveBeenCalledTimes(1);
    const enqueued = sendBatch.mock.calls[0]?.[0] as Array<{ body: ChannelDispatchJob }>;
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.body.platform).toBe('linkedin');
    expect(enqueued[0]?.body.attempt).toBe(4);
    expect(dispatches[0]?.status).toBe('published'); // Bluesky untouched

    // Queue failure restores prior status and returns 503
    sendBatch.mockRejectedValueOnce(new Error('queue down'));
    dispatches[1]!.status = 'failed';
    dispatches[1]!.attempt = 4;
    const failRes = await handleAdminDlqRequest(
      new Request('https://publish.sunshade.icu/api/v1/admin/dlq/post-partial/retry', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${MASTER_KEY}`,
        },
        body: JSON.stringify({ channel: 'linkedin' }),
      }),
      env,
      { db },
    );
    expect(failRes.status).toBe(503);
    expect(dispatches[1]?.status).toBe('failed');
    expect(dispatches[1]?.attempt).toBe(4);
  });

  it('dismisses a dead-letter entry with status=dismissed and audit timestamp', async () => {
    const { posts, dispatches } = makeFixture();
    const db = createMockDb(posts, dispatches);
    const fixedNow = new Date('2027-01-02T10:00:00.000Z');

    const res = await handleAdminDlqRequest(
      new Request('https://publish.sunshade.icu/api/v1/admin/dlq/post-halted/dismiss', {
        method: 'POST',
        headers: { Authorization: `Bearer ${MASTER_KEY}` },
      }),
      { MASTER_API_KEY: MASTER_KEY },
      { db, now: () => fixedNow },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { dismissed: boolean; status: string; dismissedAt: string };
    expect(body.dismissed).toBe(true);
    expect(body.status).toBe('dismissed');
    expect(body.dismissedAt).toBe('2027-01-02T10:00:00.000Z');
    expect(posts[1]?.status).toBe('dismissed');
    expect(posts[1]?.metadata['dismissed_at']).toBe('2027-01-02T10:00:00.000Z');
  });
});
