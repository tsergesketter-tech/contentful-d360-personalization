/**
 * Shared sync engine for the event handler (one entry at a time) and the backfill App Action
 * (every in-scope published entry). Given a linkage and a set of entries to upsert / retire:
 *   - Manual content: upsert one Point decision per (entry, locale); retire -> decision Draft
 *   - Recommendations: push one root row per entry plus one localization row per translated
 *     locale; retire -> DELETE both. A locale whose translation was removed has its row deleted.
 *
 * Config is read through the CMA already on the Function context (`context.cma`), so no CDA
 * token is needed and the linkage reflects what the admin Page last saved.
 */
import type { FunctionEventContext } from '@contentful/node-apps-toolkit';
import {
  collectAssetIds,
  decisionName,
  deriveSyncFields,
  entryToAttributeValues,
  entryToLocalizationRows,
  entryToRootRow,
  localizationId,
  type ContentTypeLike,
  type EntryLike,
  type LocaleLike,
  type SyncField,
} from './fieldMapping';
import { LINKAGE_CONTENT_TYPE, parseLinkage, recommendationNames, type Linkage } from './linkage';
import { upsertPointDecisions, type Decision } from './personalization';
import { deleteRows, pushRows } from './dataCloud';
import { getCdpSession, getCoreSession, type SfParams } from './sfAuth';
import { catalogType } from './tracking';

const PAGE_SIZE = 100;

export type Env = { cma: any; spaceId: string; environmentId: string };

export function envOf(context: FunctionEventContext): Env {
  if (!context.cma) throw new Error('CMA client is not available in this function context.');
  return { cma: retryRateLimits(context.cma), spaceId: context.spaceId, environmentId: context.environmentId };
}

// The Function context's CMA client doesn't retry 429s. They show up when several apps react to
// the same publish burst (seen 2026-10-12), so back off and retry every CMA call.
const RATE_LIMIT_DELAYS_MS = [1000, 2000, 4000];

// Two levels only (`cma.<namespace>.<method>(...)`), called by name: in hosted Functions
// `context.cma` is an RPC stub where every property looks callable, so no `typeof`/`.apply`. Its
// errors arrive as plain `Error('RateLimitExceeded: {...}')` without `status`.
export function retryRateLimits<T extends object>(client: T, delays = RATE_LIMIT_DELAYS_MS): T {
  return new Proxy(client, {
    get: (_, namespace) =>
      new Proxy(
        {},
        {
          get:
            (__, method) =>
            async (...args: unknown[]) => {
              for (let attempt = 0; ; attempt++) {
                try {
                  return await (client as any)[namespace][method](...args);
                } catch (err: any) {
                  const limited = err?.status === 429 || /RateLimitExceeded/.test(`${err?.name} ${err?.message}`);
                  if (!limited || attempt >= delays.length) throw err;
                  await new Promise((r) => setTimeout(r, delays[attempt]));
                }
              }
            },
        }
      ),
  });
}

const ids = (env: Env) => ({ spaceId: env.spaceId, environmentId: env.environmentId });

export async function loadLocales(env: Env): Promise<LocaleLike[]> {
  const res = await env.cma.locale.getMany({ ...ids(env), query: { limit: 100 } });
  return res.items.map((l: any) => ({ code: l.code, fallbackCode: l.fallbackCode, default: l.default }));
}

export async function loadContentType(env: Env, contentTypeId: string): Promise<ContentTypeLike> {
  return (await env.cma.contentType.get({ ...ids(env), contentTypeId })) as ContentTypeLike;
}

export async function findActiveLinkage(env: Env, contentTypeId: string): Promise<Linkage | null> {
  const res = await env.cma.entry.getMany({
    ...ids(env),
    query: { content_type: LINKAGE_CONTENT_TYPE, 'fields.contentTypeId': contentTypeId, 'sys.archivedAt[exists]': false, limit: 10 },
  });
  const active = res.items.map((e: any) => parseLinkage(e)).find((l: Linkage) => l.isActive);
  return active ?? null;
}

export async function loadLinkage(env: Env, linkageEntryId: string): Promise<Linkage> {
  return parseLinkage(await env.cma.entry.get({ ...ids(env), entryId: linkageEntryId }));
}

// Writes bookkeeping back onto the linkage entry (draft update, not republished — the Page and
// the Functions both read linkages through the CMA). Retries once on a version conflict.
export async function updateLinkageFields(env: Env, linkageEntryId: string, values: Record<string, unknown>): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const entry = await env.cma.entry.get({ ...ids(env), entryId: linkageEntryId });
    const fields = { ...entry.fields };
    for (const [k, v] of Object.entries(values)) fields[k] = { 'en-US': v };
    try {
      await env.cma.entry.update({ ...ids(env), entryId: linkageEntryId }, { ...entry, fields });
      return;
    } catch (e: any) {
      if (attempt === 0 && /version|conflict/i.test(String(e?.message))) continue;
      throw e;
    }
  }
}

async function resolveAssetUrls(env: Env, entries: EntryLike[], fields: SyncField[]): Promise<Map<string, string>> {
  const assetIds = [...new Set(entries.flatMap((e) => collectAssetIds(e, fields)))];
  const urls = new Map<string, string>();
  for (let i = 0; i < assetIds.length; i += PAGE_SIZE) {
    const res = await env.cma.asset.getMany({
      ...ids(env),
      query: { 'sys.id[in]': assetIds.slice(i, i + PAGE_SIZE).join(','), limit: PAGE_SIZE },
    });
    for (const a of res.items) {
      const file = Object.values(a.fields?.file ?? {})[0] as any;
      if (file?.url) urls.set(a.sys.id, file.url.startsWith('//') ? `https:${file.url}` : file.url);
    }
  }
  return urls;
}

export async function listPublishedEntries(env: Env, contentTypeId: string): Promise<EntryLike[]> {
  const out: EntryLike[] = [];
  for (let skip = 0; ; skip += PAGE_SIZE) {
    const page = await env.cma.entry.getMany({
      ...ids(env),
      query: { content_type: contentTypeId, limit: PAGE_SIZE, skip, 'sys.archivedAt[exists]': false },
    });
    // Draft-only entries have nothing live; changed-since-publish entries sync their draft fields
    // here — acceptable for a backfill, the next publish event corrects it.
    out.push(...page.items.filter((e: any) => e.sys.publishedVersion != null));
    if (page.items.length < PAGE_SIZE) break;
  }
  return out;
}

export type SyncResult = {
  manual?: { pointId: string; created: boolean; upserted: number; retired: number };
  recommendations?: { pushed: number; deleted: number };
};

export async function syncEntries(
  env: Env,
  sf: SfParams,
  linkage: Linkage,
  input: {
    upserts: EntryLike[];
    retireEntryIds: string[];
    // Backfill only: retire any decision this app made earlier that isn't in `upserts` (covers
    // entries dropped from a "selected" scope or unpublished while the app was offline).
    retireUnlistedDecisions?: boolean;
  }
): Promise<SyncResult> {
  const [contentType, locales] = await Promise.all([loadContentType(env, linkage.contentTypeId), loadLocales(env)]);
  const fields = deriveSyncFields(contentType, linkage.fieldIds);
  const assetUrls = await resolveAssetUrls(env, input.upserts, fields);
  const core = await getCoreSession(sf);
  const result: SyncResult = {};
  // Manual and Recommendations are independent: one failing (e.g. a busy Point) mustn't stop the other.
  const failures: string[] = [];

  if (linkage.syncManual) {
    try {
      const upserts: Decision[] = [];
      const decisionLocales = linkage.localeCodes.length ? locales.filter((l) => linkage.localeCodes.includes(l.code)) : locales;
      for (const entry of input.upserts) {
        const display = contentType.displayField ? entry.fields[contentType.displayField] : undefined;
        for (const { code } of decisionLocales) {
          const title = String(display?.[code] ?? Object.values(display ?? {})[0] ?? entry.sys.id);
          upserts.push({
            name: decisionName(entry.sys.id, code),
            label: `${title} (${code})`.slice(0, 80),
            attributeValues: [
              { attributeName: 'EntryId', value: entry.sys.id },
              { attributeName: 'ItemType', value: catalogType(linkage.contentTypeId) },
              ...entryToAttributeValues(entry, code, fields, locales, assetUrls),
            ],
          });
        }
      }
      const retireNames = input.retireEntryIds.flatMap((id) => locales.map((l) => decisionName(id, l.code)));
      const res = await upsertPointDecisions(core, sf, {
        pointName: linkage.pointName,
        pointLabel: `${contentType.name} (Contentful)`,
        schemaName: linkage.schemaName,
        upserts,
        retireNames,
        retireUnlisted: input.retireUnlistedDecisions ? (name) => name.startsWith('E_') : undefined,
      });
      result.manual = { pointId: res.id, created: res.created, upserted: res.upserted, retired: res.retired };
    } catch (err) {
      failures.push(`Manual: ${(err as Error).message}`);
    }
  }

  if (linkage.syncRecommendations) {
    try {
      const cdp = await getCdpSession(core);
      const names = recommendationNames(linkage.contentTypeId, linkage);
      const rootRows = input.upserts.map((entry) => entryToRootRow(entry, fields, locales, assetUrls));
      const locRows = input.upserts.flatMap((entry) => entryToLocalizationRows(entry, fields, locales, assetUrls));
      const allLocIds = (id: string) => locales.map((l) => localizationId(id, l.code));
      const pushedLocIds = new Set(locRows.map((r) => String(r.LocalizationId_c)));
      const locDeleteIds = [
        ...input.retireEntryIds.flatMap(allLocIds),
        // Upserted entries: drop rows for locales that no longer have their own content.
        ...input.upserts.flatMap((e) => allLocIds(e.sys.id)).filter((id) => !pushedLocIds.has(id)),
      ];
      const push = (object: string, rows: Record<string, unknown>[]) =>
        rows.length ? pushRows(cdp, sf.ingestSourceName, object, rows as any) : Promise.resolve(0);
      const del = (object: string, ids: string[]) => (ids.length ? deleteRows(cdp, sf.ingestSourceName, object, ids) : Promise.resolve(0));
      const pushed = (await push(names.root.objectName, rootRows)) + (await push(names.localization.objectName, locRows));
      const deleted = (await del(names.root.objectName, input.retireEntryIds)) + (await del(names.localization.objectName, locDeleteIds));
      result.recommendations = { pushed, deleted };
    } catch (err) {
      failures.push(`Recommendations: ${(err as Error).message}`);
    }
  }

  if (failures.length)
    throw new Error(`${failures.join(' | ')}${Object.keys(result).length ? ` (succeeded: ${JSON.stringify(result)})` : ''}`);
  return result;
}
