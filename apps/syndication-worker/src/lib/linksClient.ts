import type { SocialPlatform } from '@digitalcanopy/syndication-core';
import type { WorkerEnv } from '../types.js';
import { logger } from './logger.js';

export const PLATFORM_CHANNEL_TAGS: Record<SocialPlatform, string> = {
  bluesky: 'bsky',
  linkedin: 'li',
  x: 'x',
  meta: 'fb',
};

export interface CreateShortLinkParams {
  destinationUrl: string;
  slug?: string;
  channelTag?: string;
  tenantId?: string;
  title?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
}

export interface CreateShortLinkResult {
  shortUrl: string;
  slug: string;
  channelTag?: string;
  destinationUrl: string;
}

export interface TrustPillars {
  targetHygiene: number;
  authorProvenance: number;
  contentIntegrity: number;
  ecosystemReputation: number;
}

export interface TrustScoreResult {
  url: string;
  trustScore: number;
  tier: 'high' | 'moderate' | 'degraded';
  pillars: TrustPillars;
  flags: string[];
  interstitialRequired: boolean;
}

/**
 * Client wrapper calling SunShade Links (`links.sunshade.icu` or `links-stag.sunshade.icu`).
 * Supports idempotent channel-tagged shortlink minting and pre-broadcast Trust Score checks.
 */
export class LinksClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly fetchFn: typeof fetch;

  constructor(env: WorkerEnv, fetchFn: typeof fetch = globalThis.fetch) {
    this.baseUrl = (env.LINKS_API_URL ?? 'https://links-stag.sunshade.icu').replace(/\/+$/, '');
    this.apiKey = env.SUNSHADE_MASTER_API_KEY || (env as Record<string, string | undefined>).MASTER_API_KEY;
    this.fetchFn = fetchFn;
  }

  private buildHeaders(includeJson = false): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (includeJson) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
      headers['X-SunShade-API-Key'] = this.apiKey;
    }
    return headers;
  }

  private buildShortUrlFromSlug(slug: string, channelTag?: string): string {
    if (channelTag && channelTag !== 'direct') {
      return `${this.baseUrl}/${slug}/${channelTag}`;
    }
    return `${this.baseUrl}/${slug}`;
  }

  /**
   * Queries `GET /api/v1/trust/check?url=...` on `@digitalcanopy/links`.
   */
  async getTrustScore(canonicalUrl: string): Promise<TrustScoreResult | null> {
    const endpoint = `${this.baseUrl}/api/v1/trust/check?url=${encodeURIComponent(canonicalUrl)}`;

    try {
      const response = await this.fetchFn(endpoint, {
        method: 'GET',
        headers: this.buildHeaders(false),
      });

      if (!response.ok) {
        logger.warn('Links trust check responded with non-2xx status', {
          status: response.status,
          endpoint: `${this.baseUrl}/api/v1/trust/check`,
        });
        return null;
      }

      const body = (await response.json()) as {
        success?: boolean;
        url?: string;
        trustScore?: number;
        score?: number;
        tier?: 'high' | 'moderate' | 'degraded';
        pillars?: Partial<TrustPillars>;
        flags?: string[];
        interstitialRequired?: boolean;
      };

      const score = typeof body.trustScore === 'number' ? body.trustScore : body.score;
      if (typeof score !== 'number' || Number.isNaN(score)) {
        return null;
      }

      return {
        url: body.url ?? canonicalUrl,
        trustScore: score,
        tier: body.tier ?? (score < 60 ? 'degraded' : score < 80 ? 'moderate' : 'high'),
        pillars: {
          targetHygiene: body.pillars?.targetHygiene ?? 0,
          authorProvenance: body.pillars?.authorProvenance ?? 0,
          contentIntegrity: body.pillars?.contentIntegrity ?? 0,
          ecosystemReputation: body.pillars?.ecosystemReputation ?? 0,
        },
        flags: Array.isArray(body.flags) ? body.flags : [],
        interstitialRequired: Boolean(body.interstitialRequired),
      };
    } catch (err) {
      logger.warn('Failed to contact links trust check endpoint', {
        endpoint: `${this.baseUrl}/api/v1/trust/check`,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * Mints a channel-tagged shortlink idempotently via `POST /api/v1/links`.
   * Reuses the canonical channel URL on HTTP 409 when a deterministic slug is provided.
   */
  async createShortLink(params: CreateShortLinkParams): Promise<CreateShortLinkResult | null> {
    const endpoint = `${this.baseUrl}/api/v1/links`;
    const channelTag = params.channelTag ?? 'direct';

    try {
      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: this.buildHeaders(true),
        body: JSON.stringify({
          destination_url: params.destinationUrl,
          url: params.destinationUrl,
          slug: params.slug,
          channel_tag: channelTag,
          tenant_id: params.tenantId,
          title: params.title,
          utm_source: params.utmSource,
          utm_medium: params.utmMedium,
          utm_campaign: params.utmCampaign,
        }),
      });

      // Idempotent conflict handling: deterministic (slug, channel_tag) already minted
      if (response.status === 409 && params.slug) {
        return {
          shortUrl: this.buildShortUrlFromSlug(params.slug, channelTag),
          slug: params.slug,
          channelTag,
          destinationUrl: params.destinationUrl,
        };
      }

      if (!response.ok) {
        logger.warn('Links service responded with non-2xx status', {
          status: response.status,
          endpoint,
        });
        return null;
      }

      const body = (await response.json()) as {
        short_url?: string;
        slug?: string;
        data?: { slug?: string; channel_tag?: string; short_url?: string };
      };

      const resolvedSlug = body.slug ?? body.data?.slug ?? params.slug ?? '';
      const resolvedChannelTag = body.data?.channel_tag ?? channelTag;
      const shortUrl =
        body.short_url ??
        body.data?.short_url ??
        (resolvedSlug ? this.buildShortUrlFromSlug(resolvedSlug, resolvedChannelTag) : '');

      if (!shortUrl) {
        return null;
      }

      return {
        shortUrl,
        slug: resolvedSlug,
        channelTag: resolvedChannelTag,
        destinationUrl: params.destinationUrl,
      };
    } catch (err) {
      logger.warn('Failed to contact links service', {
        endpoint,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }
}
