/**
 * Contentful content type -> Salesforce Personalization field mapping. Shared by the admin Page
 * (field checklist, schema preview) and the Functions (schema create, decision/row mapping) so the
 * UI only ever offers fields the backend can actually map.
 *
 * One Contentful field becomes:
 *   - a ManualContent schema attribute named PascalCase(fieldId)      e.g. offerKey -> OfferKey
 *   - an Ingestion API schema field named PascalCase(fieldId) + "_c"  e.g. offerKey -> OfferKey_c
 *     (DLO column OfferKey_c__c, DMO field OfferKey__c — the proven mapping rule)
 *
 * Manual content: each published entry fans out to one decision per locale.
 * Recommendations: each entry is one root row (default-locale values, keyed by EntryId) plus one
 * localization row per locale that has its own content (localized fields only, keyed
 * {entryId}_{sf locale}). That's the root + localization DMO pair Salesforce Personalization's
 * localization setup expects; it falls back to the root row for locales with no row.
 */

export type ContentTypeField = {
  id: string;
  name: string;
  type: string;
  linkType?: string;
  items?: { type: string; linkType?: string };
  localized?: boolean;
  disabled?: boolean;
  omitted?: boolean;
};

export type ContentTypeLike = {
  sys: { id: string };
  name: string;
  displayField?: string;
  fields: ContentTypeField[];
};

export type FieldKind = 'text' | 'number' | 'date' | 'boolean' | 'asset' | 'assetList' | 'richText' | 'list';

export type SyncField = {
  fieldId: string;
  label: string;
  kind: FieldKind;
  localized: boolean;
  attributeName: string;
  ingestFieldName: string;
};

export type LocaleLike = { code: string; fallbackCode?: string | null; default?: boolean };

export type EntryLike = {
  sys: { id: string; publishedAt?: string; updatedAt?: string; createdAt?: string };
  fields: Record<string, Record<string, unknown> | undefined>;
};

// Data Cloud field types used on the ingest schema, DLO and DMO.
// 'Date' is never derived, only adopted from a field already registered on the connection.
export type DcDataType = 'Text' | 'Number' | 'DateTime' | 'Date';

export type IngestTable = 'root' | 'localization';

type FixedField = { ingestFieldName: string; label: string; type: 'string'; format?: 'date-time'; dataType: DcDataType };

// Fixed bookkeeping fields on each Ingestion API schema, ahead of the content-type-derived ones.
// The first field is the DLO/DMO primary key. Root: EntryId (stable, joinable by a future
// engagement DMO); CreatedAt feeds the "newest" Calculated Insight the Recommender sorts by.
// Localization: EntryId links each row to its root item; the locale field is lowercase `locale`
// (DMO field locale__c), holding Salesforce-style codes (en_US).
export const FIXED_INGEST_FIELDS: Record<IngestTable, readonly FixedField[]> = {
  root: [
    { ingestFieldName: 'EntryId_c', label: 'Entry Id', type: 'string', dataType: 'Text' },
    { ingestFieldName: 'PublishedAt_c', label: 'Published At', type: 'string', format: 'date-time', dataType: 'DateTime' },
    { ingestFieldName: 'CreatedAt_c', label: 'Created At', type: 'string', format: 'date-time', dataType: 'DateTime' },
  ],
  localization: [
    { ingestFieldName: 'LocalizationId_c', label: 'Localization Id', type: 'string', dataType: 'Text' },
    { ingestFieldName: 'EntryId_c', label: 'Entry Id', type: 'string', dataType: 'Text' },
    { ingestFieldName: 'locale_c', label: 'locale', type: 'string', dataType: 'Text' },
    { ingestFieldName: 'PublishedAt_c', label: 'Published At', type: 'string', format: 'date-time', dataType: 'DateTime' },
  ],
};

export const primaryKeyField = (table: IngestTable) => FIXED_INGEST_FIELDS[table][0].ingestFieldName;

// Ingest field X_c -> DMO field X__c (locale_c -> locale__c).
export const dmoFieldName = (ingestFieldName: string) => `${ingestFieldName.replace(/_c$/, '')}__c`;

// Only localized Contentful fields go on the localization table; the root carries every field.
export function tableFields(fields: SyncField[], table: IngestTable): SyncField[] {
  return table === 'root' ? fields : fields.filter((f) => f.localized);
}

export function dcDataType(kind: FieldKind): DcDataType {
  if (kind === 'number') return 'Number';
  // TODO(verify): only full date-time values are proven; date-only Contentful values may need 'Date'.
  if (kind === 'date') return 'DateTime';
  return 'Text';
}

// Data Cloud rejects labels with punctuation (InvalidCharacterObjectName for "Headline (H1)",
// "Terms & Conditions"), so keep letters, digits, spaces and underscores.
export function dcLabel(label: string, fallback: string): string {
  const cleaned = label
    .replace(/&/g, ' and ')
    .replace(/[^A-Za-z0-9_ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || fallback;
}

// Full ingest field list (fixed + selected) for one table, in the shape the connection schema / DLO APIs take.
export function ingestFieldSpecs(fields: SyncField[], table: IngestTable): { name: string; label: string; dataType: DcDataType }[] {
  return [
    ...FIXED_INGEST_FIELDS[table].map((f) => ({ name: f.ingestFieldName, label: f.label, dataType: f.dataType })),
    ...tableFields(fields, table).map((f) => ({
      name: f.ingestFieldName,
      label: dcLabel(f.label, f.attributeName),
      dataType: dcDataType(f.kind),
    })),
  ];
}

export function pascalCase(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : ''));
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function fieldKind(f: ContentTypeField): FieldKind | null {
  switch (f.type) {
    case 'Symbol':
    case 'Text':
      return 'text';
    case 'Integer':
    case 'Number':
      return 'number';
    case 'Date':
      return 'date';
    case 'Boolean':
      return 'boolean';
    case 'RichText':
      return 'richText';
    case 'Link':
      return f.linkType === 'Asset' ? 'asset' : null;
    case 'Array':
      if (f.items?.type === 'Link') return f.items.linkType === 'Asset' ? 'assetList' : null;
      return f.items?.type === 'Symbol' ? 'list' : null;
    default:
      // Entry links, Object, Location: not mapped yet.
      return null;
  }
}

export function isEligibleField(f: ContentTypeField): boolean {
  return !f.disabled && !f.omitted && fieldKind(f) !== null;
}

export function deriveSyncFields(contentType: ContentTypeLike, fieldIds?: string[] | null): SyncField[] {
  const wanted = fieldIds && fieldIds.length ? new Set(fieldIds) : null;
  return contentType.fields
    .filter((f) => isEligibleField(f) && (!wanted || wanted.has(f.id)))
    .map((f) => {
      const attributeName = pascalCase(f.id);
      return {
        fieldId: f.id,
        label: f.name,
        kind: fieldKind(f) as FieldKind,
        localized: !!f.localized,
        attributeName,
        ingestFieldName: `${attributeName}_c`,
      };
    });
}

// Decision names must be API-name safe; entry ids may contain '-' or '.'.
export function decisionName(entryId: string, locale: string): string {
  return `E_${entryId}_${locale}`.replace(/[^A-Za-z0-9_]/g, '_');
}

// Contentful locale code -> the Salesforce-style code written to `locale` (en-US -> en_US). The
// site's decision request (context.locale) must send the same form.
export function sfLocale(code: string): string {
  return code.replace(/-/g, '_');
}

export function localizationId(entryId: string, locale: string): string {
  return `${entryId}_${sfLocale(locale)}`;
}

function localizedValue(entry: EntryLike, fieldId: string, locale: string, locales: LocaleLike[]): unknown {
  const byLocale = entry.fields[fieldId];
  if (!byLocale) return undefined;
  const seen = new Set<string>();
  let code: string | null | undefined = locale;
  while (code && !seen.has(code)) {
    seen.add(code);
    if (byLocale[code] !== undefined) return byLocale[code];
    code = locales.find((l) => l.code === code)?.fallbackCode;
  }
  const defaultCode = locales.find((l) => l.default)?.code;
  return defaultCode ? byLocale[defaultCode] : undefined;
}

function richTextToPlain(node: any): string {
  if (!node) return '';
  if (node.nodeType === 'text') return node.value ?? '';
  const inner = (node.content ?? []).map(richTextToPlain).join('');
  return ['paragraph', 'heading-1', 'heading-2', 'heading-3', 'list-item'].includes(node.nodeType) ? `${inner}\n` : inner;
}

// Asset ids referenced by the synced asset fields, so callers can resolve URLs in one batch.
export function collectAssetIds(entry: EntryLike, fields: SyncField[]): string[] {
  const ids = new Set<string>();
  for (const f of fields) {
    if (f.kind !== 'asset' && f.kind !== 'assetList') continue;
    for (const v of Object.values(entry.fields[f.fieldId] ?? {})) {
      for (const link of Array.isArray(v) ? v : [v]) {
        const id = (link as any)?.sys?.id;
        if (id) ids.add(id);
      }
    }
  }
  return [...ids];
}

// assetUrls: asset id -> absolute URL (https:), resolved by the caller.
export function formatValue(kind: FieldKind, raw: unknown, assetUrls: Map<string, string>): string | number | null {
  if (raw === undefined || raw === null) return null;
  switch (kind) {
    case 'number':
      return typeof raw === 'number' ? raw : Number(raw);
    case 'boolean':
      return raw ? 'true' : 'false';
    case 'date':
      return String(raw);
    case 'asset':
      return assetUrls.get((raw as any)?.sys?.id) ?? null;
    case 'assetList': {
      // Comma-joined URLs, in field order; links to deleted or file-less assets are dropped.
      const urls = (Array.isArray(raw) ? raw : [raw]).map((l) => assetUrls.get((l as any)?.sys?.id)).filter(Boolean);
      return urls.length ? urls.join(',') : null;
    }
    case 'richText':
      return richTextToPlain(raw).trim();
    case 'list':
      return Array.isArray(raw) ? raw.join(',') : String(raw);
    default:
      return String(raw);
  }
}

// ManualContent decision attributeValues — strings only, blanks omitted (partial sets are accepted).
export function entryToAttributeValues(
  entry: EntryLike,
  locale: string,
  fields: SyncField[],
  locales: LocaleLike[],
  assetUrls: Map<string, string>
): { attributeName: string; value: string }[] {
  const out: { attributeName: string; value: string }[] = [];
  for (const f of fields) {
    const v = formatValue(f.kind, localizedValue(entry, f.fieldId, locale, locales), assetUrls);
    if (v === null || v === '') continue;
    out.push({ attributeName: f.attributeName, value: String(v) });
  }
  return out;
}

type IngestRow = Record<string, string | number | null>;

// Every schema field must be present on an Ingestion API row, so blanks are sent as ''/null.
function fillFields(
  row: IngestRow,
  entry: EntryLike,
  locale: string,
  fields: SyncField[],
  locales: LocaleLike[],
  assetUrls: Map<string, string>
) {
  for (const f of fields) {
    const v = formatValue(f.kind, localizedValue(entry, f.fieldId, locale, locales), assetUrls);
    row[f.ingestFieldName] = v ?? (f.kind === 'number' ? null : '');
  }
  return row;
}

const publishedAt = (entry: EntryLike) => entry.sys.publishedAt ?? entry.sys.updatedAt ?? new Date().toISOString();

// Root row: one per entry, every selected field at its default-locale value.
export function entryToRootRow(entry: EntryLike, fields: SyncField[], locales: LocaleLike[], assetUrls: Map<string, string>): IngestRow {
  const defaultCode = locales.find((l) => l.default)?.code ?? locales[0]?.code ?? 'en-US';
  const row: IngestRow = {
    EntryId_c: entry.sys.id,
    PublishedAt_c: publishedAt(entry),
    CreatedAt_c: entry.sys.createdAt ?? entry.sys.publishedAt ?? new Date().toISOString(),
  };
  return fillFields(row, entry, defaultCode, fields, locales, assetUrls);
}

// Locales whose own values (not a fallback) exist for at least one of the localized fields.
export function localesWithContent(entry: EntryLike, fields: SyncField[], locales: LocaleLike[]): string[] {
  const localized = tableFields(fields, 'localization');
  return locales
    .map((l) => l.code)
    .filter((code) =>
      localized.some((f) => {
        const v = entry.fields[f.fieldId]?.[code];
        return v !== undefined && v !== null && v !== '';
      })
    );
}

// Localization rows: one per locale with its own content, localized fields only. Within a row,
// untranslated fields carry Contentful's fallback value, because Salesforce leaves a blank field
// blank (it only falls back to the root when the whole row is missing).
export function entryToLocalizationRows(
  entry: EntryLike,
  fields: SyncField[],
  locales: LocaleLike[],
  assetUrls: Map<string, string>,
  // Locales to emit rows for (empty = all). `locales` stays the full list for fallback chains.
  onlyCodes: string[] = []
): IngestRow[] {
  const localized = tableFields(fields, 'localization');
  if (!localized.length) return [];
  const codes = localesWithContent(entry, fields, locales).filter((c) => !onlyCodes.length || onlyCodes.includes(c));
  return codes.map((code) =>
    fillFields(
      {
        LocalizationId_c: localizationId(entry.sys.id, code),
        EntryId_c: entry.sys.id,
        locale_c: sfLocale(code),
        PublishedAt_c: publishedAt(entry),
      },
      entry,
      code,
      localized,
      locales,
      assetUrls
    )
  );
}

// OpenAPI doc for the Ingestion API connector's schema upload — the same shape Data Cloud exports
// (components.schemas.<Object>.properties). Manual fallback only: provisionRecommendations now
// registers the schema via PUT /ssot/connections/{id}/schema with explicit names and labels.
// TODO(verify): confirm a UI YAML upload keeps these property names verbatim.
export function buildIngestOpenApiYaml(objectNames: Record<IngestTable, string>, fields: SyncField[]): string {
  const lines = ['openapi: 3.0.3', 'components:', '  schemas:'];
  const prop = (name: string, type: string, format?: string) => {
    lines.push(`        ${name}:`, `          type: ${type}`);
    if (format) lines.push(`          format: ${format}`);
  };
  for (const table of ['root', 'localization'] as const) {
    lines.push(`    ${objectNames[table]}:`, '      type: object', '      properties:');
    for (const f of FIXED_INGEST_FIELDS[table]) prop(f.ingestFieldName, f.type, f.format);
    for (const f of tableFields(fields, table)) {
      if (f.kind === 'number') prop(f.ingestFieldName, 'number');
      else if (f.kind === 'date') prop(f.ingestFieldName, 'string', 'date-time');
      else prop(f.ingestFieldName, 'string');
    }
  }
  return `${lines.join('\n')}\n`;
}
