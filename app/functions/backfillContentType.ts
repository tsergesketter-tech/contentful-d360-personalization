/**
 * App Action (Custom): sync every in-scope, published entry of a linked content type — run when a
 * content type is first linked, when its field or record selection changes, or on demand from
 * the Page. Same engine as the event handler; additionally retires decisions for entries that
 * dropped out of scope (Manual content only — the Ingestion API has no list call to diff against,
 * so deselected entries' rows stay in the DLO until they're deleted/unpublished in Contentful).
 *
 * Synchronous: the Ingestion API streaming push and the Point PUT both answer in one round trip.
 * Very large content types could still hit the Function's execution timeout.
 */
import type { AppActionRequest, FunctionEventContext, FunctionEventHandler, FunctionTypeEnum } from '@contentful/node-apps-toolkit';
import { isInScope } from './lib/linkage';
import { missingSfParams, readSfParams } from './lib/sfAuth';
import { envOf, listPublishedEntries, loadLinkage, syncEntries, updateLinkageFields } from './lib/sync';

export const handler: FunctionEventHandler<FunctionTypeEnum.AppActionCall> = async (
  event: AppActionRequest,
  context: FunctionEventContext
) => {
  const { linkageEntryId } = (event.body ?? {}) as { linkageEntryId?: string };
  if (!linkageEntryId) return { ok: false, error: 'linkageEntryId is required' };

  const env = envOf(context);
  try {
    const linkage = await loadLinkage(env, linkageEntryId);
    const sf = readSfParams(context, linkage.targetOrg);
    const missing = missingSfParams(sf);
    if (missing) return { ok: false, error: missing };
    if (!linkage.isActive) return { ok: false, error: 'This linkage is inactive.' };

    const entries = (await listPublishedEntries(env, linkage.contentTypeId)).filter((e) => isInScope(linkage, e.sys.id));
    const result = await syncEntries(env, sf, linkage, {
      upserts: entries,
      retireEntryIds: [],
      retireUnlistedDecisions: true,
    });

    await updateLinkageFields(env, linkageEntryId, {
      status: 'ready',
      lastError: '',
      lastSyncedAt: new Date().toISOString(),
      ...(result.manual?.pointId ? { pointId: result.manual.pointId } : {}),
    });
    return { ok: true, totalEntries: entries.length, ...result };
  } catch (err) {
    const message = (err as Error).message;
    await updateLinkageFields(env, linkageEntryId, { status: 'error', lastError: message.slice(0, 5000) }).catch(() => undefined);
    return { ok: false, error: message };
  }
};
