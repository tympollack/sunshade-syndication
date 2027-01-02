import { describe, expect, it, vi } from 'vitest';
import type { ChannelDispatchJob } from '@digitalcanopy/syndication-core';
import {
  LinksClient,
  type TrustScoreResult,
} from '../../apps/syndication-worker/src/lib/linksClient.js';
import {
  buildChannelShortlinkSlug,
  DEFAULT_TRUST_SCORE_THRESHOLD,
  evaluateAndPrepareDispatchLink,
} from '../../apps/syndication-worker/src/services/linkTrustGate.js';
import {
  processDispatchBatch,
  type QueueMessageHandle,
} from '../../apps/syndication-worker/src/workers/dispatchWorker.js';
import type { SyndicationDbClient } from '../../apps/syndication-worker/src/lib/supabase.js';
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

describe('linkTrustGate & LinksClient', () => {
  it('queries /api/v1/trust/check and mints idempotent channel shortlinks including 409 reuse', async () => {
    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.includes('/api/v1/trust/check')) {
        return new Response(
          JSON.stringify({
            success: true,
            url: 'https://sunshade.icu/post-1',
            trustScore: 88,
            tier: 'high',
            pillars: {
              targetHygiene: 25,
              authorProvenance: 25,
              contentIntegrity: 20,
              ecosystemReputation: 18,
            },
            flags: [],
            interstitialRequired: false,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: 'already exists' }), { status: 409 });
    });

    const client = new LinksClient(
      { LINKS_API_URL: 'https://links-stag.sunshade.icu', SUNSHADE_MASTER_API_KEY: 'key-1' },
      fetchMock as typeof fetch,
    );

    const trust = await client.getTrustScore('https://sunshade.icu/post-1');
    expect(trust?.trustScore).toBe(88);
    expect(trust?.tier).toBe('high');

    const link = await client.createShortLink({
      destinationUrl: 'https://sunshade.icu/post-1',
      slug: 'syn-post-1',
      channelTag: 'bsky',
    });
    expect(link?.shortUrl).toBe('https://links-stag.sunshade.icu/syn-post-1/bsky');
  });

  it('halts dispatch, sets status=trust_halted, records pillar reason in error_log, and never calls adapter on low score', async () => {
    const postUpdates: Array<Record<string, unknown>> = [];
    const dispatchUpdates: Array<Record<string, unknown>> = [];

    const lowTrust: TrustScoreResult = {
      url: 'https://sketchy.example/deal',
      trustScore: 52,
      tier: 'degraded',
      pillars: {
        targetHygiene: 10,
        authorProvenance: 0,
        contentIntegrity: 20,
        ecosystemReputation: 18,
      },
      flags: ['MULTIPLE_REDIRECT_HOPS_3', 'UNVERIFIED_AUTHOR_DID'],
      interstitialRequired: true,
    };

    const mockLinksClient = {
      getTrustScore: vi.fn().mockResolvedValue(lowTrust),
      createShortLink: vi.fn(),
    } as unknown as LinksClient;

    const mockDb = {
      from: (table: string) => {
        if (table === 'channel_dispatches') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: { id: 'd-1', status: 'pending', attempt: 1 },
                    error: null,
                  }),
                }),
              }),
            }),
            update: (payload: Record<string, unknown>) => ({
              eq: () => ({
                eq: () => ({
                  select: async () => {
                    dispatchUpdates.push(payload);
                    return { data: [{ id: 'd-1' }], error: null };
                  },
                }),
              }),
            }),
          };
        }
        if (table === 'publication_posts') {
          return {
            update: (payload: Record<string, unknown>) => ({
              eq: () => ({
                eq: async () => {
                  postUpdates.push(payload);
                  return { error: null };
                },
              }),
            }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      },
    } as unknown as SyndicationDbClient;

    const blueskyAdapter = createSuccessMockAdapter('bluesky');
    const msg = createMessage({
      dispatch_id: 'd-1',
      post_id: 'post-low',
      tenant_id: 't-1',
      channel_connection_id: 'c-bsky',
      platform: 'bluesky',
      idempotency_key: 'post-low:c-bsky',
      attempt: 1,
      payload: {
        text: 'Check this out https://sketchy.example/deal',
        linkUrl: 'https://sketchy.example/deal',
        canonicalUrl: 'https://sketchy.example/deal',
        mediaUrls: [],
      },
    });

    const outcomes = await processDispatchBatch([msg], {
      adapters: {
        bluesky: blueskyAdapter,
        linkedin: createSuccessMockAdapter('linkedin'),
        x: createSuccessMockAdapter('x'),
        meta: createSuccessMockAdapter('meta'),
      },
      db: mockDb,
      linksClient: mockLinksClient,
      trustScoreThreshold: DEFAULT_TRUST_SCORE_THRESHOLD,
    });

    expect(outcomes[0]?.action).toBe('failed');
    expect(msg.acked).toBe(true);
    expect(blueskyAdapter.calls).toHaveLength(0);
    expect(mockLinksClient.createShortLink).not.toHaveBeenCalled();
    expect(postUpdates[0]?.['status']).toBe('trust_halted');
    expect(String(postUpdates[0]?.['error_log'])).toContain('trust_score=52');
    expect(String(postUpdates[0]?.['error_log'])).toContain('targetHygiene=10/25');
    expect(String(postUpdates[0]?.['error_log'])).toContain('MULTIPLE_REDIRECT_HOPS_3');
    expect(dispatchUpdates[0]?.['status']).toBe('skipped');
  });

  it('halts dispatch when SSL or domain hijack flag is raised even if score >= threshold', async () => {
    const mockLinksClient = {
      getTrustScore: vi.fn().mockResolvedValue({
        url: 'https://hijacked.example/page',
        trustScore: 85,
        tier: 'high',
        pillars: {
          targetHygiene: 25,
          authorProvenance: 25,
          contentIntegrity: 15,
          ecosystemReputation: 20,
        },
        flags: ['DOMAIN_HIJACK_DETECTED'],
        interstitialRequired: false,
      }),
      createShortLink: vi.fn(),
    } as unknown as LinksClient;

    const result = await evaluateAndPrepareDispatchLink({
      platform: 'linkedin',
      canonicalUrl: 'https://hijacked.example/page',
      currentText: 'Read more https://hijacked.example/page',
      postId: 'post-hijack',
      tenantId: 't-1',
      linksClient: mockLinksClient,
    });

    expect(result.allowed).toBe(false);
    expect(result.halted).toBe(true);
    expect(result.reason).toContain('DOMAIN_HIJACK_DETECTED');
    expect(mockLinksClient.createShortLink).not.toHaveBeenCalled();
  });

  it('injects channel-tagged shortlinks prior to Bluesky facet detection and X thread chunking', async () => {
    const mockLinksClient = {
      getTrustScore: vi.fn().mockResolvedValue({
        url: 'https://sunshade.icu/launch',
        trustScore: 92,
        tier: 'high',
        pillars: {
          targetHygiene: 25,
          authorProvenance: 30,
          contentIntegrity: 19,
          ecosystemReputation: 18,
        },
        flags: [],
        interstitialRequired: false,
      }),
      createShortLink: vi.fn().mockImplementation(async (params: { slug: string; channelTag: string }) => ({
        shortUrl: `https://links-stag.sunshade.icu/${params.slug}/${params.channelTag}`,
        slug: params.slug,
        channelTag: params.channelTag,
        destinationUrl: 'https://sunshade.icu/launch',
      })),
    } as unknown as LinksClient;

    const slug = buildChannelShortlinkSlug('post-abc-123');
    expect(slug).toBe('syn-post-abc-123');

    const bskyResult = await evaluateAndPrepareDispatchLink({
      platform: 'bluesky',
      canonicalUrl: 'https://sunshade.icu/launch',
      currentText: '🚀 Launching now!\n\nhttps://sunshade.icu/launch',
      currentLinkUrl: 'https://sunshade.icu/launch',
      postId: 'post-abc-123',
      tenantId: 't-1',
      linksClient: mockLinksClient,
    });

    expect(bskyResult.allowed).toBe(true);
    if (bskyResult.allowed) {
      expect(bskyResult.linkUrl).toBe('https://links-stag.sunshade.icu/syn-post-abc-123/bsky');
      expect(bskyResult.text).toContain('https://links-stag.sunshade.icu/syn-post-abc-123/bsky');
      expect(bskyResult.text).not.toContain('https://sunshade.icu/launch');
    }

    const xResult = await evaluateAndPrepareDispatchLink({
      platform: 'x',
      canonicalUrl: 'https://sunshade.icu/launch',
      currentText: 'Long launch update '.repeat(22).trim(),
      postId: 'post-abc-123',
      tenantId: 't-1',
      linksClient: mockLinksClient,
    });

    expect(xResult.allowed).toBe(true);
    if (xResult.allowed) {
      expect(xResult.linkUrl).toBe('https://links-stag.sunshade.icu/syn-post-abc-123/x');
      expect(xResult.threadChunks?.length).toBeGreaterThanOrEqual(2);
      expect(xResult.threadChunks?.[0]).toContain('/syn-post-abc-123/x');
    }
  });
});
