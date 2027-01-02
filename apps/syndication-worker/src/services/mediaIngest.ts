import type { MediaAsset } from '@digitalcanopy/syndication-core';

export const ALLOWED_MEDIA_MIME_TYPES = new Set([
  'video/mp4',
  'image/webp',
  'image/png',
]);

export const MAX_MEDIA_DURATION_SEC = 60;
export const MAX_MEDIA_BYTES = 50 * 1024 * 1024; // 50 MB

export type MediaValidationResult =
  | { valid: true }
  | { valid: false; error: string };

export type R2MediaStreamResult =
  | {
      ok: true;
      stream: ReadableStream;
      size: number;
      contentType: string;
      httpEtag?: string;
    }
  | {
      ok: false;
      retryable: boolean;
      error: string;
    };

/**
 * Validates R2-hosted game reel media descriptors strictly before hitting R2
 * or any external social API. Rejects unsupported MIME types, path traversal
 * keys, durations > 60s, and invalid thumbnail URLs.
 */
export function validateMediaAsset(
  asset: MediaAsset,
  options: { maxDurationSec?: number } = {},
): MediaValidationResult {
  const maxDurationSec = options.maxDurationSec ?? MAX_MEDIA_DURATION_SEC;

  if (!asset.r2Key || !asset.r2Key.trim()) {
    return { valid: false, error: 'Media asset r2Key is required.' };
  }

  if (
    asset.r2Key.startsWith('/') ||
    asset.r2Key.includes('..') ||
    asset.r2Key.includes('\\') ||
    asset.r2Key.includes('\0')
  ) {
    return { valid: false, error: `Unsafe media asset r2Key: ${asset.r2Key}` };
  }

  if (!ALLOWED_MEDIA_MIME_TYPES.has(asset.mimeType)) {
    return {
      valid: false,
      error: `Unsupported media MIME type '${asset.mimeType}'. Allowed: video/mp4, image/webp, image/png.`,
    };
  }

  if (asset.durationSec !== undefined) {
    if (!Number.isFinite(asset.durationSec) || asset.durationSec <= 0) {
      return { valid: false, error: `Invalid media durationSec: ${asset.durationSec}` };
    }
    if (asset.durationSec > maxDurationSec) {
      return {
        valid: false,
        error: `Media duration ${asset.durationSec}s exceeds platform cap of ${maxDurationSec}s.`,
      };
    }
  }

  if (asset.thumbnailUrl !== undefined) {
    try {
      const parsed = new URL(asset.thumbnailUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { valid: false, error: 'Media thumbnailUrl must use http or https.' };
      }
    } catch {
      return { valid: false, error: `Invalid media thumbnailUrl: ${asset.thumbnailUrl}` };
    }
  }

  return { valid: true };
}

/**
 * Opens a bounded streaming read from Cloudflare R2 without buffering the file
 * in memory. Checks `object.size` before returning the stream and cancels the
 * stream immediately if the object exceeds `maxBytes`.
 */
export async function loadR2MediaStream(
  bucket: R2Bucket,
  asset: MediaAsset,
  options: { maxBytes?: number; maxDurationSec?: number } = {},
): Promise<R2MediaStreamResult> {
  const validation = validateMediaAsset(asset, { maxDurationSec: options.maxDurationSec });
  if (!validation.valid) {
    return { ok: false, retryable: false, error: validation.error };
  }

  const maxBytes = options.maxBytes ?? MAX_MEDIA_BYTES;
  const object = await bucket.get(asset.r2Key);

  if (!object || !object.body) {
    return {
      ok: false,
      retryable: false,
      error: `R2 media object not found for key '${asset.r2Key}'.`,
    };
  }

  if (object.size > maxBytes) {
    await object.body.cancel?.().catch(() => undefined);
    return {
      ok: false,
      retryable: false,
      error: `Media object size (${object.size} bytes) exceeds cap of ${maxBytes} bytes.`,
    };
  }

  return {
    ok: true,
    stream: object.body,
    size: object.size,
    contentType: asset.mimeType,
    httpEtag: object.httpEtag,
  };
}

/**
 * Produces a clean thumbnail + watch-link fallback when direct video upload
 * fails or is disabled on a target social platform.
 */
export function buildReelFallback(params: {
  text: string;
  linkUrl?: string;
  thumbnailUrl?: string;
}): { text: string; linkUrl?: string; mediaUrls: string[] } {
  const textWithWatchLink =
    params.linkUrl && !params.text.includes(params.linkUrl)
      ? `${params.text.trimEnd()}\n\nWatch: ${params.linkUrl}`.trim()
      : params.text;

  return {
    text: textWithWatchLink,
    linkUrl: params.linkUrl,
    mediaUrls: params.thumbnailUrl ? [params.thumbnailUrl] : [],
  };
}
