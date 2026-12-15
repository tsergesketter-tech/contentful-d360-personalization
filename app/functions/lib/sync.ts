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
import {
  inManualScope,
  inRecommendationsScope,
  LINKAGE_CONTENT_TYPE,
  manualLocaleCodes,
  parseLinkage,
  recommendationNames,
  type Linkage,
} from './linkage';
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
    // The CMA client has no published-assets read, so this is the asset's current file. A draft
    // file swap can reach the site early; entries themselves are read as published.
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

/**
 * One page of published entries, as published (the CMA's /public/entries): an entry with unpublished
 * edits contributes its live version, never the draft. `entryIds` limits the page to those records.
 * Ordered by id so skip-based paging is stable across rounds.
 */
export async function listPublishedEntries(
  env: Env,
  contentTypeId: string,
  opts: { skip?: number; limit?: number; entryIds?: string[] } = {}
): Promise<{ items: EntryLike[]; total: number }> {
  const res = await env.cma.entry.getPublished({
    ...ids(env),
    query: {
      content_type: contentTypeId,
      limit: opts.limit ?? PAGE_SIZE,
      skip: opts.skip ?? 0,
      order: 'sys.id',
      ...(opts.entryIds ? { 'sys.id[in]': opts.entryIds.join(',') } : {}),
    },
  });
  return { items: res.items, total: res.total };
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
    // Which enabled modes to run (default both); backfill runs them in separate rounds.
    only?: 'manual' | 'recommendations';
    // Already-loaded space locales (saves a request).
    locales?: LocaleLike[];
  }
): Promise<SyncResult> {
  const [contentType, locales] = await Promise.all([loadContentType(env, linkage.contentTypeId), input.locales ?? loadLocales(env)]);
  const fields = deriveSyncFields(contentType, linkage.fieldIds);
  const runManual = linkage.syncManual && input.only !== 'recommendations';
  const runRecommendations = linkage.syncRecommendations && input.only !== 'manual';
  // Each mode syncs only its own records.
  const manualUpserts = runManual ? input.upserts.filter((e) => inManualScope(linkage, e.sys.id)) : [];
  const recUpserts = runRecommendations ? input.upserts.filter((e) => inRecommendationsScope(linkage, e.sys.id)) : [];
  const defaultCode = locales.find((l) => l.default)?.code ?? locales[0]?.code ?? 'en-US';
  const assetUrls = await resolveAssetUrls(env, [...new Set([...manualUpserts, ...recUpserts])], fields);
  const core = await getCoreSession(sf);
  const result: SyncResult = {};
  // Manual and Recommendations are independent: one failing (e.g. a busy Point) mustn't stop the other.
  const failures: string[] = [];

  if (runManual && (manualUpserts.length || input.retireEntryIds.length || input.retireUnlistedDecisions)) {
    try {
      const upserts: Decision[] = [];
      const manualCodes = manualLocaleCodes(linkage, defaultCode);
      const decisionLocales = locales.filter((l) => manualCodes.includes(l.code));
      for (const entry of manualUpserts) {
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
      const retireNames = [
        ...input.retireEntryIds.flatMap((id) => locales.map((l) => decisionName(id, l.code))),
        // Upserted entries: retire decisions for locales that are no longer selected.
        ...manualUpserts.flatMap((e) => locales.filter((l) => !manualCodes.includes(l.code)).map((l) => decisionName(e.sys.id, l.code))),
      ];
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

  if (runRecommendations && (recUpserts.length || input.retireEntryIds.length)) {
    try {
      const cdp = await getCdpSession(core);
      const names = recommendationNames(linkage.contentTypeId, linkage);
      const rootRows = recUpserts.map((entry) => entryToRootRow(entry, fields, locales, assetUrls));
      // A localization selection always keeps the default locale's own row.
      const locCodes = linkage.localizationLocaleCodes.length ? [defaultCode, ...linkage.localizationLocaleCodes] : [];
      const locRows = recUpserts.flatMap((entry) => entryToLocalizationRows(entry, fields, locales, assetUrls, locCodes));
      const allLocIds = (id: string) => locales.map((l) => localizationId(id, l.code));
      const pushedLocIds = new Set(locRows.map((r) => String(r.LocalizationId_c)));
      const locDeleteIds = [
        ...input.retireEntryIds.flatMap(allLocIds),
        // Upserted entries: drop rows for locales that no longer have their own content.
        ...recUpserts.flatMap((e) => allLocIds(e.sys.id)).filter((id) => !pushedLocIds.has(id)),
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
