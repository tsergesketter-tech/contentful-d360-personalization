/**
 * App Event Handler: how Contentful changes flow out to Salesforce Personalization.
 *
 * The AppEventSubscription (see README) sends Entry.publish / Entry.unpublish / Entry.delete for
 * every entry in the space — it's topic-scoped, not content-type-scoped — so routing is entirely
 * registry-driven: look up the active personalizationSyncLinkage for the entry's content type,
 * check the record scope, then hand off to the shared sync engine.
 *
 *   publish            -> Manual: upsert decisions (Live)    Recommendations: push ingest rows
 *   unpublish / delete -> Manual: decisions -> Draft         Recommendations: DELETE ingest rows
 *
 * The publish payload carries the full published entry (all locales), so no extra read is
 * needed. The app never refreshes the item Data Graph: Provision creates it as a streaming graph,
 * so new DMO rows flow through on their own. Runs inside Contentful's infrastructure
 * (no public inbound endpoint), so no request-signature verification is needed.
 */
import type { AppEventRequest, FunctionEventContext, FunctionEventHandler, FunctionTypeEnum } from '@contentful/node-apps-toolkit';
import type { EntryLike } from './lib/fieldMapping';
import { isInScope } from './lib/linkage';
import { missingSfParams, readSfParams } from './lib/sfAuth';
import { envOf, findActiveLinkage, syncEntries, updateLinkageFields } from './lib/sync';

// `X-Contentful-Topic: ContentManagement.Entry.publish` -> "publish"
function extractEventType(headers: Record<string, string | string[] | undefined> | undefined): string {
  const entry = Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === 'x-contentful-topic');
  const raw = entry?.[1];
  const topic = Array.isArray(raw) ? raw[0] : raw;
  if (!topic) return 'publish';
  const parts = topic.split('.');
  return parts[parts.length - 1] || 'publish';
}

export const handler: FunctionEventHandler<FunctionTypeEnum.AppEventHandler> = async (
  event: AppEventRequest,
  context: FunctionEventContext
) => {
  const body = event.body as EntryLike & { sys?: { id?: string; contentType?: { sys?: { id?: string } } } };
  const contentTypeId = body?.sys?.contentType?.sys?.id;
  const entryId = body?.sys?.id;
  if (!contentTypeId || !entryId) {
    console.log('skipped: event body missing content type or entry id');
    return;
  }

  const eventType = extractEventType(event.headers as Record<string, string | string[] | undefined>);
  if (!['publish', 'unpublish', 'delete'].includes(eventType)) {
    console.log(`skipped: unhandled event type ${eventType}`);
    return;
  }

  const env = envOf(context);
  const linkage = await findActiveLinkage(env, contentTypeId);
  if (!linkage) return; // not a synced content type (includes the linkage content type itself)
  if (!linkage.syncManual && !linkage.syncRecommendations) return;
  if (!isInScope(linkage, entryId)) {
    console.log(`skipped: ${entryId} is outside the Manual and Recommendations record scopes for ${contentTypeId}`);
    return;
  }

  const sf = readSfParams(context);
  const missing = missingSfParams(sf);
  if (missing) {
    console.error(missing);
    return;
  }

  try {
    const result = await syncEntries(env, sf, linkage, {
      upserts: eventType === 'publish' ? [body as EntryLike] : [],
      retireEntryIds: eventType === 'publish' ? [] : [entryId],
    });
    console.log(`synced ${eventType} ${contentTypeId}/${entryId}`, JSON.stringify(result));
    // Only clear a previous error: the linkage write is 2 of the invocation's ~20 requests, and a
    // publish already uses about 15 when both modes are on.
    if (linkage.status === 'error') {
      await updateLinkageFields(env, linkage.entryId, { status: 'ready', lastError: '', lastSyncedAt: new Date().toISOString() });
    }
  } catch (err) {
    const message = `${eventType} ${entryId}: ${(err as Error).message}`;
    console.error('Personalization sync failed', message);
    try {
      await updateLinkageFields(env, linkage.entryId, { status: 'error', lastError: message.slice(0, 5000) });
    } catch {
      // bookkeeping only — don't mask the original failure
    }
  }
};
