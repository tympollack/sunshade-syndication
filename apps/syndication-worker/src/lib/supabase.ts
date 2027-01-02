import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type {
  ChannelConnection,
  FeedHistory,
  MediaAsset,
  PublicationPost,
  SocialPlatform,
} from '@digitalcanopy/syndication-core';
import type { WorkerEnv } from '../types.js';
import { logger } from './logger.js';

export type SyndicationDbClient = SupabaseClient<any, any, any>;

/**
 * Creates a Supabase client scoped to the `syndication` schema.
 * All mutations and queries enforce strict `{ data, error }` checks.
 */
export function getSyndicationDbClient(env: WorkerEnv): SyndicationDbClient {
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment.');
  }

  return createClient(url, key, {
    db: { schema: 'syndication' },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/**
 * Queries active channel connections for a given tenant.
 */
export async function getActiveChannelConnections(
  db: SyndicationDbClient,
  tenantId: string,
  platform?: SocialPlatform,
): Promise<ChannelConnection[]> {
  let query = db
    .from('channel_connections')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('status', 'active');

  if (platform) {
    query = query.eq('platform', platform);
  }

  const { data, error } = await query;
  if (error) {
    logger.error('Failed to query active channel connections', { tenantId, error: error.message });
    throw new Error(`Database error in getActiveChannelConnections: ${error.message}`);
  }

  return (data ?? []) as ChannelConnection[];
}

/**
 * Checks if an RSS item GUID has already been processed in feed_history.
 * Note: Does not check publication_posts so that failures occurring after
 * post creation but before feed_history recording can be safely retried.
 */
export async function isFeedItemProcessed(
  db: SyndicationDbClient,
  tenantId: string,
  itemGuid: string,
  feedUrl?: string,
): Promise<boolean> {
  let query = db
    .from('feed_history')
    .select('id')
    .eq('tenant_id', tenantId)
    .eq('item_guid', itemGuid);

  if (feedUrl) {
    query = query.eq('feed_url', feedUrl);
  }

  const { data, error } = await query.maybeSingle();

  if (error) {
    logger.error('Failed to check feed_history item', { tenantId, itemGuid, error: error.message });
    throw new Error(`Database error in isFeedItemProcessed: ${error.message}`);
  }

  return data !== null;
}

/**
 * Queries a publication post by source type and source reference ID.
 */
export async function getPublicationPostBySource(
  db: SyndicationDbClient,
  tenantId: string,
  sourceType: string,
  sourceRefId: string,
): Promise<PublicationPost | null> {
  const { data, error } = await db
    .from('publication_posts')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('source_type', sourceType)
    .eq('source_ref_id', sourceRefId)
    .maybeSingle();

  if (error) {
    logger.error('Failed to query publication post by source', {
      tenantId,
      sourceType,
      sourceRefId,
      error: error.message,
    });
    throw new Error(`Database error in getPublicationPostBySource: ${error.message}`);
  }

  return (data as PublicationPost) ?? null;
}

/**
 * Records an RSS item into `feed_history` to prevent duplicate syndications.
 */
export async function recordFeedHistory(
  db: SyndicationDbClient,
  entry: {
    tenant_id: string;
    feed_url: string;
    item_guid: string;
    item_url: string;
    title: string;
    published_at: string;
    publication_post_id?: string;
  },
): Promise<FeedHistory> {
  const { data, error } = await db
    .from('feed_history')
    .insert(entry)
    .select('*')
    .single();

  if (error) {
    logger.error('Failed to insert feed_history record', {
      tenantId: entry.tenant_id,
      itemGuid: entry.item_guid,
      error: error.message,
    });
    throw new Error(`Database error in recordFeedHistory: ${error.message}`);
  }

  return data as FeedHistory;
}

/**
 * Creates a publication post record with explicit error destructuring.
 */
export async function createPublicationPost(
  db: SyndicationDbClient,
  post: {
    tenant_id: string;
    source_type: string;
    source_ref_id: string;
    title: string;
    body: string;
    canonical_url: string;
    short_url?: string;
    media_urls?: string[];
    media_asset?: MediaAsset | null;
    metadata?: Record<string, unknown>;
    status?: string;
    scheduled_at?: string | null;
  },
): Promise<PublicationPost> {
  const { data, error } = await db
    .from('publication_posts')
    .insert({
      ...post,
      status: post.status ?? 'queued',
      media_urls: post.media_urls ?? [],
      ...(post.metadata !== undefined ? { metadata: post.metadata } : {}),
    })
    .select('*')
    .single();

  if (error) {
    logger.error('Failed to insert publication post', {
      tenantId: post.tenant_id,
      sourceRefId: post.source_ref_id,
      error: error.message,
    });
    throw new Error(`Database error in createPublicationPost: ${error.message}`);
  }

  return data as PublicationPost;
}

export interface ChannelSecretRecord {
  connection_id: string;
  tenant_id: string;
  platform: SocialPlatform;
  account_handle: string;
  account_urn?: string | null;
  status: string;
  token_expires_at: string | null;
  updated_at?: string | null;
  access_token: string | null;
  refresh_token: string | null;
  access_token_secret_id: string | null;
  refresh_token_secret_id: string | null;
}

export interface UpsertChannelSecretsParams {
  connectionId: string;
  accessToken?: string;
  refreshToken?: string;
  tokenExpiresAt?: string;
  status?: 'active' | 'expired' | 'revoked' | 'error';
  expectedTokenExpiresAt?: string | null;
  expectedUpdatedAt?: string | null;
}

export interface UpsertChannelSecretsResult {
  updated: boolean;
  reason?: string;
  connection_id: string;
  access_token_secret_id?: string | null;
  refresh_token_secret_id?: string | null;
  token_expires_at?: string | null;
  status?: string;
}

/**
 * Merges decrypted Supabase Vault tokens into the credential shape expected by
 * each platform adapter and OAuth refresh handler without persisting plaintext.
 */
export function applyVaultTokensToCredentials(
  platform: SocialPlatform,
  baseCredentials: Record<string, unknown>,
  accessToken?: string | null,
  refreshToken?: string | null,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...baseCredentials };

  if (platform === 'meta') {
    // Role-aware mapping for Meta:
    // - access_token stores the publishing pageAccessToken (or accessToken fallback)
    // - refresh_token stores the renewable long-lived userAccessToken
    if (accessToken) {
      merged['pageAccessToken'] = accessToken;
    }
    if (refreshToken) {
      merged['userAccessToken'] = refreshToken;
      merged['accessToken'] = refreshToken;
    } else if (accessToken) {
      merged['accessToken'] = accessToken;
      if (!merged['userAccessToken']) {
        merged['userAccessToken'] = accessToken;
      }
    }
    return merged;
  }

  if (accessToken) {
    merged['accessToken'] = accessToken;
    if (platform === 'bluesky') {
      merged['accessJwt'] = accessToken;
    } else if (platform === 'x') {
      merged['bearerToken'] = accessToken;
    }
  }

  if (refreshToken) {
    merged['refreshToken'] = refreshToken;
    if (platform === 'bluesky') {
      merged['refreshJwt'] = refreshToken;
    }
  }

  return merged;
}

/**
 * Reads decrypted OAuth tokens for a channel connection via the
 * service-role-only `syndication.read_channel_secrets` Supabase Vault RPC.
 * Never logs plaintext secret values.
 */
export async function readChannelSecrets(
  db: SyndicationDbClient,
  connectionId: string,
): Promise<ChannelSecretRecord | null> {
  const { data, error } = await db.rpc('read_channel_secrets', {
    p_connection_id: connectionId,
  });

  if (error) {
    logger.error('Failed to read channel secrets from Vault RPC', {
      connectionId,
      error: error.message,
    });
    throw new Error(`Database error in readChannelSecrets: ${error.message}`);
  }

  if (!data) {
    return null;
  }

  const row = Array.isArray(data) ? data[0] : data;
  return (row as ChannelSecretRecord | undefined) ?? null;
}

/**
 * Upserts OAuth tokens into Supabase Vault via the service-role-only
 * `syndication.upsert_channel_secrets` RPC. Never logs plaintext secret values.
 */
export async function upsertChannelSecrets(
  db: SyndicationDbClient,
  params: UpsertChannelSecretsParams,
): Promise<UpsertChannelSecretsResult> {
  const rpcArgs: Record<string, unknown> = {
    p_connection_id: params.connectionId,
  };
  if (params.accessToken !== undefined) rpcArgs['p_access_token'] = params.accessToken;
  if (params.refreshToken !== undefined) rpcArgs['p_refresh_token'] = params.refreshToken;
  if (params.tokenExpiresAt !== undefined) rpcArgs['p_token_expires_at'] = params.tokenExpiresAt;
  if (params.status !== undefined) rpcArgs['p_status'] = params.status;
  if (params.expectedTokenExpiresAt !== undefined && params.expectedTokenExpiresAt !== null) {
    rpcArgs['p_expected_token_expires_at'] = params.expectedTokenExpiresAt;
  }
  if (params.expectedUpdatedAt !== undefined && params.expectedUpdatedAt !== null) {
    rpcArgs['p_expected_updated_at'] = params.expectedUpdatedAt;
  }

  const { data, error } = await db.rpc('upsert_channel_secrets', rpcArgs);

  if (error) {
    logger.error('Failed to upsert channel secrets via Vault RPC', {
      connectionId: params.connectionId,
      error: error.message,
    });
    throw new Error(`Database error in upsertChannelSecrets: ${error.message}`);
  }

  return data as UpsertChannelSecretsResult;
}

/**
 * Queries a single channel connection record (including Vault secret IDs) scoped strictly to tenant and ID.
 */
export async function getChannelConnectionById(
  db: SyndicationDbClient,
  tenantId: string,
  connectionId: string,
): Promise<
  (ChannelConnection & {
    account_urn?: string | null;
    access_token_secret_id?: string | null;
    refresh_token_secret_id?: string | null;
    encrypted_credentials?: Record<string, unknown> | null;
    metadata?: Record<string, unknown> | null;
  }) | null
> {
  const { data, error } = await db
    .from('channel_connections')
    .select(
      'id, tenant_id, platform, account_handle, account_urn, status, token_expires_at, access_token_secret_id, refresh_token_secret_id, encrypted_credentials, metadata',
    )
    .eq('tenant_id', tenantId)
    .eq('id', connectionId)
    .maybeSingle();

  if (error) {
    logger.error('Failed to query channel connection by ID', {
      tenantId,
      connectionId,
      error: error.message,
    });
    throw new Error(`Database error in getChannelConnectionById: ${error.message}`);
  }

  return (data as any) ?? null;
}

/**
 * Queries all existing channel dispatch records for a given post and tenant.
 */
export async function getChannelDispatchesByPost(
  db: SyndicationDbClient,
  tenantId: string,
  postId: string,
): Promise<
  Array<{
    id: string;
    channel_connection_id?: string | null;
    platform?: string;
    status?: string;
    idempotency_key: string;
    attempt?: number;
  }>
> {
  const { data, error } = await db
    .from('channel_dispatches')
    .select('id, channel_connection_id, platform, status, idempotency_key, attempt')
    .eq('tenant_id', tenantId)
    .eq('post_id', postId);

  if (error) {
    logger.error('Failed to query channel dispatches for post', {
      tenantId,
      postId,
      error: error.message,
    });
    throw new Error(`Database error in getChannelDispatchesByPost: ${error.message}`);
  }

  return (data ?? []) as Array<{
    id: string;
    channel_connection_id?: string | null;
    platform?: string;
    status?: string;
    idempotency_key: string;
    attempt?: number;
  }>;
}

/**
 * Inserts pending channel dispatch records in `syndication.channel_dispatches`.
 */
export async function recordChannelDispatches(
  db: SyndicationDbClient,
  dispatches: Array<{
    id: string;
    tenant_id: string;
    post_id: string;
    channel_connection_id?: string;
    platform: string;
    status: string;
    idempotency_key: string;
    attempt: number;
  }>,
): Promise<void> {
  if (dispatches.length === 0) return;

  const { error } = await db.from('channel_dispatches').insert(dispatches);
  if (error) {
    logger.error('Failed to insert channel_dispatches records', { error: error.message });
    throw new Error(`Database error in recordChannelDispatches: ${error.message}`);
  }
}

/**
 * Deletes pending dispatch rows created right before a failed queue enqueue so retries can recover cleanly.
 * Scoped strictly to `status = 'pending'` so already-processed rows are never deleted.
 */
export async function deletePendingChannelDispatches(
  db: SyndicationDbClient,
  tenantId: string,
  dispatchIds: string[],
): Promise<void> {
  if (dispatchIds.length === 0) return;

  const { error } = await db
    .from('channel_dispatches')
    .delete()
    .eq('tenant_id', tenantId)
    .eq('status', 'pending')
    .in('id', dispatchIds);

  if (error) {
    logger.error('Failed to clean up pending channel_dispatches after enqueue error', {
      tenantId,
      dispatchIds,
      error: error.message,
    });
    throw new Error(`Database error in deletePendingChannelDispatches: ${error.message}`);
  }
}

/**
 * Queries an existing channel dispatch record by ID or idempotency key.
 */
export async function getChannelDispatch(
  db: SyndicationDbClient,
  params: {
    dispatchId?: string;
    tenantId: string;
    idempotencyKey?: string;
  },
): Promise<{
  id: string;
  status: string;
  platform_post_id?: string | null;
  platform_url?: string | null;
  attempt?: number;
  error_message?: string | null;
} | null> {
  let query = db
    .from('channel_dispatches')
    .select('id, status, platform_post_id, platform_url, attempt, error_message')
    .eq('tenant_id', params.tenantId);

  // Prefer stable post:channel idempotency_key over recreated dispatchId
  if (params.idempotencyKey) {
    query = query.eq('idempotency_key', params.idempotencyKey);
  } else if (params.dispatchId) {
    query = query.eq('id', params.dispatchId);
  } else {
    return null;
  }

  const { data, error } = await query.maybeSingle();

  if (error) {
    logger.error('Failed to query channel dispatch', { ...params, error: error.message });
    throw new Error(`Database error in getChannelDispatch: ${error.message}`);
  }

  return data ?? null;
}

/**
 * Updates atomic per-channel state in `syndication.channel_dispatches`.
 * Returns `true` if a row was matched and updated, `false` if no matching row existed.
 */
export async function updateChannelDispatch(
  db: SyndicationDbClient,
  params: {
    dispatchId: string;
    tenantId: string;
    idempotencyKey?: string;
    status: string;
    platformPostId?: string | null;
    platformUrl?: string | null;
    errorMessage?: string | null;
    attempt?: number;
    dispatchedAt?: string | null;
  },
): Promise<boolean> {
  const updates: Record<string, unknown> = {
    status: params.status,
  };
  if (params.platformPostId !== undefined) updates.platform_post_id = params.platformPostId;
  if (params.platformUrl !== undefined) updates.platform_url = params.platformUrl;
  if (params.errorMessage !== undefined) updates.error_message = params.errorMessage;
  if (params.attempt !== undefined) updates.attempt = params.attempt;
  if (params.dispatchedAt !== undefined) updates.dispatched_at = params.dispatchedAt;

  let query = db
    .from('channel_dispatches')
    .update(updates)
    .eq('tenant_id', params.tenantId);

  if (params.idempotencyKey) {
    query = query.eq('idempotency_key', params.idempotencyKey);
  } else {
    query = query.eq('id', params.dispatchId);
  }

  const { data, error } = await query.select('id');

  if (error) {
    logger.error('Failed to update channel dispatch', { dispatchId: params.dispatchId, error: error.message });
    throw new Error(`Database error in updateChannelDispatch: ${error.message}`);
  }

  return Array.isArray(data) && data.length > 0;
}

const MAX_POST_STATUS_SYNC_ATTEMPTS = 5;

function computeAggregatePostStatus(
  dispatches: Array<{ status: string }>,
): { targetStatus: string | null; publishedAt?: string } {
  const allPublished = dispatches.every((d) => d.status === 'published');
  const allTerminal = dispatches.every((d) => ['published', 'failed', 'skipped'].includes(d.status));
  const anyPublished = dispatches.some((d) => d.status === 'published');
  const allFailed = dispatches.every((d) => d.status === 'failed');

  if (allPublished) {
    return { targetStatus: 'published', publishedAt: new Date().toISOString() };
  }
  if (allFailed) {
    return { targetStatus: 'failed' };
  }
  if (allTerminal) {
    return { targetStatus: anyPublished ? 'partial_failure' : 'failed' };
  }
  if (anyPublished) {
    return { targetStatus: 'publishing' };
  }
  return { targetStatus: null };
}

/**
 * Synchronizes publication post status based on the aggregate status of its channel dispatches.
 * Uses optimistic concurrency control (status + updated_at CAS) and rereads on conflict so
 * concurrent channel completions cannot overwrite a newer `published` status with `publishing`.
 */
export async function syncPublicationPostStatus(
  db: SyndicationDbClient,
  postId: string,
  tenantId: string,
): Promise<string | null> {
  for (let attempt = 0; attempt < MAX_POST_STATUS_SYNC_ATTEMPTS; attempt++) {
    const { data: currentPost, error: postErr } = await db
      .from('publication_posts')
      .select('id, status, updated_at')
      .eq('id', postId)
      .eq('tenant_id', tenantId)
      .maybeSingle();

    if (postErr) {
      logger.error('Failed to read publication post for status sync', {
        postId,
        error: postErr.message,
      });
      throw new Error(`Database error in syncPublicationPostStatus: ${postErr.message}`);
    }

    if (!currentPost) {
      return null;
    }

    const { data: dispatches, error } = await db
      .from('channel_dispatches')
      .select('id, status')
      .eq('post_id', postId)
      .eq('tenant_id', tenantId);

    if (error) {
      logger.error('Failed to query channel dispatches for post status sync', {
        postId,
        error: error.message,
      });
      throw new Error(`Database error in syncPublicationPostStatus: ${error.message}`);
    }

    if (!dispatches || dispatches.length === 0) {
      return null;
    }

    const { targetStatus, publishedAt } = computeAggregatePostStatus(dispatches);
    if (!targetStatus) {
      return null;
    }

    // Never regress a terminal `published` post back to non-terminal `publishing`
    if (currentPost.status === 'published' && targetStatus === 'publishing') {
      return 'published';
    }

    if (currentPost.status === targetStatus) {
      return targetStatus;
    }

    const updatePayload: Record<string, unknown> = { status: targetStatus };
    if (publishedAt) {
      updatePayload.published_at = publishedAt;
    }

    let updateQuery = db
      .from('publication_posts')
      .update(updatePayload)
      .eq('id', postId)
      .eq('tenant_id', tenantId)
      .eq('status', currentPost.status);

    if (currentPost.updated_at !== undefined && currentPost.updated_at !== null) {
      updateQuery = updateQuery.eq('updated_at', currentPost.updated_at);
    }

    const { data: updatedRows, error: updateErr } = await updateQuery.select('id');

    if (updateErr) {
      logger.error('Failed to update publication post status', {
        postId,
        targetStatus,
        error: updateErr.message,
      });
      throw new Error(`Database error in syncPublicationPostStatus: ${updateErr.message}`);
    }

    if (Array.isArray(updatedRows) && updatedRows.length > 0) {
      return targetStatus;
    }

    // Another worker updated publication_posts concurrently; reread and recompute.
    logger.info('Retrying publication post status sync after concurrent update', {
      postId,
      attempt: attempt + 1,
      expectedStatus: currentPost.status,
      targetStatus,
    });
  }

  throw new Error(
    `Failed to converge publication_posts status for post ${postId} after ${MAX_POST_STATUS_SYNC_ATTEMPTS} attempts`,
  );
}

/**
 * Queries scheduled_at timestamps for queued/draft/publishing posts in a tenant
 * so the cadence slotter avoids colliding slots.
 */
export async function getScheduledPostTimestamps(
  db: SyndicationDbClient,
  tenantId: string,
  fromIso?: string,
): Promise<string[]> {
  let query = db
    .from('publication_posts')
    .select('scheduled_at')
    .eq('tenant_id', tenantId)
    .not('scheduled_at', 'is', null);

  if (fromIso) {
    query = query.gte('scheduled_at', fromIso);
  }

  const { data, error } = await query;
  if (error) {
    logger.error('Failed to query scheduled publication post timestamps', {
      tenantId,
      error: error.message,
    });
    throw new Error(`Database error in getScheduledPostTimestamps: ${error.message}`);
  }

  return ((data ?? []) as Array<{ scheduled_at?: string | null }>)
    .map((row) => row.scheduled_at)
    .filter((ts): ts is string => typeof ts === 'string' && ts.length > 0);
}

/**
 * Halts a publication post due to a pre-broadcast Trust Score gate failure,
 * setting `status = 'trust_halted'` and recording the exact trust-pillar reason
 * in `error_log`.
 */
export async function haltPublicationPostForTrust(
  db: SyndicationDbClient,
  tenantId: string,
  postId: string,
  errorLog: string,
): Promise<void> {
  const { error } = await db
    .from('publication_posts')
    .update({
      status: 'trust_halted',
      error_log: errorLog,
    })
    .eq('id', postId)
    .eq('tenant_id', tenantId);

  if (error) {
    logger.error('Failed to halt publication post for trust gate failure', {
      tenantId,
      postId,
      error: error.message,
    });
    throw new Error(`Database error in haltPublicationPostForTrust: ${error.message}`);
  }
}

/**
 * Atomically halts a publication post (`status = 'trust_halted'`, `error_log`)
 * and marks the triggering channel dispatch `skipped`.
 * Uses the `syndication.halt_post_for_trust` RPC when available so both writes
 * commit or roll back together; verifies matched rows otherwise.
 */
export async function haltPostForTrustAtomic(
  db: SyndicationDbClient,
  params: {
    dispatchId: string;
    tenantId: string;
    postId: string;
    idempotencyKey: string;
    attempt: number;
    errorLog: string;
  },
): Promise<boolean> {
  if (typeof db.rpc === 'function') {
    const { data, error } = await db.rpc('halt_post_for_trust', {
      p_tenant_id: params.tenantId,
      p_post_id: params.postId,
      p_idempotency_key: params.idempotencyKey,
      p_attempt: params.attempt,
      p_error_log: params.errorLog,
    });

    if (error) {
      logger.error('Atomic halt_post_for_trust RPC failed', {
        tenantId: params.tenantId,
        postId: params.postId,
        dispatchId: params.dispatchId,
        error: error.message,
      });
      throw new Error(`Database error in haltPostForTrustAtomic: ${error.message}`);
    }

    return Boolean((data as { halted?: boolean } | null)?.halted);
  }

  await haltPublicationPostForTrust(db, params.tenantId, params.postId, params.errorLog);
  return updateChannelDispatch(db, {
    dispatchId: params.dispatchId,
    tenantId: params.tenantId,
    idempotencyKey: params.idempotencyKey,
    status: 'skipped',
    attempt: params.attempt,
    errorMessage: params.errorLog,
  });
}

/**
 * Queries queued publication posts whose `scheduled_at` is due on or before `cutoffIso`.
 */
export async function getDueScheduledPosts(
  db: SyndicationDbClient,
  cutoffIso: string,
): Promise<PublicationPost[]> {
  const { data, error } = await db
    .from('publication_posts')
    .select('*')
    .eq('status', 'queued')
    .not('scheduled_at', 'is', null)
    .lte('scheduled_at', cutoffIso);

  if (error) {
    logger.error('Failed to query due scheduled publication posts', {
      cutoffIso,
      error: error.message,
    });
    throw new Error(`Database error in getDueScheduledPosts: ${error.message}`);
  }

  return (data ?? []) as PublicationPost[];
}

/**
 * Marks a queued publication post as `publishing` after its due dispatches are
 * accepted by `SYNDICATION_QUEUE` (CAS on `status = 'queued'`).
 */
export async function markScheduledPostEnqueued(
  db: SyndicationDbClient,
  tenantId: string,
  postId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('publication_posts')
    .update({ status: 'publishing' })
    .eq('id', postId)
    .eq('tenant_id', tenantId)
    .eq('status', 'queued')
    .select('id');

  if (error) {
    logger.error('Failed to mark scheduled post enqueued', {
      tenantId,
      postId,
      error: error.message,
    });
    throw new Error(`Database error in markScheduledPostEnqueued: ${error.message}`);
  }

  return Array.isArray(data) && data.length > 0;
}
