import { describe, expect, it, vi } from 'vitest';
import type { LinksClient, TrustScoreResult } from '../../lib/linksClient.js';
import {
  DEFAULT_TRUST_SCORE_THRESHOLD,
  evaluateAndPrepareDispatchLink,
  formatTrustFailureReason,
  isCriticalTrustFlag,
} from '../linkTrustGate.js';

function makeTrustResult(overrides: Partial<TrustScoreResult> = {}): TrustScoreResult {
  return {
    url: 'https://sunshade.icu/article',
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
    ...overrides,
  };
}

describe('linkTrustGate service', () => {
  it('rejects malformed URLs and non-http/https protocols before contacting Links service', async () => {
    const getTrustScore = vi.fn();
    const createShortLink = vi.fn();
    const linksClient = { getTrustScore, createShortLink } as unknown as LinksClient;

    const malformed = await evaluateAndPrepareDispatchLink({
      platform: 'bluesky',
      canonicalUrl: 'not-a-valid-url',
      currentText: 'Hello',
      postId: 'post-bad-url',
      tenantId: 't-1',
      linksClient,
    });
    expect(malformed.allowed).toBe(false);
    if (!malformed.allowed) {
      expect(malformed.halted).toBe(true);
      expect(malformed.reason).toContain('malformed canonical URL');
    }

    const badProto = await evaluateAndPrepareDispatchLink({
      platform: 'x',
      canonicalUrl: 'javascript:alert(1)',
      currentText: 'Hello',
      postId: 'post-bad-proto',
      tenantId: 't-1',
      linksClient,
    });
    expect(badProto.allowed).toBe(false);
    if (!badProto.allowed) {
      expect(badProto.halted).toBe(true);
      expect(badProto.reason).toContain('unsupported URL protocol');
    }

    expect(getTrustScore).not.toHaveBeenCalled();
    expect(createShortLink).not.toHaveBeenCalled();
  });

  it('halts below threshold and passes at exact threshold with idempotent channel shortlink minting', async () => {
    const belowThreshold = {
      getTrustScore: vi.fn().mockResolvedValue(makeTrustResult({ trustScore: 69, tier: 'moderate' })),
      createShortLink: vi.fn(),
    } as unknown as LinksClient;

    const halted = await evaluateAndPrepareDispatchLink({
      platform: 'linkedin',
      canonicalUrl: 'https://sunshade.icu/article',
      currentText: 'Read https://sunshade.icu/article',
      postId: 'post-69',
      tenantId: 't-1',
      threshold: DEFAULT_TRUST_SCORE_THRESHOLD,
      linksClient: belowThreshold,
    });
    expect(halted.allowed).toBe(false);
    if (!halted.allowed) {
      expect(halted.halted).toBe(true);
      expect(halted.reason).toContain('trust_score=69');
      expect(halted.reason).toContain('threshold=70');
    }
    expect(belowThreshold.createShortLink).not.toHaveBeenCalled();

    const atThreshold = {
      getTrustScore: vi.fn().mockResolvedValue(makeTrustResult({ trustScore: 70, tier: 'moderate' })),
      createShortLink: vi.fn().mockResolvedValue({
        shortUrl: 'https://links-stag.sunshade.icu/syn-post-70/li',
        slug: 'syn-post-70',
        channelTag: 'li',
        destinationUrl: 'https://sunshade.icu/article',
      }),
    } as unknown as LinksClient;

    const passed = await evaluateAndPrepareDispatchLink({
      platform: 'linkedin',
      canonicalUrl: 'https://sunshade.icu/article',
      currentText: 'Read https://sunshade.icu/article',
      currentLinkUrl: 'https://sunshade.icu/article',
      postId: 'post-70',
      tenantId: 't-1',
      threshold: DEFAULT_TRUST_SCORE_THRESHOLD,
      linksClient: atThreshold,
    });
    expect(passed.allowed).toBe(true);
    if (passed.allowed) {
      expect(passed.shortUrl).toBe('https://links-stag.sunshade.icu/syn-post-70/li');
      expect(passed.text).toBe('Read https://links-stag.sunshade.icu/syn-post-70/li');
    }
  });

  it('returns transient=true when trust check service is unreachable', async () => {
    const linksClient = {
      getTrustScore: vi.fn().mockResolvedValue(null),
      createShortLink: vi.fn(),
    } as unknown as LinksClient;

    const res = await evaluateAndPrepareDispatchLink({
      platform: 'meta',
      canonicalUrl: 'https://sunshade.icu/article',
      currentText: 'Body',
      postId: 'post-down',
      tenantId: 't-1',
      linksClient,
    });
    expect(res.allowed).toBe(false);
    if (!res.allowed) {
      expect(res.transient).toBe(true);
      expect(res.halted).toBe(false);
    }
  });

  it('flags SSL, TLS, hijack, phishing, and insecure HTTP indicators consistently', () => {
    expect(isCriticalTrustFlag('INSECURE_HTTP_PROTOCOL')).toBe(true);
    expect(isCriticalTrustFlag('SSL_EXPIRED')).toBe(true);
    expect(isCriticalTrustFlag('DOMAIN_HIJACK_DETECTED')).toBe(true);
    expect(isCriticalTrustFlag('PHISHING_SUSPICION')).toBe(true);
    expect(isCriticalTrustFlag('UNVERIFIED_AUTHOR_DID')).toBe(false);

    const formatted = formatTrustFailureReason(
      makeTrustResult({ trustScore: 40, tier: 'degraded', flags: ['SSL_INVALID'] }),
      70,
      ['SSL_INVALID'],
    );
    expect(formatted).toContain('critical_flags=SSL_INVALID');
    expect(formatted).toContain('pillars(');
  });
});
