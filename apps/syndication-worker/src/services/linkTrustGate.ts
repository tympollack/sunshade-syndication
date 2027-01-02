import {
  splitIntoXThread,
  type SocialPlatform,
} from '@digitalcanopy/syndication-core';
import {
  PLATFORM_CHANNEL_TAGS,
  type LinksClient,
  type TrustScoreResult,
} from '../lib/linksClient.js';

export const DEFAULT_TRUST_SCORE_THRESHOLD = 70;

const CRITICAL_FLAG_PATTERN = /SSL|TLS|HIJACK|PHISH|INSECURE_HTTP_PROTOCOL/i;

export interface LinkTrustGateInput {
  platform: SocialPlatform;
  canonicalUrl: string;
  currentText: string;
  currentLinkUrl?: string;
  currentThreadChunks?: string[];
  postId: string;
  tenantId: string;
  title?: string;
  threshold?: number;
  linksClient: LinksClient;
}

export type LinkTrustGateResult =
  | {
      allowed: true;
      trustResult: TrustScoreResult;
      shortUrl?: string;
      channelTag: string;
      text: string;
      linkUrl: string;
      threadChunks?: string[];
    }
  | {
      allowed: false;
      transient: true;
      halted: false;
      reason: string;
    }
  | {
      allowed: false;
      transient: false;
      halted: true;
      trustResult: TrustScoreResult;
      reason: string;
    };

/**
 * Returns a deterministic, URL-safe slug (`^[a-zA-Z0-9_-]+$`, <= 100 chars)
 * for idempotent per-post channel shortlink minting.
 */
export function buildChannelShortlinkSlug(postId: string): string {
  const sanitized = postId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 88);
  return sanitized ? `syn-${sanitized}` : 'syn-post';
}

/**
 * Detects SSL, TLS, insecure HTTP, phishing, or domain-hijack flags returned
 * by `@digitalcanopy/links`.
 */
export function isCriticalTrustFlag(flag: string): boolean {
  return CRITICAL_FLAG_PATTERN.test(flag);
}

/**
 * Formats an exact, human- and machine-readable trust-pillar halt reason
 * suitable for `syndication.publication_posts.error_log`.
 */
export function formatTrustFailureReason(
  result: TrustScoreResult,
  threshold: number,
  criticalFlags: string[],
): string {
  const parts: string[] = [
    `trust_score=${result.trustScore}`,
    `threshold=${threshold}`,
    `tier=${result.tier}`,
    `pillars(targetHygiene=${result.pillars.targetHygiene}/25,authorProvenance=${result.pillars.authorProvenance}/35,contentIntegrity=${result.pillars.contentIntegrity}/20,ecosystemReputation=${result.pillars.ecosystemReputation}/20)`,
  ];

  if (criticalFlags.length > 0) {
    parts.push(`critical_flags=${criticalFlags.join(',')}`);
  }
  if (result.flags.length > 0) {
    parts.push(`flags=${result.flags.join(',')}`);
  }

  return `Pre-broadcast Trust Score gate halted dispatch: ${parts.join('; ')}`;
}

function replaceUrlInText(
  text: string,
  shortUrl: string,
  candidates: ReadonlyArray<string | undefined>,
): string {
  let updated = text;
  for (const candidate of candidates) {
    if (candidate && candidate !== shortUrl && updated.includes(candidate)) {
      updated = updated.split(candidate).join(shortUrl);
    }
  }
  return updated;
}

/**
 * Pre-broadcast Trust Score gate and idempotent channel-tagged shortlink injector.
 * Must run strictly BEFORE calling any platform adapter so AT Protocol facet
 * calculation and X thread chunking operate on the final shortlinked payload.
 */
export async function evaluateAndPrepareDispatchLink(
  input: LinkTrustGateInput,
): Promise<LinkTrustGateResult> {
  const threshold =
    typeof input.threshold === 'number' && !Number.isNaN(input.threshold)
      ? input.threshold
      : DEFAULT_TRUST_SCORE_THRESHOLD;

  const trustResult = await input.linksClient.getTrustScore(input.canonicalUrl);
  if (!trustResult) {
    return {
      allowed: false,
      transient: true,
      halted: false,
      reason: `Links trust check unavailable for ${input.canonicalUrl}`,
    };
  }

  const criticalFlags = trustResult.flags.filter(isCriticalTrustFlag);
  if (trustResult.trustScore < threshold || criticalFlags.length > 0) {
    return {
      allowed: false,
      transient: false,
      halted: true,
      trustResult,
      reason: formatTrustFailureReason(trustResult, threshold, criticalFlags),
    };
  }

  const channelTag = PLATFORM_CHANNEL_TAGS[input.platform];
  const slug = buildChannelShortlinkSlug(input.postId);

  const shortLink = await input.linksClient.createShortLink({
    destinationUrl: input.canonicalUrl,
    slug,
    channelTag,
    tenantId: input.tenantId,
    title: input.title,
    utmSource: input.platform,
    utmMedium: 'social',
  });

  const resolvedLinkUrl = shortLink?.shortUrl ?? input.currentLinkUrl ?? input.canonicalUrl;
  let text = shortLink?.shortUrl
    ? replaceUrlInText(input.currentText, shortLink.shortUrl, [
        input.currentLinkUrl,
        input.canonicalUrl,
      ])
    : input.currentText;

  let threadChunks = input.currentThreadChunks;
  if (input.platform === 'x' && shortLink?.shortUrl) {
    if (input.currentThreadChunks && input.currentThreadChunks.length > 0) {
      threadChunks = input.currentThreadChunks.map((chunk) =>
        replaceUrlInText(chunk, shortLink.shortUrl, [input.currentLinkUrl, input.canonicalUrl]),
      );
      if (threadChunks[0] && !threadChunks[0].includes(shortLink.shortUrl)) {
        const rethreaded = splitIntoXThread(input.currentText, { shortUrl: shortLink.shortUrl });
        if (rethreaded.chunks.length > 0) {
          text = rethreaded.anchorTweetText;
          threadChunks = [rethreaded.anchorTweetText, ...rethreaded.chunks.slice(1)];
        }
      }
    } else {
      const rethreaded = splitIntoXThread(input.currentText, { shortUrl: shortLink.shortUrl });
      if (rethreaded.chunks.length > 0) {
        text = rethreaded.anchorTweetText;
        threadChunks = [rethreaded.anchorTweetText, ...rethreaded.chunks.slice(1)];
      }
    }
  }

  return {
    allowed: true,
    trustResult,
    shortUrl: shortLink?.shortUrl,
    channelTag,
    text,
    linkUrl: resolvedLinkUrl,
    threadChunks,
  };
}
