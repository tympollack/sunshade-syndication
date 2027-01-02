import type { MediaAsset, SocialPlatform } from '@digitalcanopy/syndication-core';

export interface DispatchRequest {
  tenantId: string;
  postId: string;
  connectionId: string;
  platform: SocialPlatform;
  text: string;
  linkUrl?: string;
  mediaUrls?: string[];
  mediaAsset?: MediaAsset;
  r2Bucket?: R2Bucket;
  threadChunks?: string[];
  scheduledAt?: string | null;
  credentials?: Record<string, unknown>;
  /**
   * Explicitly opt into simulated/stub mode when credentials are omitted (tests/dev only).
   * Production dispatches leave this false/undefined so missing credentials fail closed.
   */
  allowMock?: boolean;
}

export interface DispatchResult {
  success: boolean;
  platformPostId?: string;
  platformUrl?: string;
  statusCode?: number;
  retryable: boolean;
  error?: string;
}

export interface SocialAdapter {
  readonly platform: SocialPlatform;
  dispatch(request: DispatchRequest): Promise<DispatchResult>;
}
