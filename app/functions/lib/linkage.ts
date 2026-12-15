/**
 * The personalizationSyncLinkage registry entry (see migrations/01-personalization-sync-linkage.js)
 * — one per synced content type. Pure helpers only, so the admin Page can import this too.
 */
import { pascalCase } from './fieldMapping';

export const LINKAGE_CONTENT_TYPE = 'personalizationSyncLinkage';

export type RecordScope = 'all' | 'selected';

// How the Recommender ranks items, always through a Calculated Insight (the Connect API only takes
// CI sort criteria; sorting on a graph field directly is Setup-UI only): `newest` = latest
// CreatedAt; `mostEngaged` = count of the site's catalog events (web connector) per entry.
export type RankingStrategy = 'newest' | 'mostEngaged';

export type Linkage = {
  entryId: string;
  contentTypeId: string;
  isActive: boolean;
  syncManual: boolean;
  syncRecommendations: boolean;
  fieldIds: string[];
  // Recommendations record scope. (Linkages saved before manualEntryIds existed also use it for Manual.)
  recordScope: RecordScope;
  selectedEntryIds: string[];
  // Manual: the records that get decisions. Undefined on older linkages -> recordScope applies.
  manualEntryIds?: string[];
  // Space key in every Salesforce name this linkage creates, so two spaces syncing the same
  // content type into one org don't share objects. Undefined on older linkages -> legacy names.
  nameKey?: string;
  schemaName: string;
  schemaId?: string;
  pointName: string;
  pointId?: string;
  ingestObjectName: string;
  rankingStrategy: RankingStrategy;
  // Manual: the locales that get a decision per record (empty = the space's default locale only).
  // A Point holds 25 decisions, so records x locales must fit; past that, use Recommendations.
  localeCodes: string[];
  // Recommendations: the locales that get a localization row (empty = every locale). The root row
  // always carries the default locale.
  localizationLocaleCodes: string[];
  // Website content zone this content renders into (sitemap contentZones), for tracking.
  zoneName?: string;
  zoneSelector?: string;
  dloName?: string;
  dmoName?: string;
  dataGraphName?: string;
  recommenderName?: string;
  status?: 'pending' | 'ready' | 'error';
  lastError?: string;
  lastSyncedAt?: string;
};

// Linkage entries are non-localized, so every field lives under the default locale.
type RawEntry = { sys: { id: string }; fields: Record<string, Record<string, any> | undefined> };

function f<T>(entry: RawEntry, id: string, locale: string): T | undefined {
  const byLocale = entry.fields?.[id];
  if (!byLocale) return undefined;
  return (byLocale[locale] ?? Object.values(byLocale)[0]) as T | undefined;
}

/** A short, stable key for a space: its id's first 6 letters/digits, capitalised (ju3cf3ro9zjp -> Ju3cf3). */
export function spaceNameKey(spaceId: string): string {
  const k = spaceId.replace(/[^A-Za-z0-9]/g, '').slice(0, 6);
  return k.charAt(0).toUpperCase() + k.slice(1);
}

// Base of every Salesforce name for a content type: PaloniaHotelDeal, or PaloniaHotelDealJu3cf3 with a space key.
function nameBase(contentTypeId: string, nameKey?: string): string {
  return `${pascalCase(contentTypeId)}${nameKey ?? ''}`;
}

export function defaultNames(contentTypeId: string, nameKey?: string) {
  const p = nameBase(contentTypeId, nameKey);
  return {
    schemaName: `${p}Content`,
    pointName: `${p}_Point`,
    ingestObjectName: `${contentTypeId}${nameKey ?? ''}`,
  };
}

export type TableNames = { objectName: string; dloName: string; dmoName: string };

// Ranking-specific objects: a Calculated Insight over the root, the item Data Graph that carries
// it, and the Recommender sorted by it. Newest and most-engaged get separate objects so switching
// strategy never mutates the other's live Recommender.
const RANKING_NAMES: Record<RankingStrategy, (p: string) => { ciName: string; dataGraphName: string; recommenderName: string }> = {
  newest: (p) => ({ ciName: `${p}Root_Newest__cio`, dataGraphName: `${p}_Catalog`, recommenderName: `${p}_Newest` }),
  mostEngaged: (p) => ({ ciName: `${p}Root_MostEngaged__cio`, dataGraphName: `${p}_Engaged`, recommenderName: `${p}_MostEngaged` }),
};

// Recommendations pipeline object names, derived from the content type id; the linkage can
// override the ingest object prefix, the Data Graph and the Recommender. Two tables per content
// type — a root item (one row per entry) and its localizations (one row per entry + locale) —
// which is the pair Salesforce Personalization's localization setup expects. One Recommender
// and one Point serve every locale; the request's context.locale picks the translation.
export function recommendationNames(contentTypeId: string, linkage?: Partial<Linkage>) {
  const p = nameBase(contentTypeId, linkage?.nameKey);
  const obj = linkage?.ingestObjectName || defaultNames(contentTypeId, linkage?.nameKey).ingestObjectName;
  const strategy = linkage?.rankingStrategy ?? 'newest';
  const ranking = RANKING_NAMES[strategy](p);
  // Provisioning writes the names it used back to the linkage; ignore one left by the other strategy.
  const other = RANKING_NAMES[strategy === 'newest' ? 'mostEngaged' : 'newest'](p);
  const override = (v: string | undefined, otherDefault: string) => (v && v !== otherDefault ? v : undefined);
  return {
    root: { objectName: `${obj}Root`, dloName: `${p}Root__dll`, dmoName: `${p}Root__dlm` } as TableNames,
    localization: { objectName: `${obj}Localization`, dloName: `${p}Localization__dll`, dmoName: `${p}Localization__dlm` } as TableNames,
    ciName: ranking.ciName,
    dataGraphName: override(linkage?.dataGraphName, other.dataGraphName) || ranking.dataGraphName,
    recommenderName: override(linkage?.recommenderName, other.recommenderName) || ranking.recommenderName,
    schemaName: `${p}Recommendations`,
    pointName: `${p}_Recommendations`,
  };
}

// Shared per web connector (one site): every content type's catalog events land in one
// engagement DMO, keyed by the event id, with the Contentful entry id as CatalogObjectId.
export function engagementNames(webConnectorLabel: string) {
  const p = pascalCase(webConnectorLabel);
  return {
    streamName: `${p}_Behavioral_Events`,
    dmoName: `${p}Engagement__dlm`,
  };
}

export function parseLinkage(entry: RawEntry, locale = 'en-US'): Linkage {
  const contentTypeId = f<string>(entry, 'contentTypeId', locale) ?? '';
  const nameKey = f<string>(entry, 'nameKey', locale) || undefined;
  const defaults = defaultNames(contentTypeId, nameKey);
  return {
    entryId: entry.sys.id,
    contentTypeId,
    isActive: !!f<boolean>(entry, 'isActive', locale),
    syncManual: !!f<boolean>(entry, 'syncManual', locale),
    syncRecommendations: !!f<boolean>(entry, 'syncRecommendations', locale),
    fieldIds: f<string[]>(entry, 'fieldIds', locale) ?? [],
    recordScope: f<RecordScope>(entry, 'recordScope', locale) ?? 'all',
    selectedEntryIds: f<string[]>(entry, 'selectedEntryIds', locale) ?? [],
    manualEntryIds: f<string[]>(entry, 'manualEntryIds', locale),
    nameKey,
    schemaName: f<string>(entry, 'schemaName', locale) || defaults.schemaName,
    schemaId: f<string>(entry, 'schemaId', locale),
    pointName: f<string>(entry, 'pointName', locale) || defaults.pointName,
    pointId: f<string>(entry, 'pointId', locale),
    ingestObjectName: f<string>(entry, 'ingestObjectName', locale) || defaults.ingestObjectName,
    rankingStrategy: f<RankingStrategy>(entry, 'rankingStrategy', locale) ?? 'newest',
    localeCodes: f<string[]>(entry, 'localeCodes', locale) ?? [],
    localizationLocaleCodes: f<string[]>(entry, 'localizationLocaleCodes', locale) ?? [],
    zoneName: f<string>(entry, 'zoneName', locale),
    zoneSelector: f<string>(entry, 'zoneSelector', locale),
    dloName: f<string>(entry, 'dloName', locale),
    dmoName: f<string>(entry, 'dmoName', locale),
    dataGraphName: f<string>(entry, 'dataGraphName', locale),
    recommenderName: f<string>(entry, 'recommenderName', locale),
    status: f<Linkage['status']>(entry, 'status', locale),
    lastError: f<string>(entry, 'lastError', locale),
    lastSyncedAt: f<string>(entry, 'lastSyncedAt', locale),
  };
}

/** The locales Manual makes decisions for: the selected ones, or just the default locale. */
export function manualLocaleCodes(linkage: Pick<Linkage, 'localeCodes'>, defaultLocale: string): string[] {
  return linkage.localeCodes.length ? linkage.localeCodes : [defaultLocale];
}

/** Recommendations scope: every published record, or the selected ones. */
export function inRecommendationsScope(linkage: Linkage, entryId: string): boolean {
  return linkage.recordScope === 'all' || linkage.selectedEntryIds.includes(entryId);
}

/** Manual scope: the picked records (older linkages: the shared record scope). */
export function inManualScope(linkage: Linkage, entryId: string): boolean {
  return linkage.manualEntryIds ? linkage.manualEntryIds.includes(entryId) : inRecommendationsScope(linkage, entryId);
}

/** Whether any enabled mode syncs this record. */
export function isInScope(linkage: Linkage, entryId: string): boolean {
  return (linkage.syncManual && inManualScope(linkage, entryId)) || (linkage.syncRecommendations && inRecommendationsScope(linkage, entryId));
}
