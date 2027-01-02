import type { ChannelDispatchJob } from '@digitalcanopy/syndication-core';

export interface WorkerEnv {
  SERVICE_NAME?: string;
  BUILD_TIME?: string;
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  LINKS_API_URL?: string;
  TRUST_SCORE_THRESHOLD?: string;
  LINKS_TRUST_GATE_ENABLED?: string;
  SUNSHADE_MASTER_API_KEY?: string;
  MASTER_API_KEY?: string;
  TRACKER_WEBHOOK_SECRET?: string;
  INTERNAL_HEALTH_TOKEN?: string;
  SUBSTACK_FEED_URLS?: string;
  DEFAULT_TENANT_ID?: string;
  SYNDICATION_KV?: KVNamespace;
  SYNDICATION_QUEUE?: Queue<ChannelDispatchJob>;
  REELS_R2_BUCKET?: R2Bucket;
}
