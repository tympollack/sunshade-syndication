import {
  buildPlatformExcerpt,
  SocialPlatformSchema,
  timingSafeEqual,
  type ChannelDispatchJob,
  type MediaAsset,
  type PublicationPost,
} from '@digitalcanopy/syndication-core';
import type { WorkerEnv } from '../types.js';
import { logger } from '../lib/logger.js';
import {
  getSyndicationDbClient,
  updateChannelDispatch,
  type SyndicationDbClient,
} from '../lib/supabase.js';

export interface AdminDlqDeps {
  db?: SyndicationDbClient;
  now?: () => Date;
}

const textEncoder = new TextEncoder();

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

function getExpectedServiceKey(env: WorkerEnv): string | undefined {
  return env.SUNSHADE_MASTER_API_KEY || env.MASTER_API_KEY;
}

function extractCallerToken(request: Request): string | null {
  const authHeader = request.headers.get('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim();
  }
  const apiKeyHeader = request.headers.get('X-SunShade-API-Key');
  if (apiKeyHeader && apiKeyHeader.trim()) {
    return apiKeyHeader.trim();
  }
  return null;
}

function verifyServiceAuth(request: Request, env: WorkerEnv): Response | null {
  const expectedKey = getExpectedServiceKey(env);
  if (!expectedKey) {
    logger.error('Admin DLQ endpoint rejected: MASTER_API_KEY / SUNSHADE_MASTER_API_KEY is not configured');
    return jsonResponse({ error: 'Forbidden: admin service key not configured' }, 403);
  }

  const provided = extractCallerToken(request);
  if (!provided) {
    return jsonResponse({ error: 'Unauthorized: missing service credentials' }, 401);
  }

  const isValid = timingSafeEqual(
    textEncoder.encode(provided),
    textEncoder.encode(expectedKey),
  );
  if (!isValid) {
    return jsonResponse({ error: 'Unauthorized: invalid service credentials' }, 401);
  }

  return null;
}

function isAlreadyPublishedStatus(status: string): boolean {
  return status === 'published' || status === 'success';
}

interface DlqDispatchRow {
  id: string;
  post_id: string;
  tenant_id: string;
  channel_connection_id: string | null;
  platform: string;
  status: string;
  attempt: number;
  idempotency_key: string;
  error_message?: string | null;
  dispatched_at?: string | null;
}

/**
 * Operator API routes for `/api/v1/admin/dlq/*` consumed by `hub-admin-gateway`.
 * Guarded by timing-safe `SUNSHADE_MASTER_API_KEY` / `MASTER_API_KEY` auth.
 */
export async function handleAdminDlqRequest(
  request: Request,
  env: WorkerEnv,
  deps: AdminDlqDeps = {},
): Promise<Response> {
  const authError = verifyServiceAuth(request, env);
  if (authError) {
    return authError;
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const db =
    deps.db ??
    (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY ? getSyndicationDbClient(env) : undefined);

  if (!db) {
    return jsonResponse({ error: 'Database client not configured' }, 503);
  }

  // GET /api/v1/admin/dlq
  if (request.method === 'GET' && path === '/api/v1/admin/dlq') {
    const tenantId = url.searchParams.get('tenant_id');
    let query = db
      .from('publication_posts')
      .select('id, tenant_id, source_type, source_ref_id, title, body, canonical_url, short_url, media_urls, media_asset, status, error_log, metadata, updated_at, created_at')
      .in('status', ['partial_failure', 'failed', 'trust_halted']);

    if (tenantId) {
      query = query.eq('tenant_id', tenantId);
    }

    const { data: posts, error: postsErr } = await query;
    if (postsErr) {
      logger.error('Failed to query DLQ publication posts', { error: postsErr.message });
      return jsonResponse({ error: `Database error: ${postsErr.message}` }, 500);
    }

    const postList = (posts ?? []) as PublicationPost[];
    const items = [];

    for (const post of postList) {
      const { data: dispatches, error: dispErr } = await db
        .from('channel_dispatches')
        .select('id, post_id, tenant_id, channel_connection_id, platform, status, attempt, idempotency_key, error_message, dispatched_at')
        .eq('tenant_id', post.tenant_id)
        .eq('post_id', post.id);

      if (dispErr) {
        logger.error('Failed to query DLQ channel dispatches', {
          postId: post.id,
          error: dispErr.message,
        });
        return jsonResponse({ error: `Database error: ${dispErr.message}` }, 500);
      }

      const dispatchList = (dispatches ?? []) as DlqDispatchRow[];
      items.push({
        id: post.id,
        tenantId: post.tenant_id,
        title: post.title,
        status: post.status,
        canonicalUrl: post.canonical_url,
        errorLog: post.error_log ?? null,
        updatedAt: post.updated_at ?? null,
        channels: dispatchList.map((d) => ({
          dispatchId: d.id,
          platform: d.platform,
          status: d.status,
          attempt: d.attempt,
          errorMessage: d.error_message ?? null,
          dispatchedAt: d.dispatched_at ?? null,
        })),
      });
    }

    return jsonResponse({ items, total: items.length }, 200);
  }

  // POST /api/v1/admin/dlq/:postId/retry
  const retryMatch = path.match(/^\/api\/v1\/admin\/dlq\/([^/]+)\/retry$/);
  if (request.method === 'POST' && retryMatch) {
    const postId = decodeURIComponent(retryMatch[1]!);
    let body: { channel?: string; platform?: string };
    try {
      body = (await request.json()) as { channel?: string; platform?: string };
    } catch {
      return jsonResponse({ error: 'Malformed JSON body' }, 400);
    }

    const parsedChannel = SocialPlatformSchema.safeParse(body.channel ?? body.platform);
    if (!parsedChannel.success) {
      return jsonResponse(
        { error: 'Invalid or missing channel. Expected one of: bluesky, linkedin, x, meta.' },
        400,
      );
    }
    const channel = parsedChannel.data;

    const { data: post, error: postErr } = await db
      .from('publication_posts')
      .select('id, tenant_id, source_type, source_ref_id, title, body, canonical_url, short_url, media_urls, media_asset, status, error_log, metadata')
      .eq('id', postId)
      .maybeSingle();

    if (postErr) {
      logger.error('Failed to read DLQ post for retry', { postId, error: postErr.message });
      return jsonResponse({ error: `Database error: ${postErr.message}` }, 500);
    }
    if (!post) {
      return jsonResponse({ error: `Publication post '${postId}' not found` }, 404);
    }

    const typedPost = post as PublicationPost;
    const { data: dispatches, error: dispErr } = await db
      .from('channel_dispatches')
      .select('id, post_id, tenant_id, channel_connection_id, platform, status, attempt, idempotency_key, error_message, dispatched_at')
      .eq('tenant_id', typedPost.tenant_id)
      .eq('post_id', typedPost.id);

    if (dispErr) {
      logger.error('Failed to read channel dispatches for DLQ retry', {
        postId,
        error: dispErr.message,
      });
      return jsonResponse({ error: `Database error: ${dispErr.message}` }, 500);
    }

    const targetDispatch = ((dispatches ?? []) as DlqDispatchRow[]).find(
      (d) => d.platform === channel,
    );
    if (!targetDispatch) {
      return jsonResponse(
        { error: `No dispatch found for channel '${channel}' on post '${postId}'` },
        404,
      );
    }

    // Strict idempotency guard: never re-enqueue an already-succeeded/published channel.
    if (isAlreadyPublishedStatus(targetDispatch.status)) {
      return jsonResponse(
        {
          error: `Channel '${channel}' is already '${targetDispatch.status}'; refusing duplicate retry.`,
          postId,
          channel,
          status: targetDispatch.status,
        },
        409,
      );
    }

    if (!targetDispatch.channel_connection_id) {
      return jsonResponse(
        { error: `Channel '${channel}' has no active channel_connection_id` },
        422,
      );
    }

    if (!env.SYNDICATION_QUEUE) {
      return jsonResponse({ error: 'SYNDICATION_QUEUE binding is not configured' }, 503);
    }

    const previousAttempt = targetDispatch.attempt ?? 1;
    const nextAttempt = previousAttempt + 1;
    const previousStatus = targetDispatch.status;
    const previousError = targetDispatch.error_message ?? null;

    const updated = await updateChannelDispatch(db, {
      dispatchId: targetDispatch.id,
      tenantId: typedPost.tenant_id,
      idempotencyKey: targetDispatch.idempotency_key,
      status: 'pending',
      attempt: nextAttempt,
      errorMessage: null,
    });

    if (!updated) {
      return jsonResponse({ error: 'Channel dispatch row could not be updated' }, 409);
    }

    const excerpt = buildPlatformExcerpt({
      title: typedPost.title,
      body: typedPost.body,
      url: typedPost.canonical_url,
      shortUrl: typedPost.short_url ?? undefined,
      platform: channel,
      campaign: typedPost.source_type,
    });

    const job: ChannelDispatchJob = {
      dispatch_id: targetDispatch.id,
      post_id: typedPost.id,
      tenant_id: typedPost.tenant_id,
      channel_connection_id: targetDispatch.channel_connection_id,
      platform: channel,
      idempotency_key: targetDispatch.idempotency_key,
      attempt: nextAttempt,
      payload: {
        text: excerpt.text,
        linkUrl: excerpt.linkUrl,
        canonicalUrl: typedPost.canonical_url,
        title: typedPost.title,
        mediaUrls: typedPost.media_urls ?? [],
        ...(typedPost.media_asset ? { mediaAsset: typedPost.media_asset as MediaAsset } : {}),
        threadChunks: excerpt.threadChunks,
      },
    };

    try {
      await env.SYNDICATION_QUEUE.sendBatch([{ body: job }]);
    } catch (err) {
      logger.error('Failed to enqueue DLQ single-channel retry; restoring prior status', {
        postId,
        channel,
        error: err instanceof Error ? err.message : String(err),
      });
      await updateChannelDispatch(db, {
        dispatchId: targetDispatch.id,
        tenantId: typedPost.tenant_id,
        idempotencyKey: targetDispatch.idempotency_key,
        status: previousStatus,
        attempt: previousAttempt,
        errorMessage: previousError,
      }).catch(() => undefined);
      return jsonResponse({ error: 'Failed to enqueue retry message' }, 503);
    }

    logger.info('Enqueued single-channel DLQ retry', {
      postId,
      channel,
      dispatchId: targetDispatch.id,
      attempt: nextAttempt,
    });

    return jsonResponse(
      {
        accepted: true,
        postId,
        channel,
        dispatchId: targetDispatch.id,
        attempt: nextAttempt,
      },
      202,
    );
  }

  // POST /api/v1/admin/dlq/:postId/dismiss
  const dismissMatch = path.match(/^\/api\/v1\/admin\/dlq\/([^/]+)\/dismiss$/);
  if (request.method === 'POST' && dismissMatch) {
    const postId = decodeURIComponent(dismissMatch[1]!);

    const { data: post, error: postErr } = await db
      .from('publication_posts')
      .select('id, tenant_id, status, metadata')
      .eq('id', postId)
      .maybeSingle();

    if (postErr) {
      logger.error('Failed to read DLQ post for dismissal', { postId, error: postErr.message });
      return jsonResponse({ error: `Database error: ${postErr.message}` }, 500);
    }
    if (!post) {
      return jsonResponse({ error: `Publication post '${postId}' not found` }, 404);
    }

    const typedPost = post as {
      id: string;
      tenant_id: string;
      status: string;
      metadata?: Record<string, unknown> | null;
    };
    const dismissedAt = (deps.now?.() ?? new Date()).toISOString();
    const updatedMetadata = {
      ...(typedPost.metadata ?? {}),
      dismissed_at: dismissedAt,
      dismissed_from_status: typedPost.status,
    };

    const { error: updateErr } = await db
      .from('publication_posts')
      .update({
        status: 'dismissed',
        metadata: updatedMetadata,
      })
      .eq('id', typedPost.id)
      .eq('tenant_id', typedPost.tenant_id);

    if (updateErr) {
      logger.error('Failed to dismiss DLQ post', { postId, error: updateErr.message });
      return jsonResponse({ error: `Database error: ${updateErr.message}` }, 500);
    }

    logger.info('Dismissed DLQ post', { postId, dismissedAt });

    return jsonResponse(
      {
        dismissed: true,
        postId: typedPost.id,
        status: 'dismissed',
        dismissedAt,
      },
      200,
    );
  }

  return jsonResponse({ error: 'Not Found' }, 404);
}
