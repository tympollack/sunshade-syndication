import { describe, expect, it, vi } from 'vitest';
import {
  signHmacSha256Header,
  validateBlueskyText,
  type ChannelDispatchJob,
  type MediaAsset,
} from '@digitalcanopy/syndication-core';
import { calculateXEffectiveLength, XTwitterAdapter } from '../../adapters/xTwitter.js';
import { BlueskyAdapter } from '../../adapters/bluesky.js';
import { handleTrackerWebhook } from '../../routes/trackerWebhook.js';
import type { SyndicationDbClient } from '../../lib/supabase.js';
import {
  buildEpicAnnouncementDrafts,
  shouldAutoDraftEpic,
} from '../draftTemplates.js';
import {
  loadR2MediaStream,
  MAX_MEDIA_BYTES,
  validateMediaAsset,
} from '../mediaIngest.js';

describe('epic ship auto-drafts', () => {
  const secret = 'epic-draft-secret';
  const tenantId = '00000000-0000-0000-0000-000000000000';

  it('filters completed public epics vs internal-only epics', () => {
    expect(
      shouldAutoDraftEpic({
        event: 'item.status_changed',
        timestamp: '2027-01-02T00:00:00.000Z',
        tenant_id: tenantId,
        data: {
          item_id: '33333333-3333-4333-8333-333333333301',
          external_ref_id: 'EPIC-PUB',
          project_key: 'SYN',
          item_type: 'epic',
          title: 'Public Launch',
          old_status: 'in_progress',
          new_status: 'complete',
          canonical_url: 'https://sunshade.icu/changelog/syn-v2',
          tags: [],
          media_urls: [],
          metadata: { visibility: 'public' },
        },
      }),
    ).toBe(true);

    expect(
      shouldAutoDraftEpic({
        event: 'item.status_changed',
        timestamp: '2027-01-02T00:00:00.000Z',
        tenant_id: tenantId,
        data: {
          item_id: '33333333-3333-4333-8333-333333333302',
          external_ref_id: 'EPIC-INT',
          project_key: 'SYN',
          item_type: 'epic',
          title: 'Internal Ops',
          old_status: 'in_progress',
          new_status: 'complete',
          canonical_url: 'https://sunshade.icu/changelog/ops',
          tags: [],
          media_urls: [],
          metadata: { visibility: 'internal' },
        },
      }),
    ).toBe(false);

    const drafts = buildEpicAnnouncementDrafts({
      title: 'Autonomous Multi-Channel Broadcast Pipeline v2.0',
      summary: 'Adds Vault OAuth isolation, Trust Score gating, DST-safe cadence slotting, and DLQ controls.',
      projectKey: 'SYN',
      externalRefId: 'EPIC-PUB',
      changelogUrl: 'https://sunshade.icu/changelog/syn-v2',
      tags: ['SunShade', 'Edge'],
    });
    expect(validateBlueskyText(drafts.bluesky).valid).toBe(true);
    expect(drafts.bluesky).toContain('https://sunshade.icu/changelog/syn-v2');
    expect(calculateXEffectiveLength(drafts.x)).toBeLessThanOrEqual(280);
    expect(drafts.linkedin).toContain('https://sunshade.icu/changelog/syn-v2');
  });

  it('creates exactly one draft post without enqueuing and deduplicates repeated webhooks', async () => {
    const savedPosts: Array<Record<string, unknown>> = [];
    const sendBatch = vi.fn();

    const mockDb = {
      from: (table: string) => {
        if (table === 'publication_posts') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: (_col: string, refId: string) => ({
                    maybeSingle: async () => ({
                      data: savedPosts.find((p) => p['source_ref_id'] === refId) ?? null,
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
            insert: (row: Record<string, unknown>) => {
              const saved = { id: 'draft-epic-1', ...row };
              savedPosts.push(saved);
              return {
                select: () => ({
                  single: async () => ({ data: saved, error: null }),
                }),
              };
            },
          };
        }
        throw new Error(`Should not touch table ${table} for draft-only epic`);
      },
    } as unknown as SyndicationDbClient;

    const makeReq = async (refId: string, visibility: string) => {
      const body = JSON.stringify({
        event: 'item.status_changed',
        timestamp: '2027-01-02T00:00:00.000Z',
        tenant_id: tenantId,
        data: {
          item_id: '33333333-3333-4333-8333-333333333301',
          external_ref_id: refId,
          project_key: 'SYN',
          item_type: 'epic',
          title: 'v2 Launch',
          summary: 'Launch notes summary.',
          old_status: 'in_progress',
          new_status: 'complete',
          canonical_url: 'https://sunshade.icu/changelog/v2',
          metadata: { visibility },
        },
      });
      const sig = await signHmacSha256Header(body, secret);
      return new Request('https://publish-stag.sunshade.icu/api/v1/webhooks/tracker', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-SunShade-Signature-256': sig },
        body,
      });
    };

    const env = {
      TRACKER_WEBHOOK_SECRET: secret,
      SYNDICATION_QUEUE: { sendBatch } as unknown as Queue<ChannelDispatchJob>,
    };

    const res1 = await handleTrackerWebhook(await makeReq('EPIC-1', 'public'), env, { db: mockDb });
    expect(res1.status).toBe(201);
    expect(savedPosts).toHaveLength(1);
    expect(savedPosts[0]?.['status']).toBe('draft');
    expect(sendBatch).not.toHaveBeenCalled();

    const resDup = await handleTrackerWebhook(await makeReq('EPIC-1', 'public'), env, { db: mockDb });
    expect(resDup.status).toBe(200);
    expect(savedPosts).toHaveLength(1);

    const resInternal = await handleTrackerWebhook(await makeReq('EPIC-INT', 'internal'), env, { db: mockDb });
    expect(resInternal.status).toBe(202);
    expect(savedPosts).toHaveLength(1);
  });
});

describe('reels media ingest & adapter fallbacks', () => {
  it('rejects unsupported MIME types, path traversal keys, >60s reels, and >50MB R2 objects', async () => {
    expect(
      validateMediaAsset({ r2Key: '../etc/passwd', mimeType: 'video/mp4' }).valid,
    ).toBe(false);
    expect(
      validateMediaAsset({ r2Key: 'reels/a.mov', mimeType: 'video/quicktime' } as unknown as MediaAsset).valid,
    ).toBe(false);
    expect(
      validateMediaAsset({ r2Key: 'reels/long.mp4', mimeType: 'video/mp4', durationSec: 61 }).valid,
    ).toBe(false);

    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const oversizedBucket = {
      get: vi.fn().mockResolvedValue({
        size: MAX_MEDIA_BYTES + 1,
        body: { cancel: cancelSpy } as unknown as ReadableStream,
      }),
    } as unknown as R2Bucket;

    const result = await loadR2MediaStream(oversizedBucket, {
      r2Key: 'reels/big.mp4',
      mimeType: 'video/mp4',
      durationSec: 30,
    });
    expect(result.ok).toBe(false);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it('stops oversized/invalid media before hitting Bluesky or X external APIs and falls back cleanly on upload error', async () => {
    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if ((url.includes('uploadBlob') || url.includes('media/upload')) && headers['Content-Type'] === 'video/mp4') {
        return new Response('video unsupported', { status: 501 });
      }
      if (url.includes('uploadBlob')) {
        return new Response(
          JSON.stringify({
            blob: { $type: 'blob', ref: { $link: 'bafkthumb' }, mimeType: 'image/png', size: 3 },
          }),
          { status: 200 },
        );
      }
      if (url.includes('createRecord')) {
        return new Response(JSON.stringify({ uri: 'at://did:plc:abc/app.bsky.feed.post/1' }), { status: 200 });
      }
      if (url.includes('/2/tweets')) {
        return new Response(JSON.stringify({ data: { id: 'tweet-1' } }), { status: 201 });
      }
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } });
    });

    const bsky = new BlueskyAdapter({ fetchFn: fetchMock as typeof fetch });
    const x = new XTwitterAdapter({ fetchFn: fetchMock as typeof fetch });

    // Invalid duration fails BEFORE any fetch call
    const badBsky = await bsky.dispatch({
      tenantId: 't-1',
      postId: 'p-1',
      connectionId: 'c-1',
      platform: 'bluesky',
      text: 'Reel',
      mediaAsset: { r2Key: 'reels/long.mp4', mimeType: 'video/mp4', durationSec: 90 },
      credentials: { accessJwt: 'tok', did: 'did:plc:abc' },
    });
    expect(badBsky.success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    const okBucket = {
      get: vi.fn().mockImplementation(async () => ({
        size: 1024,
        httpEtag: 'etag-1',
        body: new ReadableStream(),
      })),
    } as unknown as R2Bucket;

    const bskyFallback = await bsky.dispatch({
      tenantId: 't-1',
      postId: 'p-1',
      connectionId: 'c-1',
      platform: 'bluesky',
      text: 'Check out this Dart Up highlight!',
      linkUrl: 'https://sunshade.icu/watch/1',
      mediaAsset: {
        r2Key: 'reels/dart-up.mp4',
        mimeType: 'video/mp4',
        durationSec: 25,
        thumbnailUrl: 'https://cdn.sunshade.icu/reels/dart-up.png',
      },
      r2Bucket: okBucket,
      credentials: { accessJwt: 'tok', did: 'did:plc:abc', accountHandle: 'sunshade.bsky.social' },
    });
    expect(bskyFallback.success).toBe(true);

    const xFallback = await x.dispatch({
      tenantId: 't-1',
      postId: 'p-1',
      connectionId: 'c-2',
      platform: 'x',
      text: 'Check out this Dart Up highlight!',
      linkUrl: 'https://sunshade.icu/watch/1',
      mediaAsset: {
        r2Key: 'reels/dart-up.mp4',
        mimeType: 'video/mp4',
        durationSec: 25,
        thumbnailUrl: 'https://cdn.sunshade.icu/reels/dart-up.png',
      },
      r2Bucket: okBucket,
      credentials: { bearerToken: 'x-tok' },
    });
    expect(xFallback.success).toBe(true);
  });
});
