import {
  detectBlueskyFacets,
  validateBlueskyText,
} from '@digitalcanopy/syndication-core';
import {
  buildReelFallback,
  loadR2MediaStream,
  validateMediaAsset,
} from '../services/mediaIngest.js';
import type { DispatchRequest, DispatchResult, SocialAdapter } from './types.js';

export interface BlueskyBlobRef {
  $type: 'blob';
  ref: {
    $link: string;
  };
  mimeType: string;
  size: number;
}

export interface BlueskyImageEmbedItem {
  alt: string;
  image: BlueskyBlobRef;
  aspectRatio?: { width: number; height: number };
}

export interface BlueskyExternalEmbed {
  $type: 'app.bsky.embed.external';
  external: {
    uri: string;
    title: string;
    description: string;
    thumb?: BlueskyBlobRef;
  };
}

export interface BlueskyImagesEmbed {
  $type: 'app.bsky.embed.images';
  images: BlueskyImageEmbedItem[];
}

export type BlueskyEmbed = BlueskyImagesEmbed | BlueskyExternalEmbed;

export interface BlueskyAdapterOptions {
  fetchFn?: typeof fetch;
}

export const BLUESKY_MAX_MEDIA_COUNT = 4;
export const BLUESKY_MAX_BLOB_BYTES = 1000 * 1000; // ~1MB AT Proto blob limit

/**
 * Bluesky / AT Protocol outbound social adapter.
 * Performs 300-grapheme validation, calculates UTF-8 byte-offset facets,
 * uploads images via com.atproto.repo.uploadBlob, and creates app.bsky.feed.post records.
 */
export class BlueskyAdapter implements SocialAdapter {
  readonly platform = 'bluesky' as const;
  private readonly fetchFn: typeof fetch;

  constructor(options: BlueskyAdapterOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  async dispatch(
    request: DispatchRequest,
    overrideOptions?: BlueskyAdapterOptions,
  ): Promise<DispatchResult> {
    const fetchFn = overrideOptions?.fetchFn ?? this.fetchFn;

    // 1. Validate optional R2 media_asset strictly BEFORE any external API call
    if (request.mediaAsset) {
      const mediaCheck = validateMediaAsset(request.mediaAsset);
      if (!mediaCheck.valid) {
        return {
          success: false,
          retryable: false,
          error: mediaCheck.error,
        };
      }
    }

    // 2. Strict 300-grapheme limit check
    const validation = validateBlueskyText(request.text);
    if (!validation.valid) {
      return {
        success: false,
        retryable: false,
        error: `Text exceeds Bluesky limit of 300 graphemes (got ${validation.graphemeCount}).`,
      };
    }

    // 2. Mentions & Facet resolution with UTF-8 byte offsets
    const resolveMentions = (request.credentials?.['resolveMentions'] as Record<string, string>) ?? {};
    const facets = detectBlueskyFacets(request.text, resolveMentions);

    // 3. Missing credentials: only simulate when mock mode is explicitly enabled
    if (!request.credentials || (!request.credentials['service'] && !request.credentials['accessJwt'])) {
      if (request.allowMock) {
        const mockRkey = `stub-${Date.now().toString(36)}`;
        const mockDid = String(request.credentials?.['did'] ?? 'did:plc:mock');
        const mockHandle = String(request.credentials?.['accountHandle'] ?? 'mock.bsky.social');
        return {
          success: true,
          platformPostId: `at://${mockDid}/app.bsky.feed.post/${mockRkey}`,
          platformUrl: `https://bsky.app/profile/${mockHandle}/post/${mockRkey}`,
          statusCode: 200,
          retryable: false,
        };
      }

      return {
        success: false,
        retryable: false,
        error: 'Missing Bluesky credentials (service/accessJwt).',
      };
    }

    try {
      const pdsUrl = String(request.credentials['service'] ?? 'https://bsky.social').replace(/\/+$/, '');
      const token = String(request.credentials['accessJwt'] ?? '');
      const did = String(request.credentials['did'] ?? '');
      const accountHandle = String(request.credentials['accountHandle'] ?? did);

      if (!token || !did) {
        return {
          success: false,
          statusCode: 401,
          retryable: false,
          error: 'Missing Bluesky accessJwt or did in credentials',
        };
      }

      // 4. Handle R2 Reel Video Attachment, Media Embeds, or Link Preview Embed
      let embed: BlueskyEmbed | undefined;
      let effectiveMediaUrls = request.mediaUrls ?? [];
      let effectiveText = request.text;
      let effectiveLinkUrl = request.linkUrl;

      if (request.mediaAsset && request.mediaAsset.mimeType === 'video/mp4') {
        let uploadedVideo = false;
        if (request.r2Bucket) {
          const mediaStream = await loadR2MediaStream(request.r2Bucket, request.mediaAsset);
          if (!mediaStream.ok) {
            return {
              success: false,
              retryable: mediaStream.retryable,
              error: mediaStream.error,
            };
          }

          const uploadRes = await fetchFn(`${pdsUrl}/xrpc/com.atproto.repo.uploadBlob`, {
            method: 'POST',
            headers: {
              'Content-Type': mediaStream.contentType,
              'Content-Length': String(mediaStream.size),
              Authorization: `Bearer ${token}`,
            },
            body: mediaStream.stream,
          });

          if (uploadRes.ok) {
            const uploadData = (await uploadRes.json()) as { blob?: BlueskyBlobRef };
            if (uploadData.blob) {
              embed = {
                $type: 'app.bsky.embed.external',
                external: {
                  uri: request.linkUrl ?? request.mediaAsset.thumbnailUrl ?? '',
                  title: String(request.credentials?.['linkTitle'] ?? 'Highlight Reel'),
                  description: String(request.credentials?.['linkDescription'] ?? ''),
                  thumb: uploadData.blob,
                },
              };
              uploadedVideo = true;
            }
          }
        }

        if (!uploadedVideo) {
          const fallback = buildReelFallback({
            text: effectiveText,
            linkUrl: effectiveLinkUrl,
            thumbnailUrl: request.mediaAsset.thumbnailUrl,
          });
          effectiveText = validateBlueskyText(fallback.text).valid ? fallback.text : effectiveText;
          effectiveLinkUrl = fallback.linkUrl;
          effectiveMediaUrls = fallback.mediaUrls;
        }
      }

      if (!embed && effectiveMediaUrls.length > 0) {
        const targetMediaUrls = effectiveMediaUrls.slice(0, BLUESKY_MAX_MEDIA_COUNT);
        const imageAlts = (request.credentials?.['imageAlts'] as string[]) ?? [];
        const uploadedBlobs: BlueskyBlobRef[] = [];

        for (let i = 0; i < targetMediaUrls.length; i++) {
          const mediaUrl = targetMediaUrls[i]!;

          // Download image asset
          let imageResponse: Response;
          try {
            imageResponse = await fetchFn(mediaUrl);
          } catch (err) {
            return {
              success: false,
              retryable: true,
              error: `Failed to download media image from ${mediaUrl}: ${err instanceof Error ? err.message : String(err)}`,
            };
          }

          if (!imageResponse.ok) {
            return {
              success: false,
              statusCode: imageResponse.status,
              retryable: imageResponse.status === 429 || imageResponse.status >= 500,
              error: `Media download returned HTTP ${imageResponse.status} for ${mediaUrl}`,
            };
          }

          const arrayBuffer = await imageResponse.arrayBuffer();
          const contentType = imageResponse.headers.get('content-type') || 'image/jpeg';

          if (arrayBuffer.byteLength > BLUESKY_MAX_BLOB_BYTES) {
            return {
              success: false,
              retryable: false,
              error: `Media image exceeds AT Protocol blob limit of ${BLUESKY_MAX_BLOB_BYTES} bytes (${arrayBuffer.byteLength} bytes).`,
            };
          }

          // Upload blob to PDS via com.atproto.repo.uploadBlob
          const uploadResponse = await fetchFn(`${pdsUrl}/xrpc/com.atproto.repo.uploadBlob`, {
            method: 'POST',
            headers: {
              'Content-Type': contentType,
              Authorization: `Bearer ${token}`,
            },
            body: arrayBuffer,
          });

          if (!uploadResponse.ok) {
            const status = uploadResponse.status;
            return {
              success: false,
              statusCode: status,
              retryable: status === 429 || status >= 500,
              error: `Bluesky uploadBlob returned HTTP ${status}`,
            };
          }

          const uploadData = (await uploadResponse.json()) as { blob?: BlueskyBlobRef };
          if (!uploadData.blob) {
            return {
              success: false,
              retryable: false,
              error: 'Bluesky uploadBlob response omitted blob reference',
            };
          }

          uploadedBlobs.push(uploadData.blob);
        }

        embed = {
          $type: 'app.bsky.embed.images',
          images: uploadedBlobs.map((blob, index) => ({
            alt: imageAlts[index] ?? '',
            image: blob,
          })),
        };
      } else if (!embed && effectiveLinkUrl) {
        embed = {
          $type: 'app.bsky.embed.external',
          external: {
            uri: effectiveLinkUrl,
            title: String(request.credentials?.['linkTitle'] ?? ''),
            description: String(request.credentials?.['linkDescription'] ?? ''),
          },
        };
      }

      // 5. Create app.bsky.feed.post Record
      const recordPayload: Record<string, unknown> = {
        $type: 'app.bsky.feed.post',
        text: effectiveText,
        facets: effectiveText === request.text ? facets : detectBlueskyFacets(effectiveText, resolveMentions),
        createdAt: new Date().toISOString(),
      };

      if (embed) {
        recordPayload['embed'] = embed;
      }

      const response = await fetchFn(`${pdsUrl}/xrpc/com.atproto.repo.createRecord`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          repo: did,
          collection: 'app.bsky.feed.post',
          record: recordPayload,
        }),
      });

      if (!response.ok) {
        const status = response.status;
        return {
          success: false,
          statusCode: status,
          retryable: status === 429 || status >= 500,
          error: `Bluesky createRecord returned HTTP ${status}`,
        };
      }

      const body = (await response.json()) as { uri?: string; cid?: string };
      const uri = body.uri;
      const rkey = uri ? uri.split('/').pop() : undefined;
      const platformUrl = rkey
        ? `https://bsky.app/profile/${accountHandle}/post/${rkey}`
        : undefined;

      return {
        success: true,
        platformPostId: uri,
        platformUrl,
        statusCode: 200,
        retryable: false,
      };
    } catch (err) {
      return {
        success: false,
        retryable: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
