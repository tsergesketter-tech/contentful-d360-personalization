/**
 * App Action (Custom): create the Personalization content schema for a linked content type, or
 * grow it when fields are added. Always runs on link, regardless of mode — the schema is what
 * Manual content decisions fill in and what Recommendations return.
 *
 * Today this creates a ManualContent schema (attributes = the selected fields). The
 * Recommendations-type schema (contentObject = the item DMO) is created during
 * provisionRecommendations, since its field list comes from the DMO.
 *
 * Salesforce won't remove attributes from a schema a Point references, so deselected fields are
 * reported back as `retained` instead of being dropped.
 */
import type { AppActionRequest, FunctionEventContext, FunctionEventHandler, FunctionTypeEnum } from '@contentful/node-apps-toolkit';
import { deriveSyncFields } from './lib/fieldMapping';
import { upsertManualSchema } from './lib/personalization';
import { MANUAL_FIXED_ATTRIBUTES } from './lib/tracking';
import { getCoreSession, missingSfParams, readSfParams } from './lib/sfAuth';
import { envOf, loadContentType, loadLinkage, updateLinkageFields } from './lib/sync';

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
    const contentType = await loadContentType(env, linkage.contentTypeId);
    const fields = deriveSyncFields(contentType, linkage.fieldIds);
    if (!fields.length) return { ok: false, error: 'No eligible fields selected.' };

    const core = await getCoreSession(sf);
    const res = await upsertManualSchema(core, sf, {
      name: linkage.schemaName,
      label: `${contentType.name} (Contentful)`,
      description: `Synced from Contentful content type ${contentType.sys.id}`,
      // EntryId/ItemType first: the site echoes them as data attributes for engagement tracking.
      attributes: [...MANUAL_FIXED_ATTRIBUTES, ...fields.map((f) => ({ name: f.attributeName, label: f.label }))],
    });
    await updateLinkageFields(env, linkageEntryId, { schemaId: res.id, schemaName: linkage.schemaName });
    return { ok: true, schemaName: linkage.schemaName, ...res };
  } catch (err) {
    const message = (err as Error).message;
    await updateLinkageFields(env, linkageEntryId, { status: 'error', lastError: message.slice(0, 5000) }).catch(() => undefined);
    return { ok: false, error: message };
  }
};
