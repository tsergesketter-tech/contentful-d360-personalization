/**
 * App Action (Custom): sync every in-scope, published entry of a linked content type — run when a
 * content type is first linked, when its field or record selection changes, or on demand from
 * the Page. Same engine as the event handler. Entries are read as published, never as drafts.
 *
 * Paged: one invocation may make only ~20 requests, so the work is split into rounds and the
 * Page calls again with the returned `cursor` until `more` is false:
 *   "manual"     the picked Manual records (at most 25 decisions), retiring any decision this app
 *                made earlier for a record that's no longer picked
 *   "recs:<n>"   one page of Recommendations records from offset n, sized so its pushes and
 *                deletes fit the request budget. Deselected entries' rows stay in the DLO until
 *                they're deleted/unpublished in Contentful (the Ingestion API has no list call).
 */
import type { AppActionRequest, FunctionEventContext, FunctionEventHandler, FunctionTypeEnum } from '@contentful/node-apps-toolkit';
import { inManualScope } from './lib/linkage';
import { missingSfParams, readSfParams } from './lib/sfAuth';
import { envOf, listPublishedEntries, loadLinkage, loadLocales, syncEntries, updateLinkageFields, type SyncResult } from './lib/sync';

// Localization rows a Recommendations page may produce: pushes go 100 rows a request and deletes
// 200 ids a request, so ~300 rows keeps a page to about 5 Data Cloud calls.
const ROWS_PER_PAGE = 300;
// Older linkages without a Manual record list: Manual is capped at 25 decisions anyway.
const LEGACY_MANUAL_LIMIT = 100;

export function recommendationsPageSize(localizedLocales: number): number {
  return Math.max(10, Math.min(100, Math.floor(ROWS_PER_PAGE / Math.max(1, localizedLocales))));
}

export const handler: FunctionEventHandler<FunctionTypeEnum.AppActionCall> = async (
  event: AppActionRequest,
  context: FunctionEventContext
) => {
  const { linkageEntryId, cursor } = (event.body ?? {}) as { linkageEntryId?: string; cursor?: string };
  if (!linkageEntryId) return { ok: false, error: 'linkageEntryId is required' };

  const env = envOf(context);
  try {
    const linkage = await loadLinkage(env, linkageEntryId);
    const sf = readSfParams(context);
    const missing = missingSfParams(sf);
    if (missing) return { ok: false, error: missing };
    if (!linkage.isActive) return { ok: false, error: 'This linkage is inactive.' };

    const round = cursor ?? (linkage.syncManual ? 'manual' : 'recs:0');
    let result: SyncResult = {};
    let next: string | undefined;
    let totalEntries = 0;

    if (round === 'manual') {
      const { items } = linkage.manualEntryIds
        ? linkage.manualEntryIds.length
          ? await listPublishedEntries(env, linkage.contentTypeId, { entryIds: linkage.manualEntryIds })
          : { items: [] }
        : await listPublishedEntries(env, linkage.contentTypeId, { limit: LEGACY_MANUAL_LIMIT });
      const entries = items.filter((e) => inManualScope(linkage, e.sys.id));
      totalEntries = entries.length;
      result = await syncEntries(env, sf, linkage, { upserts: entries, retireEntryIds: [], retireUnlistedDecisions: true, only: 'manual' });
      next = linkage.syncRecommendations ? 'recs:0' : undefined;
    } else {
      const skip = Number(round.split(':')[1]) || 0;
      const locales = await loadLocales(env);
      const localized = linkage.localizationLocaleCodes.length ? linkage.localizationLocaleCodes.length + 1 : locales.length;
      const size = recommendationsPageSize(localized);
      let entries;
      let total: number;
      if (linkage.recordScope === 'selected') {
        const pageIds = linkage.selectedEntryIds.slice(skip, skip + size);
        entries = pageIds.length ? (await listPublishedEntries(env, linkage.contentTypeId, { entryIds: pageIds, limit: size })).items : [];
        total = linkage.selectedEntryIds.length;
      } else {
        const page = await listPublishedEntries(env, linkage.contentTypeId, { skip, limit: size });
        entries = page.items;
        total = page.total;
      }
      totalEntries = entries.length;
      if (entries.length) {
        result = await syncEntries(env, sf, linkage, { upserts: entries, retireEntryIds: [], only: 'recommendations', locales });
      }
      next = skip + size < total ? `recs:${skip + size}` : undefined;
    }

    if (!next) {
      await updateLinkageFields(env, linkageEntryId, {
        status: 'ready',
        lastError: '',
        lastSyncedAt: new Date().toISOString(),
        ...(result.manual?.pointId ? { pointId: result.manual.pointId } : {}),
      });
    }
    return { ok: true, round, more: !!next, cursor: next, totalEntries, ...result };
  } catch (err) {
    const message = (err as Error).message;
    await updateLinkageFields(env, linkageEntryId, { status: 'error', lastError: message.slice(0, 5000) }).catch(() => undefined);
    return { ok: false, error: message };
  }
};
