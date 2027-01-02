import {
  buildPlatformExcerpt,
  TrackerWebhookPayloadSchema,
  verifyHmacSha256Signature,
  type ChannelDispatchJob,
} from '@digitalcanopy/syndication-core';
import type { WorkerEnv } from '../types.js';
import { logger } from '../lib/logger.js';
import { LinksClient } from '../lib/linksClient.js';
import {
  computeNextCadenceSlot,
  DEFAULT_MIN_SPACING_HOURS,
  type CadenceTenantConfig,
} from '../services/cadenceSlotter.js';
import {
  computeQueueDelaySeconds,
  isWithinImmediateDispatchWindow,
} from '../services/dueDispatchScheduler.js';
import {
  buildEpicAnnouncementDrafts,
  shouldAutoDraftEpic,
} from '../services/draftTemplates.js';
import {
  createPublicationPost,
  deletePendingChannelDispatches,
  getActiveChannelConnections,
  getChannelDispatchesByPost,
  getPublicationPostBySource,
  getScheduledPostTimestamps,
  getSyndicationDbClient,
  recordChannelDispatches,
  type SyndicationDbClient,
} from '../lib/supabase.js';

export interface TrackerWebhookOptions {
  db?: SyndicationDbClient;
  linksClient?: LinksClient;
  now?: () => Date;
  cadenceConfig?: CadenceTenantConfig;
}

/**
 * Handles `POST /api/v1/webhooks/tracker` verified via `X-SunShade-Signature-256`.
 * Enqueues broadcast dispatch jobs when work items transition to `syndicated`.
 * Enforces constant-time HMAC verification, schema validation, GUID deduplication,
 * and channel shortlink minting.
 */
export async function handleTrackerWebhook(
  request: Request,
  env: WorkerEnv,
  options: TrackerWebhookOptions = {},
): Promise<Response> {
  const secret = env.TRACKER_WEBHOOK_SECRET;
  if (!secret) {
    logger.error('TRACKER_WEBHOOK_SECRET is not configured');
    return new Response(JSON.stringify({ error: 'Webhook secret not configured' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const rawBody = await request.text();
  const signatureHeader = request.headers.get('X-SunShade-Signature-256');
  const isValidSignature = await verifyHmacSha256Signature(rawBody, signatureHeader, secret);

  if (!isValidSignature) {
    logger.warn('Rejected tracker webhook with invalid HMAC signature');
    return new Response(JSON.stringify({ error: 'Invalid webhook signature' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return new Response(JSON.stringify({ error: 'Malformed JSON body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const parsed = TrackerWebhookPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return new Response(
      JSON.stringify({ error: 'Invalid tracker webhook payload', issues: parsed.error.issues }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const payload = parsed.data;

  // Auto-draft launch announcements for completed public epics (never auto-broadcast)
  if (shouldAutoDraftEpic(payload)) {
    const db = options.db ?? getSyndicationDbClient(env);
    const existingEpicPost = await getPublicationPostBySource(
      db,
      payload.tenant_id,
      'tracker',
      payload.data.external_ref_id,
    );

    if (existingEpicPost) {
      logger.info('Completed epic already has a broadcast draft; skipping duplicate', {
        postId: existingEpicPost.id,
        externalRefId: payload.data.external_ref_id,
      });
      return new Response(
        JSON.stringify({
          accepted: true,
          duplicate: true,
          postId: existingEpicPost.id,
          status: existingEpicPost.status,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const drafts = buildEpicAnnouncementDrafts({
      title: payload.data.title,
      summary: payload.data.summary,
      projectKey: payload.data.project_key,
      externalRefId: payload.data.external_ref_id,
      changelogUrl: payload.data.canonical_url,
      tags: payload.data.tags,
    });

    const draftPost = await createPublicationPost(db, {
      tenant_id: payload.tenant_id,
      source_type: 'tracker',
      source_ref_id: payload.data.external_ref_id,
      title: payload.data.title,
      body: payload.data.summary ?? payload.data.title,
      canonical_url: payload.data.canonical_url,
      media_urls: payload.data.media_urls,
      status: 'draft',
      metadata: {
        ...(payload.data.metadata ?? {}),
        item_type: 'epic',
        auto_drafted: true,
        channel_drafts: drafts,
      },
    });

    logger.info('Created auto-drafted epic launch announcement awaiting approval', {
      postId: draftPost.id,
      externalRefId: payload.data.external_ref_id,
      projectKey: payload.data.project_key,
    });

    return new Response(
      JSON.stringify({
        accepted: true,
        drafted: true,
        postId: draftPost.id,
        status: 'draft',
        drafts,
      }),
      { status: 201, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const isSyndicated =
    payload.data.new_status === 'syndicated' || payload.event === 'item.syndicated';

  if (!isSyndicated) {
    logger.info('Ignored tracker webhook: item status is not syndicated', {
      externalRefId: payload.data.external_ref_id,
      newStatus: payload.data.new_status,
      event: payload.event,
    });
    return new Response(
      JSON.stringify({ accepted: true, ignored: true, reason: 'Status is not syndicated' }),
      { status: 202, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const db = options.db ?? getSyndicationDbClient(env);
  const linksClient = options.linksClient ?? new LinksClient(env);

  // Idempotency check: if post exists, verify if channel dispatches were already recorded
  const existingPost = await getPublicationPostBySource(
    db,
    payload.tenant_id,
    'tracker',
    payload.data.external_ref_id,
  );

  const existingDispatches = existingPost
    ? await getChannelDispatchesByPost(db, payload.tenant_id, existingPost.id)
    : [];

  if (existingPost && existingDispatches.length > 0) {
    logger.info('Tracker webhook item already processed and dispatched; skipping duplicate broadcast', {
      postId: existingPost.id,
      externalRefId: payload.data.external_ref_id,
      dispatchCount: existingDispatches.length,
    });
    return new Response(
      JSON.stringify({
        accepted: true,
        duplicate: true,
        postId: existingPost.id,
        message: 'Item already syndicated',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }

  // Determine scheduled_for: NEVER overwrite manually pinned scheduled_for dates.
  const nowDate = options.now?.() ?? new Date();
  const minSpacingHours = options.cadenceConfig?.minSpacingHours ?? DEFAULT_MIN_SPACING_HOURS;
  const pinnedScheduledFor = payload.data.scheduled_for ?? existingPost?.scheduled_at ?? null;
  let scheduledFor: string;
  if (pinnedScheduledFor) {
    scheduledFor = pinnedScheduledFor;
  } else {
    const lookbackIso = new Date(
      nowDate.getTime() - Math.max(0, minSpacingHours) * 60 * 60 * 1000,
    ).toISOString();
    const existingScheduled = await getScheduledPostTimestamps(
      db,
      payload.tenant_id,
      lookbackIso,
    );
    scheduledFor = computeNextCadenceSlot({
      now: nowDate,
      existingScheduledTimestamps: existingScheduled,
      tenantConfig: options.cadenceConfig,
    });
  }

  // Reuse existing post if previous run failed before dispatching, or create new post
  let post = existingPost;
  if (!post) {
    // Mint canonical shortlink for the post
    let postShortUrl: string | undefined;
    try {
      const shortLinkResult = await linksClient.createShortLink({
        destinationUrl: payload.data.canonical_url,
        tenantId: payload.tenant_id,
        title: payload.data.title,
        utmCampaign: payload.data.project_key,
      });
      postShortUrl = shortLinkResult?.shortUrl;
    } catch (err) {
      logger.warn('Failed to mint post-level shortlink for tracker webhook; falling back', {
        externalRefId: payload.data.external_ref_id,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    post = await createPublicationPost(db, {
      tenant_id: payload.tenant_id,
      source_type: 'tracker',
      source_ref_id: payload.data.external_ref_id,
      title: payload.data.title,
      body: payload.data.summary ?? payload.data.title,
      canonical_url: payload.data.canonical_url,
      short_url: postShortUrl,
      media_urls: payload.data.media_urls,
      status: 'queued',
      scheduled_at: scheduledFor,
    });
  }

  const channels = await getActiveChannelConnections(db, payload.tenant_id);
  const targetChannels = payload.data.target_platforms
    ? channels.filter((ch) => payload.data.target_platforms!.includes(ch.platform))
    : channels;

  if (targetChannels.length > 0 && !env.SYNDICATION_QUEUE) {
    logger.error('SYNDICATION_QUEUE binding is not configured; cannot enqueue tracker dispatch jobs', {
      postId: post.id,
      externalRefId: payload.data.external_ref_id,
      channelCount: targetChannels.length,
    });
    return new Response(
      JSON.stringify({
        accepted: false,
        error: 'SYNDICATION_QUEUE binding is not configured',
        postId: post.id,
        queuedChannels: 0,
      }),
      { status: 503, headers: { 'Content-Type': 'application/json' } },
    );
  }

  let queuedChannels = 0;
  let deferred = false;

  if (env.SYNDICATION_QUEUE && targetChannels.length > 0) {
    const shouldEnqueueNow = isWithinImmediateDispatchWindow(scheduledFor, nowDate.getTime());
    const delaySeconds = shouldEnqueueNow
      ? computeQueueDelaySeconds(scheduledFor, nowDate.getTime())
      : 0;
    const queueMessages: Array<{ body: ChannelDispatchJob; delaySeconds?: number }> = [];

    for (const channel of targetChannels) {
      let channelShortUrl = post.short_url ?? undefined;
      try {
        const channelShortLink = await linksClient.createShortLink({
          destinationUrl: payload.data.canonical_url,
          tenantId: payload.tenant_id,
          title: payload.data.title,
          utmSource: channel.platform,
          utmMedium: 'social',
          utmCampaign: payload.data.project_key,
        });
        if (channelShortLink?.shortUrl) {
          channelShortUrl = channelShortLink.shortUrl;
        }
      } catch (err) {
        logger.warn('Failed to mint channel-level shortlink for tracker webhook; falling back', {
          platform: channel.platform,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      const excerpt = buildPlatformExcerpt({
        title: post.title,
        body: post.body,
        url: post.canonical_url,
        shortUrl: channelShortUrl,
        platform: channel.platform,
        campaign: payload.data.project_key,
        tags: payload.data.tags,
      });

      queueMessages.push({
        ...(delaySeconds > 0 ? { delaySeconds } : {}),
        body: {
          dispatch_id: crypto.randomUUID(),
          post_id: post.id,
          tenant_id: payload.tenant_id,
          channel_connection_id: channel.id,
          platform: channel.platform,
          idempotency_key: `${post.id}:${channel.id}`,
          attempt: 1,
          scheduled_for: scheduledFor,
          payload: {
            text: excerpt.text,
            linkUrl: excerpt.linkUrl,
            canonicalUrl: post.canonical_url,
            title: post.title,
            mediaUrls: post.media_urls,
            threadChunks: excerpt.threadChunks,
          },
        },
      });
    }

    const dispatchIds = queueMessages.map((msg) => msg.body.dispatch_id);

    // Persist pending dispatch intent BEFORE making messages visible to queue consumers
    await recordChannelDispatches(
      db,
      queueMessages.map((msg) => ({
        id: msg.body.dispatch_id,
        tenant_id: payload.tenant_id,
        post_id: post!.id,
        channel_connection_id: msg.body.channel_connection_id,
        platform: msg.body.platform,
        status: 'pending',
        idempotency_key: msg.body.idempotency_key,
        attempt: 1,
      })),
    );

    if (shouldEnqueueNow) {
      try {
        await env.SYNDICATION_QUEUE.sendBatch(queueMessages);
        queuedChannels = queueMessages.length;
      } catch (enqueueErr) {
        logger.error('Failed to enqueue tracker dispatch batch; rolling back pending dispatch rows', {
          postId: post.id,
          error: enqueueErr instanceof Error ? enqueueErr.message : String(enqueueErr),
        });
        await deletePendingChannelDispatches(db, payload.tenant_id, dispatchIds).catch(() => undefined);
        return new Response(
          JSON.stringify({
            accepted: false,
            error: 'Failed to enqueue dispatch batch',
            postId: post.id,
            queuedChannels: 0,
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } },
        );
      }
    } else {
      deferred = true;
      queuedChannels = queueMessages.length;
      logger.info('Deferred future-scheduled tracker dispatch to cron pump', {
        postId: post.id,
        scheduledFor,
        channelCount: queuedChannels,
      });
    }
  }

  logger.info('Queued tracker item for syndication', {
    postId: post.id,
    externalRefId: payload.data.external_ref_id,
    channelCount: queuedChannels,
    deferred,
  });

  return new Response(
    JSON.stringify({
      accepted: true,
      postId: post.id,
      queuedChannels,
      deferred,
      scheduledFor,
    }),
    { status: 202, headers: { 'Content-Type': 'application/json' } },
  );
}
