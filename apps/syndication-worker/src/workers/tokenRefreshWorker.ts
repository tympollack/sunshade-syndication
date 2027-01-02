import type { SocialPlatform } from '@digitalcanopy/syndication-core';
import type { WorkerEnv } from '../types.js';
import { logger } from '../lib/logger.js';
import {
  applyVaultTokensToCredentials,
  getSyndicationDbClient,
  readChannelSecrets,
  upsertChannelSecrets,
  type SyndicationDbClient,
} from '../lib/supabase.js';

export const OAUTH_EXPIRY_HORIZON_MS = 7 * 24 * 60 * 60 * 1000; // 7 days default
export const SHORT_LIVED_HORIZON_MS = 2 * 60 * 60 * 1000; // 2 hours for X / Bluesky

export interface ChannelConnectionRecord {
  id: string;
  tenant_id: string;
  platform: SocialPlatform;
  account_handle: string;
  account_urn?: string | null;
  status: string;
  token_expires_at: string | null;
  updated_at?: string | null;
  access_token_secret_id?: string | null;
  refresh_token_secret_id?: string | null;
  encrypted_credentials?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface RefreshTokenResult {
  success: boolean;
  accessToken?: string;
  refreshToken?: string;
  pageAccessToken?: string;
  tokenExpiresAt?: string;
  isPermanentAuthFailure?: boolean;
  error?: string;
}

export type FetchFunction = typeof fetch;

export interface TokenRefreshDeps {
  db?: SyndicationDbClient;
  fetchFn?: FetchFunction;
  now?: () => Date;
  horizonMs?: number;
}

export interface TokenRefreshSummary {
  scanned: number;
  refreshed: number;
  expired: number;
  failed: number;
  skipped: number;
}

/**
 * Refreshes an expiring LinkedIn OAuth 2.0 access token using refresh_token grant.
 */
export async function refreshLinkedInOAuth(
  credentials: Record<string, unknown>,
  fetchFn: FetchFunction = fetch,
): Promise<RefreshTokenResult> {
  const refreshToken = String(credentials['refreshToken'] ?? '');
  const clientId = String(credentials['clientId'] ?? '');
  const clientSecret = String(credentials['clientSecret'] ?? '');

  if (!refreshToken || !clientId || !clientSecret) {
    return {
      success: false,
      isPermanentAuthFailure: true,
      error: 'Missing LinkedIn refreshToken, clientId, or clientSecret in credentials',
    };
  }

  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
  });

  try {
    const res = await fetchFn('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    if (!res.ok) {
      const isAuthErr = res.status === 400 || res.status === 401;
      return {
        success: false,
        isPermanentAuthFailure: isAuthErr,
        error: `LinkedIn token refresh HTTP ${res.status}`,
      };
    }

    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
      refresh_token?: string;
    };

    if (!data.access_token) {
      return { success: false, error: 'LinkedIn response omitted access_token' };
    }

    const expiresInSec = data.expires_in ?? 5184000; // default 60 days
    const tokenExpiresAt = new Date(Date.now() + expiresInSec * 1000).toISOString();

    return {
      success: true,
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? refreshToken,
      tokenExpiresAt,
    };
  } catch (err) {
    return {
      success: false,
      isPermanentAuthFailure: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Refreshes an expiring X (Twitter) OAuth 2.0 user access token.
 */
export async function refreshXOAuth(
  credentials: Record<string, unknown>,
  fetchFn: FetchFunction = fetch,
): Promise<RefreshTokenResult> {
  const refreshToken = String(credentials['refreshToken'] ?? '');
  const clientId = String(credentials['clientId'] ?? '');
  const clientSecret = String(credentials['clientSecret'] ?? '');

  if (!refreshToken || !clientId) {
    return {
      success: false,
      isPermanentAuthFailure: true,
      error: 'Missing X refreshToken or clientId in credentials',
    };
  }

  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
  });

  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
  };

  if (clientSecret) {
    const basicAuth = btoa(`${clientId}:${clientSecret}`);
    headers['Authorization'] = `Basic ${basicAuth}`;
  }

  try {
    const res = await fetchFn('https://api.twitter.com/2/oauth2/token', {
      method: 'POST',
      headers,
      body: params.toString(),
    });

    if (!res.ok) {
      const isAuthErr = res.status === 400 || res.status === 401;
      return {
        success: false,
        isPermanentAuthFailure: isAuthErr,
        error: `X token refresh HTTP ${res.status}`,
      };
    }

    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
      refresh_token?: string;
    };

    if (!data.access_token) {
      return { success: false, error: 'X response omitted access_token' };
    }

    const expiresInSec = data.expires_in ?? 7200; // default 2 hours
    const tokenExpiresAt = new Date(Date.now() + expiresInSec * 1000).toISOString();

    return {
      success: true,
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? refreshToken,
      tokenExpiresAt,
    };
  } catch (err) {
    return {
      success: false,
      isPermanentAuthFailure: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Exchanges a short/expiring Meta Graph User access token for a 60-day long-lived token.
 * Uses HTTP POST with request body to avoid embedding client secrets and tokens in URLs.
 */
export async function refreshMetaOAuth(
  credentials: Record<string, unknown>,
  fetchFn: FetchFunction = fetch,
): Promise<RefreshTokenResult> {
  const userAccessToken = String(
    credentials['userAccessToken'] ?? credentials['accessToken'] ?? credentials['pageAccessToken'] ?? '',
  );
  const clientId = String(credentials['clientId'] ?? '');
  const clientSecret = String(credentials['clientSecret'] ?? '');
  const pageId = String(credentials['pageId'] ?? '');

  if (!userAccessToken || !clientId || !clientSecret) {
    return {
      success: false,
      isPermanentAuthFailure: true,
      error: 'Missing Meta accessToken, clientId, or clientSecret in credentials',
    };
  }

  const params = new URLSearchParams({
    grant_type: 'fb_exchange_token',
    client_id: clientId,
    client_secret: clientSecret,
    fb_exchange_token: userAccessToken,
  });

  try {
    const res = await fetchFn('https://graph.facebook.com/v21.0/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    if (!res.ok) {
      const isAuthErr = res.status === 400 || res.status === 401;
      return {
        success: false,
        isPermanentAuthFailure: isAuthErr,
        error: `Meta token refresh HTTP ${res.status}`,
      };
    }

    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
    };

    if (!data.access_token) {
      return { success: false, error: 'Meta response omitted access_token' };
    }

    const longLivedUserToken = data.access_token;
    let pageAccessToken: string | undefined;

    // If pageId is provided, fetch the page token using the new long-lived user token
    if (pageId && pageId !== 'me') {
      try {
        const pageRes = await fetchFn(`https://graph.facebook.com/v21.0/${pageId}?fields=access_token`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${longLivedUserToken}` },
        });
        if (pageRes.ok) {
          const pageData = (await pageRes.json()) as { access_token?: string };
          if (pageData.access_token) {
            pageAccessToken = pageData.access_token;
          }
        }
      } catch {
        // Fall back gracefully to user token
      }
    }

    const expiresInSec = data.expires_in ?? 5184000; // default 60 days
    const tokenExpiresAt = new Date(Date.now() + expiresInSec * 1000).toISOString();

    return {
      success: true,
      accessToken: longLivedUserToken,
      ...(pageAccessToken ? { pageAccessToken } : {}),
      tokenExpiresAt,
    };
  } catch (err) {
    return {
      success: false,
      isPermanentAuthFailure: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Refreshes an AT Protocol / Bluesky session using `com.atproto.server.refreshSession`.
 */
export async function refreshBlueskySession(
  credentials: Record<string, unknown>,
  fetchFn: FetchFunction = fetch,
): Promise<RefreshTokenResult> {
  const pdsUrl = String(credentials['service'] ?? 'https://bsky.social');
  const refreshJwt = String(credentials['refreshJwt'] ?? '');

  if (!refreshJwt) {
    return {
      success: false,
      isPermanentAuthFailure: true,
      error: 'Missing Bluesky refreshJwt in credentials',
    };
  }

  try {
    const res = await fetchFn(`${pdsUrl}/xrpc/com.atproto.server.refreshSession`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${refreshJwt}`,
      },
    });

    if (!res.ok) {
      const isAuthErr = res.status === 400 || res.status === 401;
      return {
        success: false,
        isPermanentAuthFailure: isAuthErr,
        error: `Bluesky session refresh HTTP ${res.status}`,
      };
    }

    const data = (await res.json()) as {
      accessJwt?: string;
      refreshJwt?: string;
    };

    if (!data.accessJwt) {
      return { success: false, error: 'Bluesky response omitted accessJwt' };
    }

    const tokenExpiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

    return {
      success: true,
      accessToken: data.accessJwt,
      refreshToken: data.refreshJwt ?? refreshJwt,
      tokenExpiresAt,
    };
  } catch (err) {
    return {
      success: false,
      isPermanentAuthFailure: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Dispatches refresh token requests to the appropriate platform handler.
 */
export async function dispatchTokenRefresh(
  platform: SocialPlatform,
  credentials: Record<string, unknown>,
  fetchFn: FetchFunction = fetch,
): Promise<RefreshTokenResult> {
  switch (platform) {
    case 'linkedin':
      return refreshLinkedInOAuth(credentials, fetchFn);
    case 'x':
      return refreshXOAuth(credentials, fetchFn);
    case 'meta':
      return refreshMetaOAuth(credentials, fetchFn);
    case 'bluesky':
      return refreshBlueskySession(credentials, fetchFn);
    default:
      return {
        success: false,
        isPermanentAuthFailure: false,
        error: `No OAuth refresh handler implemented for platform: ${platform}`,
      };
  }
}

/**
 * Maps refreshed tokens to the exact credential keys consumed by each platform adapter.
 */
export function buildUpdatedCredentials(
  platform: SocialPlatform,
  existingCreds: Record<string, unknown>,
  refreshResult: RefreshTokenResult,
): Record<string, unknown> {
  const updated: Record<string, unknown> = {
    ...existingCreds,
    accessToken: refreshResult.accessToken,
  };

  if (refreshResult.refreshToken) {
    updated['refreshToken'] = refreshResult.refreshToken;
  }

  if (platform === 'bluesky') {
    // BlueskyAdapter consumes `accessJwt`; refreshBlueskySession consumes `refreshJwt`
    updated['accessJwt'] = refreshResult.accessToken;
    if (refreshResult.refreshToken) {
      updated['refreshJwt'] = refreshResult.refreshToken;
    }
  } else if (platform === 'x') {
    // XTwitterAdapter consumes `bearerToken`
    updated['bearerToken'] = refreshResult.accessToken;
  } else if (platform === 'meta') {
    // MetaGraphAdapter consumes `pageAccessToken`
    if (refreshResult.pageAccessToken) {
      updated['pageAccessToken'] = refreshResult.pageAccessToken;
    } else if (!existingCreds['pageAccessToken'] || existingCreds['userAccessToken']) {
      updated['pageAccessToken'] = refreshResult.accessToken;
    }
    updated['userAccessToken'] = refreshResult.accessToken;
  }

  return updated;
}

/**
 * Scheduled OAuth token expiry scanner.
 * Scans `syndication.channel_connections` for active connections expiring
 * on or before the horizon and refreshes them.
 */
export async function handleTokenRefreshCron(
  env: WorkerEnv,
  deps: TokenRefreshDeps = {},
): Promise<TokenRefreshSummary> {
  const summary: TokenRefreshSummary = {
    scanned: 0,
    refreshed: 0,
    expired: 0,
    failed: 0,
    skipped: 0,
  };

  const db = deps.db ?? (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY ? getSyndicationDbClient(env) : undefined);
  if (!db) {
    logger.info('Token refresh scanner skipped: database client not configured');
    return summary;
  }

  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ? deps.now() : new Date();
  const horizonMs = deps.horizonMs ?? OAUTH_EXPIRY_HORIZON_MS;
  const cutoffIso = new Date(now.getTime() + horizonMs).toISOString();

  // Query active channel connections expiring on or before the horizon
  const { data, error } = await db
    .from('channel_connections')
    .select('id, tenant_id, platform, account_handle, account_urn, status, token_expires_at, updated_at, access_token_secret_id, refresh_token_secret_id, encrypted_credentials, metadata')
    .eq('status', 'active')
    .not('token_expires_at', 'is', null)
    .lte('token_expires_at', cutoffIso);

  if (error) {
    logger.error('Failed to scan expiring OAuth tokens', { error: error.message });
    throw new Error(`Database error in handleTokenRefreshCron: ${error.message}`);
  }

  const expiringConnections = (data ?? []) as ChannelConnectionRecord[];
  summary.scanned = expiringConnections.length;

  logger.info('Commencing OAuth token expiry refresh cycle', {
    scannedCount: summary.scanned,
    cutoffIso,
  });

  for (const conn of expiringConnections) {
    let creds: Record<string, unknown> = { ...(conn.encrypted_credentials ?? {}) };
    const hasVaultSecret = Boolean(conn.access_token_secret_id || conn.refresh_token_secret_id);

    if (hasVaultSecret && typeof db.rpc === 'function') {
      try {
        const vaultRow = await readChannelSecrets(db, conn.id);
        if (!vaultRow || vaultRow.tenant_id !== conn.tenant_id) {
          summary.skipped += 1;
          logger.warn('Skipping channel connection refresh: Vault secret record missing or tenant mismatch', {
            connectionId: conn.id,
            platform: conn.platform,
            accountHandle: conn.account_handle,
          });
          continue;
        }
        creds = applyVaultTokensToCredentials(
          conn.platform,
          creds,
          vaultRow.access_token,
          vaultRow.refresh_token,
        );
      } catch (vaultErr) {
        summary.failed += 1;
        logger.error('Failed to load Vault secrets during token refresh', {
          connectionId: conn.id,
          platform: conn.platform,
          error: vaultErr instanceof Error ? vaultErr.message : String(vaultErr),
        });
        continue;
      }
    }

    if (Object.keys(creds).length === 0) {
      summary.skipped += 1;
      logger.warn('Skipping channel connection refresh: no credentials stored in record', {
        connectionId: conn.id,
        platform: conn.platform,
        accountHandle: conn.account_handle,
      });
      continue;
    }

    const refreshResult = await dispatchTokenRefresh(conn.platform, creds, fetchFn);

    if (refreshResult.success && refreshResult.accessToken && refreshResult.tokenExpiresAt) {
      if (typeof db.rpc === 'function') {
        try {
          // For Meta, store pageAccessToken in access_token and renewable userAccessToken in refresh_token.
          const accessTokenToStore =
            conn.platform === 'meta'
              ? (refreshResult.pageAccessToken ?? refreshResult.accessToken)
              : refreshResult.accessToken;
          const refreshTokenToStore =
            conn.platform === 'meta'
              ? refreshResult.accessToken
              : refreshResult.refreshToken;
          const rpcResult = await upsertChannelSecrets(db, {
            connectionId: conn.id,
            accessToken: accessTokenToStore,
            refreshToken: refreshTokenToStore,
            tokenExpiresAt: refreshResult.tokenExpiresAt,
            status: 'active',
            expectedTokenExpiresAt: conn.token_expires_at,
            expectedUpdatedAt: conn.updated_at,
          });
          if (!rpcResult?.updated) {
            summary.skipped += 1;
            logger.info('Skipped saving refreshed Vault credentials because connection changed concurrently', {
              connectionId: conn.id,
              platform: conn.platform,
              accountHandle: conn.account_handle,
              reason: rpcResult?.reason,
            });
          } else {
            summary.refreshed += 1;
            logger.info('Successfully refreshed OAuth token in Supabase Vault', {
              connectionId: conn.id,
              platform: conn.platform,
              accountHandle: conn.account_handle,
              newTokenExpiresAt: refreshResult.tokenExpiresAt,
            });
          }
        } catch (rpcErr) {
          summary.failed += 1;
          logger.error('Failed to persist refreshed credentials via Vault RPC', {
            connectionId: conn.id,
            platform: conn.platform,
            error: rpcErr instanceof Error ? rpcErr.message : String(rpcErr),
          });
        }
        continue;
      }

      const updatedCredentials = buildUpdatedCredentials(conn.platform, creds, refreshResult);

      let updateQuery = db
        .from('channel_connections')
        .update({
          token_expires_at: refreshResult.tokenExpiresAt,
          encrypted_credentials: updatedCredentials,
          status: 'active',
        })
        .eq('id', conn.id)
        .eq('tenant_id', conn.tenant_id)
        .eq('status', 'active');

      if (conn.token_expires_at !== null) {
        updateQuery = updateQuery.eq('token_expires_at', conn.token_expires_at);
      }
      if (conn.updated_at !== undefined && conn.updated_at !== null) {
        updateQuery = updateQuery.eq('updated_at', conn.updated_at);
      }

      const { data: updatedRows, error: updateErr } = await updateQuery.select('id');

      if (updateErr) {
        summary.failed += 1;
        logger.error('Failed to update refreshed credentials in database', {
          connectionId: conn.id,
          platform: conn.platform,
          error: updateErr.message,
        });
      } else if (!updatedRows || updatedRows.length === 0) {
        summary.skipped += 1;
        logger.info('Skipped saving refreshed credentials because connection changed concurrently', {
          connectionId: conn.id,
          platform: conn.platform,
          accountHandle: conn.account_handle,
        });
      } else {
        summary.refreshed += 1;
        logger.info('Successfully refreshed OAuth token for connection', {
          connectionId: conn.id,
          platform: conn.platform,
          accountHandle: conn.account_handle,
          newTokenExpiresAt: refreshResult.tokenExpiresAt,
        });
      }
      continue;
    }

    if (refreshResult.isPermanentAuthFailure) {
      if (typeof db.rpc === 'function' && hasVaultSecret) {
        try {
          const rpcResult = await upsertChannelSecrets(db, {
            connectionId: conn.id,
            status: 'expired',
            expectedTokenExpiresAt: conn.token_expires_at,
            expectedUpdatedAt: conn.updated_at,
          });
          if (!rpcResult?.updated) {
            summary.skipped += 1;
            logger.info('Skipped marking Vault connection expired because credentials changed concurrently', {
              connectionId: conn.id,
              platform: conn.platform,
              accountHandle: conn.account_handle,
              reason: rpcResult?.reason,
            });
          } else {
            summary.expired += 1;
            logger.warn('OAuth refresh token rejected permanently; marked connection expired', {
              connectionId: conn.id,
              platform: conn.platform,
              accountHandle: conn.account_handle,
              reason: refreshResult.error,
            });
          }
        } catch (rpcErr) {
          summary.failed += 1;
          logger.error('Failed to mark Vault connection expired via RPC', {
            connectionId: conn.id,
            error: rpcErr instanceof Error ? rpcErr.message : String(rpcErr),
          });
        }
        continue;
      }

      let expireQuery = db
        .from('channel_connections')
        .update({ status: 'expired' })
        .eq('id', conn.id)
        .eq('tenant_id', conn.tenant_id)
        .eq('status', 'active');

      if (conn.token_expires_at !== null) {
        expireQuery = expireQuery.eq('token_expires_at', conn.token_expires_at);
      }
      if (conn.updated_at !== undefined && conn.updated_at !== null) {
        expireQuery = expireQuery.eq('updated_at', conn.updated_at);
      }

      const { data: expiredRows, error: expireErr } = await expireQuery.select('id');

      if (expireErr) {
        summary.failed += 1;
        logger.error('Failed to mark connection expired', {
          connectionId: conn.id,
          error: expireErr.message,
        });
      } else if (!expiredRows || expiredRows.length === 0) {
        summary.skipped += 1;
        logger.info('Skipped marking connection expired because credentials changed concurrently', {
          connectionId: conn.id,
          platform: conn.platform,
          accountHandle: conn.account_handle,
        });
      } else {
        summary.expired += 1;
        logger.warn('OAuth refresh token rejected permanently; marked connection expired', {
          connectionId: conn.id,
          platform: conn.platform,
          accountHandle: conn.account_handle,
          reason: refreshResult.error,
        });
      }
      continue;
    }

    // Transient failure (network/5xx) — keep active, will retry on next cron
    summary.failed += 1;
    logger.error('Transient failure during OAuth refresh; will retry on next cycle', {
      connectionId: conn.id,
      platform: conn.platform,
      accountHandle: conn.account_handle,
      error: refreshResult.error,
    });
  }

  logger.info('Completed OAuth token expiry refresh cycle', {
    ...summary,
    cutoffIso,
  });

  return summary;
}
