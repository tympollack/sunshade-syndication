import type { ChannelDispatchJob, SocialPlatform } from '@digitalcanopy/syndication-core';
import type { WorkerEnv } from '../types.js';
import type { DispatchResult, SocialAdapter } from '../adapters/types.js';
import { BlueskyAdapter } from '../adapters/bluesky.js';
import { LinkedInAdapter } from '../adapters/linkedin.js';
import { XTwitterAdapter } from '../adapters/xTwitter.js';
import { MetaGraphAdapter } from '../adapters/metaGraph.js';
import { logger } from '../lib/logger.js';
import { LinksClient } from '../lib/linksClient.js';
import { evaluateAndPrepareDispatchLink } from '../services/linkTrustGate.js';
import {
  applyVaultTokensToCredentials,
  getChannelConnectionById,
  getChannelDispatch,
  getSyndicationDbClient,
  haltPostForTrustAtomic,
  readChannelSecrets,
  syncPublicationPostStatus,
  updateChannelDispatch,
  type SyndicationDbClient,
} from '../lib/supabase.js';

export interface QueueMessageHandle<T = ChannelDispatchJob> {
  readonly id?: string;
  readonly body: T;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface DispatchOutcome {
  dispatchId: string;
  platform: SocialPlatform;
  channelConnectionId: string;
  action: 'acked' | 'retried' | 'failed';
  result: DispatchResult;
}

export type AdapterRegistry = Record<SocialPlatform, SocialAdapter>;

export function createDefaultAdapters(): AdapterRegistry {
  return {
    bluesky: new BlueskyAdapter(),
    linkedin: new LinkedInAdapter(),
    x: new XTwitterAdapter(),
    meta: new MetaGraphAdapter(),
  };
}

export interface ProcessDispatchDeps {
  adapters?: AdapterRegistry;
  db?: SyndicationDbClient;
  linksClient?: LinksClient;
  trustScoreThreshold?: number;
  r2Bucket?: R2Bucket;
  now?: () => number;
  allowMockMode?: boolean;
  resolveCredentials?: (job: ChannelDispatchJob) => Promise<Record<string, unknown> | null>;
  onChannelAuthFailure?: (job: ChannelDispatchJob, result: DispatchResult) => Promise<void>;
}

async function resolveJobCredentials(
  job: ChannelDispatchJob,
  deps: ProcessDispatchDeps,
): Promise<{ credentials: Record<string, unknown> | null; error?: string; statusCode?: number }> {
  if (deps.resolveCredentials) {
    const resolved = await deps.resolveCredentials(job);
    if (!resolved || Object.keys(resolved).length === 0) {
      return {
        credentials: null,
        error: `No credentials available for ${job.platform} connection ${job.channel_connection_id}`,
      };
    }
    return { credentials: resolved };
  }

  if (!deps.db) {
    return { credentials: null };
  }

  const connection = await getChannelConnectionById(
    deps.db,
    job.tenant_id,
    job.channel_connection_id,
  );

  if (!connection) {
    return {
      credentials: null,
      error: `Channel connection ${job.channel_connection_id} not found for tenant ${job.tenant_id}`,
    };
  }

  if (connection.status !== 'active') {
    return {
      credentials: null,
      error: `Channel connection ${job.channel_connection_id} is not active (status: ${connection.status})`,
    };
  }

  const hasVaultSecret = Boolean(
    connection.access_token_secret_id || connection.refresh_token_secret_id,
  );
  let credentials: Record<string, unknown> = { ...(connection.encrypted_credentials ?? {}) };

  if (hasVaultSecret) {
    if (typeof deps.db.rpc !== 'function') {
      return {
        credentials: null,
        error: `Vault RPC unavailable for channel connection ${job.channel_connection_id}`,
      };
    }

    const vaultRow = await readChannelSecrets(deps.db, job.channel_connection_id);
    if (!vaultRow || vaultRow.tenant_id !== job.tenant_id) {
      return {
        credentials: null,
        error: `Vault secrets not found for channel connection ${job.channel_connection_id} and tenant ${job.tenant_id}`,
      };
    }

    if (!vaultRow.access_token && !vaultRow.refresh_token) {
      return {
        credentials: null,
        error: `Channel connection ${job.channel_connection_id} (${job.platform}) has empty Vault secrets`,
      };
    }

    credentials = applyVaultTokensToCredentials(
      job.platform,
      credentials,
      vaultRow.access_token,
      vaultRow.refresh_token,
    );
  }

  if (Object.keys(credentials).length === 0) {
    return {
      credentials: null,
      error: `Channel connection ${job.channel_connection_id} (${job.platform}) has no stored credentials`,
    };
  }
  if (connection.account_handle && credentials['accountHandle'] === undefined) {
    credentials['accountHandle'] = connection.account_handle;
  }
  if (connection.account_urn && credentials['accountUrn'] === undefined) {
    credentials['accountUrn'] = connection.account_urn;
  }
  if (
    job.platform === 'bluesky' &&
    credentials['did'] === undefined &&
    typeof connection.account_urn === 'string' &&
    connection.account_urn.startsWith('did:')
  ) {
    credentials['did'] = connection.account_urn;
  }

  return { credentials };
}

/**
 * Processes a batch of per-channel dispatch messages with strict fault isolation.
 * A retryable failure (e.g. HTTP 429 on LinkedIn) invokes `message.retry()` ONLY for that
 * message, while independent channels (e.g. Bluesky, X) call `message.ack()` and are never duplicated.
 * Honoring `scheduled_for` timestamps defers execution without cross-posting early,
 * and checking atomic states in `channel_dispatches` prevents duplicate cross-posting on retry.
 */
export async function processDispatchBatch(
  messages: ReadonlyArray<QueueMessageHandle<ChannelDispatchJob>>,
  deps: ProcessDispatchDeps = {},
): Promise<DispatchOutcome[]> {
  const adapters = deps.adapters ?? createDefaultAdapters();
  const outcomes: DispatchOutcome[] = [];

  for (const message of messages) {
    const job = message.body;

    // 1. Scheduled Cadence Guard: honor scheduled_for timestamps
    if (job.scheduled_for) {
      const scheduledTime = new Date(job.scheduled_for).getTime();
      const currentTime = deps.now ? deps.now() : Date.now();
      if (Number.isNaN(scheduledTime)) {
        logger.warn('Invalid scheduled_for timestamp; proceeding with immediate dispatch', {
          dispatchId: job.dispatch_id,
          scheduledFor: job.scheduled_for,
        });
      } else if (scheduledTime > currentTime) {
        const delaySeconds = Math.max(1, Math.min(900, Math.ceil((scheduledTime - currentTime) / 1000)));
        logger.info('Channel dispatch scheduled for future; delaying message in queue', {
          dispatchId: job.dispatch_id,
          postId: job.post_id,
          platform: job.platform,
          scheduledFor: job.scheduled_for,
          delaySeconds,
        });
        message.retry({ delaySeconds });
        outcomes.push({
          dispatchId: job.dispatch_id,
          platform: job.platform,
          channelConnectionId: job.channel_connection_id,
          action: 'retried',
          result: {
            success: false,
            retryable: true,
            error: `Scheduled for future execution at ${job.scheduled_for}`,
          },
        });
        continue;
      }
    }

    // 2. Atomic per-channel idempotency check in channel_dispatches
    let existing: { status: string; platform_post_id?: string | null; platform_url?: string | null; attempt?: number } | null = null;

    if (deps.db) {
      try {
        existing = await getChannelDispatch(deps.db, {
          dispatchId: job.dispatch_id,
          tenantId: job.tenant_id,
          idempotencyKey: job.idempotency_key,
        });
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        logger.warn('Failed to verify existing dispatch state; retrying instead of risking duplicate broadcast', {
          dispatchId: job.dispatch_id,
          error: errorMsg,
        });
        message.retry({ delaySeconds: 15 });
        outcomes.push({
          dispatchId: job.dispatch_id,
          platform: job.platform,
          channelConnectionId: job.channel_connection_id,
          action: 'retried',
          result: {
            success: false,
            retryable: true,
            error: `Failed to verify dispatch state: ${errorMsg}`,
          },
        });
        continue;
      }

      if (!existing) {
        logger.warn('Channel dispatch row does not exist yet; retrying message instead of acking', {
          dispatchId: job.dispatch_id,
          postId: job.post_id,
          idempotencyKey: job.idempotency_key,
        });
        message.retry({ delaySeconds: 5 });
        outcomes.push({
          dispatchId: job.dispatch_id,
          platform: job.platform,
          channelConnectionId: job.channel_connection_id,
          action: 'retried',
          result: {
            success: false,
            retryable: true,
            error: 'Channel dispatch row not yet visible',
          },
        });
        continue;
      }

      if (existing.status === 'published') {
        logger.info('Channel dispatch already published; skipping duplicate broadcast and acking', {
          dispatchId: job.dispatch_id,
          postId: job.post_id,
          platform: job.platform,
          platformPostId: existing.platform_post_id,
        });
        message.ack();
        outcomes.push({
          dispatchId: job.dispatch_id,
          platform: job.platform,
          channelConnectionId: job.channel_connection_id,
          action: 'acked',
          result: {
            success: true,
            retryable: false,
            platformPostId: existing.platform_post_id ?? undefined,
            platformUrl: existing.platform_url ?? undefined,
          },
        });
        continue;
      }

      if (existing.status === 'skipped') {
        logger.info('Channel dispatch marked skipped; acking without broadcast', {
          dispatchId: job.dispatch_id,
          postId: job.post_id,
          platform: job.platform,
        });
        message.ack();
        outcomes.push({
          dispatchId: job.dispatch_id,
          platform: job.platform,
          channelConnectionId: job.channel_connection_id,
          action: 'acked',
          result: {
            success: false,
            retryable: false,
            error: 'Channel dispatch skipped',
          },
        });
        continue;
      }
    }

    const currentAttempt = Math.max(job.attempt, existing?.attempt ?? 1);
    const adapter = adapters[job.platform];

    if (!adapter) {
      logger.error('No adapter registered for platform; acking to prevent retry loop', {
        dispatchId: job.dispatch_id,
        platform: job.platform,
      });

      if (deps.db) {
        try {
          const updated = await updateChannelDispatch(deps.db, {
            dispatchId: job.dispatch_id,
            tenantId: job.tenant_id,
            idempotencyKey: job.idempotency_key,
            status: 'failed',
            attempt: currentAttempt,
            errorMessage: `Unsupported platform: ${job.platform}`,
          });
          if (!updated) {
            message.retry({ delaySeconds: 5 });
            outcomes.push({
              dispatchId: job.dispatch_id,
              platform: job.platform,
              channelConnectionId: job.channel_connection_id,
              action: 'retried',
              result: {
                success: false,
                retryable: true,
                error: 'Channel dispatch row missing while recording unsupported platform',
              },
            });
            continue;
          }
          await syncPublicationPostStatus(deps.db, job.post_id, job.tenant_id);
        } catch (dbErr) {
          logger.error('Failed to update channel dispatch status in DB for missing adapter', {
            dispatchId: job.dispatch_id,
            error: dbErr instanceof Error ? dbErr.message : String(dbErr),
          });
        }
      }

      message.ack();
      outcomes.push({
        dispatchId: job.dispatch_id,
        platform: job.platform,
        channelConnectionId: job.channel_connection_id,
        action: 'failed',
        result: {
          success: false,
          retryable: false,
          error: `Unsupported platform: ${job.platform}`,
        },
      });
      continue;
    }

    // 3. Pre-broadcast @digitalcanopy/links Trust Score gate & channel shortlink injection
    // Runs BEFORE loading/decrypting Vault credentials so low-trust URLs never touch secrets.
    let dispatchText = job.payload.text;
    let dispatchLinkUrl = job.payload.linkUrl;
    let dispatchThreadChunks = job.payload.threadChunks;
    const canonicalUrl = job.payload.canonicalUrl ?? job.payload.linkUrl;

    if (deps.linksClient && canonicalUrl) {
      const gateResult = await evaluateAndPrepareDispatchLink({
        platform: job.platform,
        canonicalUrl,
        currentText: dispatchText,
        currentLinkUrl: dispatchLinkUrl,
        currentThreadChunks: dispatchThreadChunks,
        postId: job.post_id,
        tenantId: job.tenant_id,
        title: job.payload.title,
        threshold: deps.trustScoreThreshold,
        linksClient: deps.linksClient,
      });

      if (!gateResult.allowed) {
        if (gateResult.transient) {
          logger.warn('Trust check temporarily unavailable; retrying dispatch before external broadcast', {
            dispatchId: job.dispatch_id,
            postId: job.post_id,
            platform: job.platform,
            reason: gateResult.reason,
          });
          message.retry({ delaySeconds: 30 });
          outcomes.push({
            dispatchId: job.dispatch_id,
            platform: job.platform,
            channelConnectionId: job.channel_connection_id,
            action: 'retried',
            result: {
              success: false,
              retryable: true,
              error: gateResult.reason,
            },
          });
          continue;
        }

        logger.error('Halting dispatch due to pre-broadcast Trust Score gate failure', {
          dispatchId: job.dispatch_id,
          postId: job.post_id,
          platform: job.platform,
          reason: gateResult.reason,
        });

        if (deps.db) {
          let haltedDurably = false;
          try {
            haltedDurably = await haltPostForTrustAtomic(deps.db, {
              dispatchId: job.dispatch_id,
              tenantId: job.tenant_id,
              postId: job.post_id,
              idempotencyKey: job.idempotency_key,
              attempt: currentAttempt,
              errorLog: gateResult.reason,
            });
          } catch (dbErr) {
            const errorMsg = dbErr instanceof Error ? dbErr.message : String(dbErr);
            logger.error('Failed to persist trust_halted status in DB; retrying without calling adapter', {
              dispatchId: job.dispatch_id,
              postId: job.post_id,
              error: errorMsg,
            });
            message.retry({ delaySeconds: 15 });
            outcomes.push({
              dispatchId: job.dispatch_id,
              platform: job.platform,
              channelConnectionId: job.channel_connection_id,
              action: 'retried',
              result: {
                success: false,
                retryable: true,
                error: `Failed to persist trust halt: ${errorMsg}`,
              },
            });
            continue;
          }

          if (!haltedDurably) {
            logger.warn('Trust halt did not update dispatch row; retrying without calling adapter', {
              dispatchId: job.dispatch_id,
              postId: job.post_id,
              idempotencyKey: job.idempotency_key,
            });
            message.retry({ delaySeconds: 15 });
            outcomes.push({
              dispatchId: job.dispatch_id,
              platform: job.platform,
              channelConnectionId: job.channel_connection_id,
              action: 'retried',
              result: {
                success: false,
                retryable: true,
                error: 'Trust halt did not match dispatch row',
              },
            });
            continue;
          }
        }

        message.ack();
        outcomes.push({
          dispatchId: job.dispatch_id,
          platform: job.platform,
          channelConnectionId: job.channel_connection_id,
          action: 'failed',
          result: {
            success: false,
            retryable: false,
            error: gateResult.reason,
          },
        });
        continue;
      }

      dispatchText = gateResult.text;
      dispatchLinkUrl = gateResult.linkUrl;
      dispatchThreadChunks = gateResult.threadChunks;
    }

    // 4. Resolve per-tenant, per-channel credentials before dispatch
    let credentials: Record<string, unknown> | undefined;
    if (deps.resolveCredentials || (deps.db && !deps.allowMockMode)) {
      let resolved: { credentials: Record<string, unknown> | null; error?: string };
      try {
        resolved = await resolveJobCredentials(job, deps);
      } catch (credErr) {
        const errorMsg = credErr instanceof Error ? credErr.message : String(credErr);
        logger.error('Transient failure loading channel credentials; retrying', {
          dispatchId: job.dispatch_id,
          channelConnectionId: job.channel_connection_id,
          error: errorMsg,
        });
        message.retry({ delaySeconds: 15 });
        outcomes.push({
          dispatchId: job.dispatch_id,
          platform: job.platform,
          channelConnectionId: job.channel_connection_id,
          action: 'retried',
          result: {
            success: false,
            retryable: true,
            error: `Failed to load channel credentials: ${errorMsg}`,
          },
        });
        continue;
      }

      if (!resolved.credentials) {
        const credError = resolved.error ?? `Missing credentials for ${job.platform} connection ${job.channel_connection_id}`;
        logger.error('Unavailable channel credentials; marking dispatch failed instead of simulating publish', {
          dispatchId: job.dispatch_id,
          postId: job.post_id,
          platform: job.platform,
          channelConnectionId: job.channel_connection_id,
          error: credError,
        });

        if (deps.db) {
          try {
            const updated = await updateChannelDispatch(deps.db, {
              dispatchId: job.dispatch_id,
              tenantId: job.tenant_id,
              idempotencyKey: job.idempotency_key,
              status: 'failed',
              attempt: currentAttempt,
              errorMessage: credError,
            });
            if (!updated) {
              message.retry({ delaySeconds: 5 });
              outcomes.push({
                dispatchId: job.dispatch_id,
                platform: job.platform,
                channelConnectionId: job.channel_connection_id,
                action: 'retried',
                result: {
                  success: false,
                  retryable: true,
                  error: 'Channel dispatch row missing while recording credential failure',
                },
              });
              continue;
            }
            await syncPublicationPostStatus(deps.db, job.post_id, job.tenant_id);
          } catch (dbErr) {
            logger.error('Failed to record credential failure in channel_dispatches', {
              dispatchId: job.dispatch_id,
              error: dbErr instanceof Error ? dbErr.message : String(dbErr),
            });
          }
        }

        message.ack();
        outcomes.push({
          dispatchId: job.dispatch_id,
          platform: job.platform,
          channelConnectionId: job.channel_connection_id,
          action: 'failed',
          result: {
            success: false,
            retryable: false,
            error: credError,
          },
        });
        continue;
      }

      credentials = resolved.credentials;
    }

    const result = await adapter.dispatch({
      tenantId: job.tenant_id,
      postId: job.post_id,
      connectionId: job.channel_connection_id,
      platform: job.platform,
      text: dispatchText,
      linkUrl: dispatchLinkUrl,
      mediaUrls: job.payload.mediaUrls,
      mediaAsset: job.payload.mediaAsset,
      r2Bucket: deps.r2Bucket,
      threadChunks: dispatchThreadChunks,
      credentials,
      allowMock: deps.allowMockMode,
    });

    if (result.success) {
      if (deps.db) {
        try {
          const updated = await updateChannelDispatch(deps.db, {
            dispatchId: job.dispatch_id,
            tenantId: job.tenant_id,
            idempotencyKey: job.idempotency_key,
            status: 'published',
            platformPostId: result.platformPostId,
            platformUrl: result.platformUrl,
            dispatchedAt: new Date(deps.now ? deps.now() : Date.now()).toISOString(),
            attempt: currentAttempt,
          });
          if (!updated) {
            logger.error('Dispatch succeeded but no channel_dispatches row was updated; retrying', {
              dispatchId: job.dispatch_id,
              idempotencyKey: job.idempotency_key,
            });
            message.retry({ delaySeconds: 5 });
            outcomes.push({
              dispatchId: job.dispatch_id,
              platform: job.platform,
              channelConnectionId: job.channel_connection_id,
              action: 'retried',
              result: {
                success: false,
                retryable: true,
                error: 'Channel dispatch row missing while recording success',
              },
            });
            continue;
          }
          await syncPublicationPostStatus(deps.db, job.post_id, job.tenant_id);
        } catch (dbErr) {
          logger.error('Failed to update channel_dispatches on success', {
            dispatchId: job.dispatch_id,
            error: dbErr instanceof Error ? dbErr.message : String(dbErr),
          });
        }
      }

      message.ack();
      logger.info('Channel dispatch succeeded', {
        dispatchId: job.dispatch_id,
        postId: job.post_id,
        platform: job.platform,
        platformPostId: result.platformPostId,
      });
      outcomes.push({
        dispatchId: job.dispatch_id,
        platform: job.platform,
        channelConnectionId: job.channel_connection_id,
        action: 'acked',
        result,
      });
      continue;
    }

    if (result.retryable) {
      const backoffSeconds = Math.min(300, 15 * 2 ** Math.max(0, currentAttempt - 1));

      if (deps.db) {
        try {
          await updateChannelDispatch(deps.db, {
            dispatchId: job.dispatch_id,
            tenantId: job.tenant_id,
            idempotencyKey: job.idempotency_key,
            status: 'retrying',
            attempt: currentAttempt + 1,
            errorMessage: result.error,
          });
        } catch (dbErr) {
          logger.error('Failed to update channel_dispatches on retryable error', {
            dispatchId: job.dispatch_id,
            error: dbErr instanceof Error ? dbErr.message : String(dbErr),
          });
        }
      }

      message.retry({ delaySeconds: backoffSeconds });
      logger.warn('Channel dispatch hit retryable error; retrying single channel only', {
        dispatchId: job.dispatch_id,
        postId: job.post_id,
        platform: job.platform,
        statusCode: result.statusCode,
        delaySeconds: backoffSeconds,
      });
      outcomes.push({
        dispatchId: job.dispatch_id,
        platform: job.platform,
        channelConnectionId: job.channel_connection_id,
        action: 'retried',
        result,
      });
      continue;
    }

    // Non-retryable failure (e.g. 401 unauthorized / 400 validation error)
    if (deps.db) {
      try {
        const updated = await updateChannelDispatch(deps.db, {
          dispatchId: job.dispatch_id,
          tenantId: job.tenant_id,
          idempotencyKey: job.idempotency_key,
          status: 'failed',
          attempt: currentAttempt,
          errorMessage: result.error,
        });
        if (!updated) {
          message.retry({ delaySeconds: 5 });
          outcomes.push({
            dispatchId: job.dispatch_id,
            platform: job.platform,
            channelConnectionId: job.channel_connection_id,
            action: 'retried',
            result: {
              success: false,
              retryable: true,
              error: 'Channel dispatch row missing while recording permanent failure',
            },
          });
          continue;
        }
        await syncPublicationPostStatus(deps.db, job.post_id, job.tenant_id);
      } catch (dbErr) {
        logger.error('Failed to update channel_dispatches on permanent failure', {
          dispatchId: job.dispatch_id,
          error: dbErr instanceof Error ? dbErr.message : String(dbErr),
        });
      }
    }

    if (result.statusCode === 401 && deps.onChannelAuthFailure) {
      await deps.onChannelAuthFailure(job, result);
    }

    message.ack();
    logger.error('Channel dispatch failed permanently; acking to avoid infinite retries', {
      dispatchId: job.dispatch_id,
      postId: job.post_id,
      platform: job.platform,
      statusCode: result.statusCode,
      error: result.error,
    });
    outcomes.push({
      dispatchId: job.dispatch_id,
      platform: job.platform,
      channelConnectionId: job.channel_connection_id,
      action: 'failed',
      result,
    });
  }

  return outcomes;
}

/**
 * Cloudflare Queue consumer entrypoint for `SYNDICATION_QUEUE`.
 */
export async function handleQueueBatch(
  batch: MessageBatch<ChannelDispatchJob>,
  env: WorkerEnv,
): Promise<DispatchOutcome[]> {
  const db = env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY
    ? getSyndicationDbClient(env)
    : undefined;
  const parsedThreshold = env.TRUST_SCORE_THRESHOLD ? Number(env.TRUST_SCORE_THRESHOLD) : undefined;
  const trustGateEnabled = env.LINKS_TRUST_GATE_ENABLED !== 'false';
  const linksClient = trustGateEnabled && env.LINKS_API_URL ? new LinksClient(env) : undefined;

  return processDispatchBatch(batch.messages, {
    db,
    linksClient,
    r2Bucket: env.REELS_R2_BUCKET,
    trustScoreThreshold:
      parsedThreshold !== undefined && !Number.isNaN(parsedThreshold) ? parsedThreshold : undefined,
    onChannelAuthFailure: async (job) => {
      if (!db) return;
      const { error } = await db
        .from('channel_connections')
        .update({ status: 'expired' })
        .eq('id', job.channel_connection_id)
        .eq('tenant_id', job.tenant_id);

      if (error) {
        logger.error('Failed to mark channel connection expired after 401', {
          channelConnectionId: job.channel_connection_id,
          error: error.message,
        });
      }
    },
  });
}
