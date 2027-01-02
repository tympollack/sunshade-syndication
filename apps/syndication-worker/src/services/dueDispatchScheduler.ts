import {
  buildPlatformExcerpt,
  type ChannelDispatchJob,
} from '@digitalcanopy/syndication-core';
import type { WorkerEnv } from '../types.js';
import { logger } from '../lib/logger.js';
import {
  getActiveChannelConnections,
  getChannelDispatchesByPost,
  getDueScheduledPosts,
  getSyndicationDbClient,
  markScheduledPostEnqueued,
  type SyndicationDbClient,
} from '../lib/supabase.js';

/**
 * Maximum lead time before `scheduled_for` that a message is pushed into
 * `SYNDICATION_QUEUE`. Stays comfortably below Cloudflare Queues' 900s
 * per-delivery delay ceiling so retries are reserved for real failures.
 */
export const IMMEDIATE_DISPATCH_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
export const MAX_QUEUE_DELAY_SECONDS = 900; // 15 minutes

export function isWithinImmediateDispatchWindow(
  scheduledForIso: string,
  nowMs: number,
  windowMs: number = IMMEDIATE_DISPATCH_WINDOW_MS,
): boolean {
  const scheduledMs = new Date(scheduledForIso).getTime();
  if (Number.isNaN(scheduledMs)) {
    return true;
  }
  return scheduledMs - nowMs <= windowMs;
}

export function computeQueueDelaySeconds(scheduledForIso: string, nowMs: number): number {
  const scheduledMs = new Date(scheduledForIso).getTime();
  if (Number.isNaN(scheduledMs) || scheduledMs <= nowMs) {
    return 0;
  }
  return Math.max(1, Math.min(MAX_QUEUE_DELAY_SECONDS, Math.ceil((scheduledMs - nowMs) / 1000)));
}

export interface DueDispatchSchedulerOptions {
  db?: SyndicationDbClient;
  now?: () => Date;
  windowMs?: number;
}

export interface DueDispatchSummary {
  postsScanned: number;
  postsEnqueued: number;
  jobsEnqueued: number;
}

/**
 * Cron pump that enqueues persisted future `channel_dispatches` once their
 * parent `publication_posts.scheduled_at` enters the immediate delivery window.
 */
export async function enqueueDueScheduledDispatches(
  env: WorkerEnv,
  options: DueDispatchSchedulerOptions = {},
): Promise<DueDispatchSummary> {
  const summary: DueDispatchSummary = {
    postsScanned: 0,
    postsEnqueued: 0,
    jobsEnqueued: 0,
  };

  if (!env.SYNDICATION_QUEUE) {
    logger.info('Due dispatch scheduler skipped: SYNDICATION_QUEUE not configured');
    return summary;
  }

  const db =
    options.db ??
    (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY ? getSyndicationDbClient(env) : undefined);

  if (!db) {
    logger.info('Due dispatch scheduler skipped: Supabase credentials not configured');
    return summary;
  }

  const nowDate = options.now?.() ?? new Date();
  const windowMs = options.windowMs ?? IMMEDIATE_DISPATCH_WINDOW_MS;
  const cutoffIso = new Date(nowDate.getTime() + windowMs).toISOString();

  const duePosts = await getDueScheduledPosts(db, cutoffIso);
  summary.postsScanned = duePosts.length;

  for (const post of duePosts) {
    const dispatches = await getChannelDispatchesByPost(db, post.tenant_id, post.id);
    const pendingDispatches = dispatches.filter((d) => d.status === 'pending' && d.channel_connection_id);

    if (pendingDispatches.length === 0) {
      continue;
    }

    const connections = await getActiveChannelConnections(db, post.tenant_id);
    const connById = new Map(connections.map((c) => [c.id, c]));
    const messages: Array<{ body: ChannelDispatchJob; delaySeconds?: number }> = [];

    for (const dispatch of pendingDispatches) {
      const connection = dispatch.channel_connection_id
        ? connById.get(dispatch.channel_connection_id)
        : undefined;
      if (!connection) {
        continue;
      }

      const excerpt = buildPlatformExcerpt({
        title: post.title,
        body: post.body,
        url: post.canonical_url,
        shortUrl: post.short_url ?? undefined,
        platform: connection.platform,
        campaign: post.source_type,
      });

      const delaySeconds = post.scheduled_at
        ? computeQueueDelaySeconds(post.scheduled_at, nowDate.getTime())
        : 0;

      messages.push({
        ...(delaySeconds > 0 ? { delaySeconds } : {}),
        body: {
          dispatch_id: dispatch.id,
          post_id: post.id,
          tenant_id: post.tenant_id,
          channel_connection_id: connection.id,
          platform: connection.platform,
          idempotency_key: dispatch.idempotency_key,
          attempt: dispatch.attempt ?? 1,
          scheduled_for: post.scheduled_at ?? null,
          payload: {
            text: excerpt.text,
            linkUrl: excerpt.linkUrl,
            canonicalUrl: post.canonical_url,
            title: post.title,
            mediaUrls: post.media_urls ?? [],
            threadChunks: excerpt.threadChunks,
          },
        },
      });
    }

    if (messages.length === 0) {
      continue;
    }

    await env.SYNDICATION_QUEUE.sendBatch(messages);
    await markScheduledPostEnqueued(db, post.tenant_id, post.id);

    summary.postsEnqueued += 1;
    summary.jobsEnqueued += messages.length;
  }

  logger.info('Completed due scheduled dispatch sweep', { ...summary, cutoffIso });
  return summary;
}
