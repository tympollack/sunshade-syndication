import { describe, expect, it, vi } from 'vitest';
import {
  signHmacSha256Header,
  type ChannelConnection,
  type ChannelDispatchJob,
} from '@digitalcanopy/syndication-core';
import { computeNextCadenceSlot } from '../../apps/syndication-worker/src/services/cadenceSlotter.js';
import { enqueueDueScheduledDispatches } from '../../apps/syndication-worker/src/services/dueDispatchScheduler.js';
import { handleTrackerWebhook } from '../../apps/syndication-worker/src/routes/trackerWebhook.js';
import { handleRssCron } from '../../apps/syndication-worker/src/workers/rssPollerWorker.js';
import type { LinksClient } from '../../apps/syndication-worker/src/lib/linksClient.js';
import type { SyndicationDbClient } from '../../apps/syndication-worker/src/lib/supabase.js';

describe('cadenceSlotter', () => {
  it('picks the next preferred slot in America/New_York and avoids quiet hours', () => {
    // 2026-01-05 is Monday; 15:00Z = 10:00 AM EST -> next preferred slot is 13:00 EST (18:00Z)
    const slot = computeNextCadenceSlot({
      now: '2026-01-05T15:00:00.000Z',
      existingScheduledTimestamps: [],
      tenantConfig: {
        timezone: 'America/New_York',
        preferredDays: [1, 2, 3, 4, 5],
        preferredHours: [3, 9, 13, 17, 23], // 3 and 23 excluded by default quiet hours 22->7
        minSpacingHours: 4,
      },
    });

    expect(slot).toBe('2026-01-05T18:00:00.000Z');
  });

  it('skips weekend days and spaces dense queues by at least minSpacingHours without colliding', () => {
    // Friday 2026-01-09 15:00Z (10:00 AM EST). 13:00 EST (18:00Z) and 17:00 EST (22:00Z) occupied!
    const slot = computeNextCadenceSlot({
      now: '2026-01-09T15:00:00.000Z',
      existingScheduledTimestamps: [
        '2026-01-09T17:30:00.000Z', // 30m away from 18:00Z -> collides!
        '2026-01-09T22:00:00.000Z', // exact 17:00 EST -> collides!
        '2026-01-12T14:00:00.000Z', // Mon 09:00 EST -> collides!
      ],
    });

    // Must jump past Sat/Sun and Mon 09:00 EST to Mon 13:00 EST (18:00Z)
    expect(slot).toBe('2026-01-12T18:00:00.000Z');
  });

  it('handles DST spring-forward (2026-03-08 America/New_York) cleanly without crashing or drifting', () => {
    // Saturday 2026-03-07 23:00Z (18:00 EST). Sun 2026-03-08 02:00 AM does not exist!
    // Next valid slot when preferredHours includes 2 and 9 is Sun 2026-03-08 09:00 EDT (13:00Z)
    const slot = computeNextCadenceSlot({
      now: '2026-03-07T23:00:00.000Z',
      existingScheduledTimestamps: [],
      tenantConfig: {
        timezone: 'America/New_York',
        preferredDays: [0, 1, 2, 3, 4, 5, 6],
        preferredHours: [2, 9],
        quietHours: null,
        minSpacingHours: 4,
      },
    });

    expect(slot).toBe('2026-03-08T13:00:00.000Z');
  });

  it('handles DST fall-back (2026-11-01 America/New_York) accurately', () => {
    // Sat 2026-10-31 18:00Z (14:00 EDT). Sun 2026-11-01 is EST (-05:00), so 09:00 local = 14:00Z
    const slot = computeNextCadenceSlot({
      now: '2026-10-31T18:00:00.000Z',
      existingScheduledTimestamps: [],
      tenantConfig: {
        timezone: 'America/New_York',
        preferredDays: [0],
        preferredHours: [9],
        minSpacingHours: 4,
      },
    });

    expect(slot).toBe('2026-11-01T14:00:00.000Z');
  });

  it('preserves manually pinned scheduled_for in trackerWebhook and auto-slots when omitted', async () => {
    const secret = 'cadence-secret';
    const tenantId = '00000000-0000-0000-0000-000000000000';
    const createdPosts: Array<Record<string, unknown>> = [];
    const sentJobs: Array<{ body: { scheduled_for?: string | null; payload: { canonicalUrl?: string } } }> = [];

    const mockDb = {
      from: (table: string) => {
        if (table === 'publication_posts') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
                not: () => ({
                  gte: async () => ({
                    data: [{ scheduled_at: '2026-01-05T18:00:00.000Z' }],
                    error: null,
                  }),
                }),
              }),
            }),
            insert: (row: Record<string, unknown>) => {
              createdPosts.push(row);
              return {
                select: () => ({
                  single: async () => ({
                    data: { id: `post-${createdPosts.length}`, ...row },
                    error: null,
                  }),
                }),
              };
            },
          };
        }
        if (table === 'channel_connections') {
          const channels: ChannelConnection[] = [
            {
              id: '11111111-1111-4111-8111-111111111111',
              tenant_id: tenantId,
              platform: 'bluesky',
              account_handle: 'sunshade.bsky.social',
              status: 'active',
              metadata: {},
            },
          ];
          return {
            select: () => ({
              eq: () => ({
                eq: async () => ({ data: channels, error: null }),
              }),
            }),
          };
        }
        if (table === 'channel_dispatches') {
          return {
            insert: async () => ({ error: null }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      },
    } as unknown as SyndicationDbClient;

    const mockQueue = {
      sendBatch: vi.fn().mockImplementation(async (batch) => {
        sentJobs.push(...batch);
      }),
    } as unknown as Queue<ChannelDispatchJob>;

    const makeReq = async (refId: string, scheduledFor?: string) => {
      const body = JSON.stringify({
        event: 'item.syndicated',
        timestamp: '2026-01-05T15:00:00.000Z',
        tenant_id: tenantId,
        data: {
          item_id: '33333333-3333-4333-8333-333333333301',
          external_ref_id: refId,
          project_key: 'SYN',
          title: 'Cadence Test Post',
          summary: 'Testing dynamic cadence slotting',
          old_status: 'in_review',
          new_status: 'syndicated',
          canonical_url: 'https://sunshade.icu/posts/cadence',
          ...(scheduledFor ? { scheduled_for: scheduledFor } : {}),
        },
      });
      const sig = await signHmacSha256Header(body, secret);
      return new Request('https://publish-stag.sunshade.icu/api/v1/webhooks/tracker', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-SunShade-Signature-256': sig },
        body,
      });
    };

    const env = { TRACKER_WEBHOOK_SECRET: secret, SYNDICATION_QUEUE: mockQueue };
    const linksClient = { createShortLink: vi.fn().mockResolvedValue(null) } as unknown as LinksClient;

    // 1. Pinned scheduled_for must be preserved verbatim (and deferred since it is > 10m out)
    const pinned = '2026-02-14T20:00:00.000Z';
    const resPinned = await handleTrackerWebhook(await makeReq('SYN-PIN', pinned), env, {
      db: mockDb,
      linksClient,
      now: () => new Date('2026-01-05T15:00:00.000Z'),
    });
    const pinnedBody = (await resPinned.json()) as { deferred?: boolean; scheduledFor?: string };
    expect(resPinned.status).toBe(202);
    expect(createdPosts[0]?.['scheduled_at']).toBe(pinned);
    expect(pinnedBody.scheduledFor).toBe(pinned);
    expect(pinnedBody.deferred).toBe(true);
    expect(sentJobs).toHaveLength(0);

    // 2. Unscheduled post skips existing 18:00Z slot and selects 17:00 EST (22:00Z), deferred until due
    const resAuto = await handleTrackerWebhook(await makeReq('SYN-AUTO'), env, {
      db: mockDb,
      linksClient,
      now: () => new Date('2026-01-05T15:00:00.000Z'),
    });
    const autoBody = (await resAuto.json()) as { deferred?: boolean; scheduledFor?: string };
    expect(resAuto.status).toBe(202);
    expect(createdPosts[1]?.['scheduled_at']).toBe('2026-01-05T22:00:00.000Z');
    expect(autoBody.scheduledFor).toBe('2026-01-05T22:00:00.000Z');
    expect(autoBody.deferred).toBe(true);
    expect(sentJobs).toHaveLength(0);

    // 3. Pinned slot within immediate 10-minute window enqueues right away with canonicalUrl
    const soonPinned = '2026-01-05T15:05:00.000Z';
    const resSoon = await handleTrackerWebhook(await makeReq('SYN-SOON', soonPinned), env, {
      db: mockDb,
      linksClient,
      now: () => new Date('2026-01-05T15:00:00.000Z'),
    });
    expect(resSoon.status).toBe(202);
    expect(sentJobs[0]?.body.scheduled_for).toBe(soonPinned);
    expect(sentJobs[0]?.body.payload.canonicalUrl).toBe('https://sunshade.icu/posts/cadence');
  });

  it('assigns non-colliding slots across multiple items ingested in the same RSS poll', async () => {
    const tenantId = '00000000-0000-0000-0000-000000000000';
    const insertedPosts: Array<Record<string, unknown>> = [];

    const rssXml = `<rss version="2.0"><channel>
      <item><title>Post One</title><link>https://sunshade.substack.com/p/1</link><guid>g1</guid><pubDate>Mon, 05 Jan 2026 14:00:00 GMT</pubDate></item>
      <item><title>Post Two</title><link>https://sunshade.substack.com/p/2</link><guid>g2</guid><pubDate>Mon, 05 Jan 2026 14:30:00 GMT</pubDate></item>
    </channel></rss>`;

    const mockDb = {
      from: (table: string) => {
        if (table === 'channel_connections') {
          return {
            select: () => ({
              eq: () => ({
                eq: async () => ({
                  data: [
                    {
                      id: '11111111-1111-4111-8111-111111111111',
                      tenant_id: tenantId,
                      platform: 'bluesky',
                      account_handle: 'sunshade.bsky.social',
                      status: 'active',
                      metadata: {},
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'feed_history') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              }),
            }),
            insert: (row: Record<string, unknown>) => ({
              select: () => ({
                single: async () => ({ data: { id: 'fh-1', ...row }, error: null }),
              }),
            }),
          };
        }
        if (table === 'publication_posts') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
                not: () => ({
                  gte: async () => ({ data: [], error: null }),
                }),
              }),
            }),
            insert: (row: Record<string, unknown>) => {
              insertedPosts.push(row);
              return {
                select: () => ({
                  single: async () => ({
                    data: { id: `rss-post-${insertedPosts.length}`, ...row },
                    error: null,
                  }),
                }),
              };
            },
          };
        }
        if (table === 'channel_dispatches') {
          return {
            select: () => ({
              eq: () => ({
                eq: async () => ({ data: [], error: null }),
              }),
            }),
            insert: async () => ({ error: null }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      },
    } as unknown as SyndicationDbClient;

    const mockQueue = { sendBatch: vi.fn().mockResolvedValue(undefined) } as unknown as Queue<ChannelDispatchJob>;
    const summary = await handleRssCron(
      {
        SUBSTACK_FEED_URLS: 'https://sunshade.substack.com/feed',
        DEFAULT_TENANT_ID: tenantId,
        SYNDICATION_QUEUE: mockQueue,
      },
      {
        db: mockDb,
        fetch: async () => new Response(rssXml, { status: 200 }),
        linksClient: { createShortLink: vi.fn().mockResolvedValue(null) } as unknown as LinksClient,
        now: () => new Date('2026-01-05T15:00:00.000Z'),
      },
    );

    expect(summary.itemsProcessed).toBe(2);
    expect(insertedPosts[0]?.['scheduled_at']).toBe('2026-01-05T18:00:00.000Z');
    expect(insertedPosts[1]?.['scheduled_at']).toBe('2026-01-05T22:00:00.000Z');
  });

  it('defers weekend-scheduled posts out of the queue and enqueues them when due via cron pump', async () => {
    const tenantId = '00000000-0000-0000-0000-000000000000';
    const secret = 'weekend-secret';
    const sendBatch = vi.fn().mockResolvedValue(undefined);
    const createdPosts: Array<Record<string, unknown>> = [];
    const createdDispatches: Array<Record<string, unknown>> = [];

    const mockDb = {
      from: (table: string) => {
        if (table === 'publication_posts') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
                not: () => ({
                  gte: async () => ({ data: [], error: null }),
                  lte: async () => ({ data: createdPosts, error: null }),
                }),
              }),
            }),
            insert: (row: Record<string, unknown>) => {
              const saved = { id: 'post-weekend', ...row };
              createdPosts.push(saved);
              return {
                select: () => ({
                  single: async () => ({ data: saved, error: null }),
                }),
              };
            },
            update: (updates: Record<string, unknown>) => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    select: async () => {
                      Object.assign(createdPosts[0]!, updates);
                      return { data: [{ id: 'post-weekend' }], error: null };
                    },
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'channel_connections') {
          return {
            select: () => ({
              eq: () => ({
                eq: async () => ({
                  data: [
                    {
                      id: '11111111-1111-4111-8111-111111111111',
                      tenant_id: tenantId,
                      platform: 'bluesky',
                      account_handle: 'sunshade.bsky.social',
                      status: 'active',
                      metadata: {},
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'channel_dispatches') {
          return {
            select: () => ({
              eq: () => ({
                eq: async () => ({ data: createdDispatches, error: null }),
              }),
            }),
            insert: async (rows: Array<Record<string, unknown>>) => {
              createdDispatches.push(...rows);
              return { error: null };
            },
          };
        }
        throw new Error(`Unexpected table ${table}`);
      },
    } as unknown as SyndicationDbClient;

    const body = JSON.stringify({
      event: 'item.syndicated',
      timestamp: '2026-01-09T23:00:00.000Z',
      tenant_id: tenantId,
      data: {
        item_id: '33333333-3333-4333-8333-333333333301',
        external_ref_id: 'SYN-WKND',
        project_key: 'SYN',
        title: 'Friday Evening Release',
        summary: 'Should wait until Monday 9am EST',
        old_status: 'in_review',
        new_status: 'syndicated',
        canonical_url: 'https://sunshade.icu/posts/wknd',
      },
    });
    const sig = await signHmacSha256Header(body, secret);
    const req = new Request('https://publish-stag.sunshade.icu/api/v1/webhooks/tracker', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SunShade-Signature-256': sig },
      body,
    });

    const mockQueue = { sendBatch } as unknown as Queue<ChannelDispatchJob>;
    const env = { TRACKER_WEBHOOK_SECRET: secret, SYNDICATION_QUEUE: mockQueue };

    // Friday evening (2026-01-09T23:00Z = 18:00 EST) -> Monday 09:00 EST (2026-01-12T14:00Z)
    const res = await handleTrackerWebhook(req, env, {
      db: mockDb,
      linksClient: { createShortLink: vi.fn().mockResolvedValue(null) } as unknown as LinksClient,
      now: () => new Date('2026-01-09T23:00:00.000Z'),
    });
    const resBody = (await res.json()) as { deferred?: boolean; scheduledFor?: string };
    expect(res.status).toBe(202);
    expect(resBody.deferred).toBe(true);
    expect(resBody.scheduledFor).toBe('2026-01-12T14:00:00.000Z');
    expect(sendBatch).not.toHaveBeenCalled();

    // Monday 08:55 EST (2026-01-12T13:55Z) -> cron pump enqueues with 300s delay
    const summary = await enqueueDueScheduledDispatches(env, {
      db: mockDb,
      now: () => new Date('2026-01-12T13:55:00.000Z'),
    });
    expect(summary.postsEnqueued).toBe(1);
    expect(summary.jobsEnqueued).toBe(1);
    expect(sendBatch).toHaveBeenCalledTimes(1);
    expect(sendBatch.mock.calls[0]?.[0]?.[0]?.delaySeconds).toBe(300);
    expect(createdPosts[0]?.['status']).toBe('publishing');
  });

  it('uses minSpacing lookback when fetching scheduled timestamps so recently due posts block collisions', async () => {
    const tenantId = '00000000-0000-0000-0000-000000000000';
    const secret = 'lookback-secret';
    let capturedGteIso = '';
    const createdPosts: Array<Record<string, unknown>> = [];

    const mockDb = {
      from: (table: string) => {
        if (table === 'publication_posts') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
                not: () => ({
                  gte: async (_col: string, val: string) => {
                    capturedGteIso = val;
                    // Pinned post was due at 10:00 EST (15:00Z), 15m before now (10:15 EST = 15:15Z)
                    return { data: [{ scheduled_at: '2026-01-05T15:00:00.000Z' }], error: null };
                  },
                }),
              }),
            }),
            insert: (row: Record<string, unknown>) => {
              createdPosts.push(row);
              return {
                select: () => ({
                  single: async () => ({ data: { id: 'post-lb', ...row }, error: null }),
                }),
              };
            },
          };
        }
        if (table === 'channel_connections') {
          return { select: () => ({ eq: () => ({ eq: async () => ({ data: [], error: null }) }) }) };
        }
        throw new Error(`Unexpected table ${table}`);
      },
    } as unknown as SyndicationDbClient;

    const body = JSON.stringify({
      event: 'item.syndicated',
      timestamp: '2026-01-05T15:15:00.000Z',
      tenant_id: tenantId,
      data: {
        item_id: '33333333-3333-4333-8333-333333333301',
        external_ref_id: 'SYN-LB',
        project_key: 'SYN',
        title: 'Lookback Test',
        old_status: 'in_review',
        new_status: 'syndicated',
        canonical_url: 'https://sunshade.icu/posts/lb',
      },
    });
    const sig = await signHmacSha256Header(body, secret);
    const req = new Request('https://publish-stag.sunshade.icu/api/v1/webhooks/tracker', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SunShade-Signature-256': sig },
      body,
    });

    await handleTrackerWebhook(req, { TRACKER_WEBHOOK_SECRET: secret }, {
      db: mockDb,
      linksClient: { createShortLink: vi.fn().mockResolvedValue(null) } as unknown as LinksClient,
      now: () => new Date('2026-01-05T15:15:00.000Z'),
    });

    // Lookback bound must be now - 4h = 2026-01-05T11:15:00.000Z
    expect(capturedGteIso).toBe('2026-01-05T11:15:00.000Z');
    // 13:00 EST (18:00Z) is only 3h after 10:00 EST (15:00Z), so next slot must jump to 17:00 EST (22:00Z)
    expect(createdPosts[0]?.['scheduled_at']).toBe('2026-01-05T22:00:00.000Z');
  });
});
