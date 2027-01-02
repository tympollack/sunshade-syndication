import { describe, expect, it, vi } from 'vitest';
import { signHmacSha256Header, type ChannelConnection } from '@digitalcanopy/syndication-core';
import { computeNextCadenceSlot } from '../../apps/syndication-worker/src/services/cadenceSlotter.js';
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
    } as unknown as Queue<any>;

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

    // 1. Pinned scheduled_for must be preserved verbatim
    const pinned = '2026-02-14T20:00:00.000Z';
    const resPinned = await handleTrackerWebhook(await makeReq('SYN-PIN', pinned), env, {
      db: mockDb,
      linksClient,
      now: () => new Date('2026-01-05T15:00:00.000Z'),
    });
    expect(resPinned.status).toBe(202);
    expect(createdPosts[0]?.['scheduled_at']).toBe(pinned);
    expect(sentJobs[0]?.body.scheduled_for).toBe(pinned);
    expect(sentJobs[0]?.body.payload.canonicalUrl).toBe('https://sunshade.icu/posts/cadence');

    // 2. Unscheduled post skips existing 18:00Z slot and selects 17:00 EST (22:00Z)
    const resAuto = await handleTrackerWebhook(await makeReq('SYN-AUTO'), env, {
      db: mockDb,
      linksClient,
      now: () => new Date('2026-01-05T15:00:00.000Z'),
    });
    expect(resAuto.status).toBe(202);
    expect(createdPosts[1]?.['scheduled_at']).toBe('2026-01-05T22:00:00.000Z');
    expect(sentJobs[1]?.body.scheduled_for).toBe('2026-01-05T22:00:00.000Z');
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

    const mockQueue = { sendBatch: vi.fn().mockResolvedValue(undefined) } as unknown as Queue<any>;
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
});
