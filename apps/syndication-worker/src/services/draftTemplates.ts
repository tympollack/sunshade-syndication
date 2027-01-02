import {
  buildPlatformExcerpt,
  normalizeCopy,
  type TrackerWebhookPayload,
} from '@digitalcanopy/syndication-core';

export interface EpicAnnouncementDrafts {
  bluesky: string;
  x: string;
  linkedin: string;
  meta: string;
  changelogUrl: string;
}

/**
 * Returns true when a Tracker webhook represents a completed public epic
 * (or an internal epic explicitly opted into announcements via
 * `metadata.announce_on_complete = true`).
 */
export function shouldAutoDraftEpic(payload: TrackerWebhookPayload): boolean {
  if (payload.event !== 'item.status_changed') {
    return false;
  }
  if (payload.data.item_type !== 'epic' || payload.data.new_status !== 'complete') {
    return false;
  }

  const metadata = payload.data.metadata ?? {};
  const announceOnComplete = metadata['announce_on_complete'] === true;
  const visibility = typeof metadata['visibility'] === 'string' ? metadata['visibility'] : undefined;

  if (announceOnComplete) {
    return true;
  }

  return visibility !== 'internal';
}

/**
 * Generates platform-constrained launch announcement draft copy referencing the
 * project changelog URL. Intended strictly for `status = 'draft'` review in Hub
 * — never auto-broadcast without explicit human approval.
 */
export function buildEpicAnnouncementDrafts(input: {
  title: string;
  summary?: string;
  projectKey: string;
  externalRefId: string;
  changelogUrl: string;
  tags?: string[];
}): EpicAnnouncementDrafts {
  const cleanTitle = normalizeCopy(input.title);
  const cleanSummary = input.summary
    ? normalizeCopy(input.summary)
    : `Shipped ${input.projectKey} milestone ${input.externalRefId}. Read the full changelog for details.`;
  const tags = input.tags && input.tags.length > 0 ? input.tags : [input.projectKey, 'SunShade'];
  const headline = `Shipped: ${cleanTitle}`;

  const bluesky = buildPlatformExcerpt({
    title: headline,
    body: cleanSummary,
    url: input.changelogUrl,
    shortUrl: input.changelogUrl,
    platform: 'bluesky',
    tags,
  }).text;

  const x = buildPlatformExcerpt({
    title: headline,
    body: cleanSummary,
    url: input.changelogUrl,
    shortUrl: input.changelogUrl,
    platform: 'x',
    tags,
  }).text;

  const linkedin = buildPlatformExcerpt({
    title: headline,
    body: `${cleanSummary}\n\nProject: ${input.projectKey} (${input.externalRefId})`,
    url: input.changelogUrl,
    shortUrl: input.changelogUrl,
    platform: 'linkedin',
    tags,
  }).text;

  const meta = buildPlatformExcerpt({
    title: headline,
    body: cleanSummary,
    url: input.changelogUrl,
    shortUrl: input.changelogUrl,
    platform: 'meta',
    tags,
  }).text;

  return {
    bluesky,
    x,
    linkedin,
    meta,
    changelogUrl: input.changelogUrl,
  };
}
