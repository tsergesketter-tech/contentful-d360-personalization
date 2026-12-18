import { describe, expect, it } from 'vitest';
import {
  buildIngestOpenApiYaml,
  collectAssetIds,
  decisionName,
  deriveSyncFields,
  entryToAttributeValues,
  entryToLocalizationRows,
  entryToRootRow,
  ingestFieldSpecs,
  localizationId,
  sfLocale,
  type ContentTypeLike,
  type EntryLike,
  type LocaleLike,
} from './fieldMapping';

const contentType: ContentTypeLike = {
  sys: { id: 'travelOffer' },
  name: 'Travel Offer',
  displayField: 'internalName',
  fields: [
    { id: 'internalName', name: 'Internal Name', type: 'Symbol' },
    { id: 'headline', name: 'Headline', type: 'Symbol', localized: true },
    { id: 'priceFrom', name: 'Price From', type: 'Number' },
    { id: 'heroImage', name: 'Hero Image', type: 'Link', linkType: 'Asset' },
    { id: 'bodyCopy', name: 'Body Copy', type: 'RichText' },
    { id: 'related', name: 'Related', type: 'Link', linkType: 'Entry' },
    { id: 'gallery', name: 'Gallery', type: 'Array', items: { type: 'Link', linkType: 'Asset' } },
    { id: 'cards', name: 'Cards', type: 'Array', items: { type: 'Link', linkType: 'Entry' } },
    { id: 'legacy', name: 'Legacy', type: 'Symbol', disabled: true },
  ],
};

const locales: LocaleLike[] = [
  { code: 'en-US', default: true },
  { code: 'de-DE', fallbackCode: 'en-US' },
];

const entry: EntryLike = {
  sys: { id: 'abc-123', publishedAt: '2026-10-02T12:00:00.000Z' },
  fields: {
    internalName: { 'en-US': 'Coastal Escape' },
    headline: { 'en-US': 'Escape to the Coast', 'de-DE': 'Ab an die Küste' },
    priceFrom: { 'en-US': 199.99 },
    heroImage: { 'en-US': { sys: { type: 'Link', linkType: 'Asset', id: 'img1' } } },
    gallery: {
      'en-US': [
        { sys: { type: 'Link', linkType: 'Asset', id: 'img2' } },
        { sys: { type: 'Link', linkType: 'Asset', id: 'deleted' } },
        { sys: { type: 'Link', linkType: 'Asset', id: 'img1' } },
      ],
    },
    bodyCopy: {
      'en-US': { nodeType: 'document', content: [{ nodeType: 'paragraph', content: [{ nodeType: 'text', value: 'Half price.' }] }] },
    },
  },
};

const assetUrls = new Map([
  ['img1', 'https://images.ctfassets.net/x/hero.jpg'],
  ['img2', 'https://images.ctfassets.net/x/two.jpg'],
]);

describe('fieldMapping', () => {
  it('derives only eligible fields, honoring the selection', () => {
    expect(deriveSyncFields(contentType).map((f) => f.fieldId)).toEqual(['internalName', 'headline', 'priceFrom', 'heroImage', 'bodyCopy', 'gallery']);
    const picked = deriveSyncFields(contentType, ['headline', 'related']);
    expect(picked).toEqual([
      { fieldId: 'headline', label: 'Headline', kind: 'text', localized: true, attributeName: 'Headline', ingestFieldName: 'Headline_c' },
    ]);
  });

  it('maps an entry to per-locale decision attribute values with fallback', () => {
    const fields = deriveSyncFields(contentType);
    const de = entryToAttributeValues(entry, 'de-DE', fields, locales, assetUrls);
    expect(de).toContainEqual({ attributeName: 'Headline', value: 'Ab an die Küste' });
    expect(de).toContainEqual({ attributeName: 'InternalName', value: 'Coastal Escape' }); // fell back to en-US
    expect(de).toContainEqual({ attributeName: 'HeroImage', value: 'https://images.ctfassets.net/x/hero.jpg' });
    expect(de).toContainEqual({ attributeName: 'BodyCopy', value: 'Half price.' });
    expect(de).toContainEqual({ attributeName: 'Gallery', value: 'https://images.ctfassets.net/x/two.jpg,https://images.ctfassets.net/x/hero.jpg' });
  });

  it('collects asset ids from single and list asset fields', () => {
    expect(collectAssetIds(entry, deriveSyncFields(contentType)).sort()).toEqual(['deleted', 'img1', 'img2']);
  });

  it('maps an entry to a complete root row at default-locale values', () => {
    const row = entryToRootRow(entry, deriveSyncFields(contentType, ['headline', 'priceFrom']), locales, assetUrls);
    expect(row).toEqual({
      EntryId_c: 'abc-123',
      PublishedAt_c: '2026-10-02T12:00:00.000Z',
      // No sys.createdAt on the fixture, so it falls back to publishedAt.
      CreatedAt_c: '2026-10-02T12:00:00.000Z',
      Headline_c: 'Escape to the Coast',
      PriceFrom_c: 199.99,
    });
  });

  it('emits localization rows only for locales with their own content, localized fields only', () => {
    const rows = entryToLocalizationRows(entry, deriveSyncFields(contentType, ['headline', 'priceFrom']), locales, assetUrls);
    expect(rows).toEqual([
      {
        LocalizationId_c: 'abc-123_en_US',
        EntryId_c: 'abc-123',
        locale_c: 'en_US',
        PublishedAt_c: '2026-10-02T12:00:00.000Z',
        Headline_c: 'Escape to the Coast',
      },
      {
        LocalizationId_c: 'abc-123_de_DE',
        EntryId_c: 'abc-123',
        locale_c: 'de_DE',
        PublishedAt_c: '2026-10-02T12:00:00.000Z',
        Headline_c: 'Ab an die Küste',
      },
    ]);
  });

  it("emits localization rows only for the linkage's selected locales", () => {
    const fields = deriveSyncFields(contentType, ['headline']);
    expect(entryToLocalizationRows(entry, fields, locales, assetUrls, ['de-DE']).map((r) => r.locale_c)).toEqual(['de_DE']);
  });

  it('emits no localization row for an untranslated locale or without localized fields', () => {
    const enOnly: EntryLike = { ...entry, fields: { ...entry.fields, headline: { 'en-US': 'Escape to the Coast' } } };
    const fields = deriveSyncFields(contentType, ['headline']);
    expect(entryToLocalizationRows(enOnly, fields, locales, assetUrls).map((r) => r.locale_c)).toEqual(['en_US']);
    expect(entryToLocalizationRows(entry, deriveSyncFields(contentType, ['priceFrom']), locales, assetUrls)).toEqual([]);
  });

  it('splits ingest fields per table', () => {
    const fields = deriveSyncFields(contentType, ['headline', 'priceFrom']);
    expect(ingestFieldSpecs(fields, 'root').map((f) => f.name)).toEqual([
      'EntryId_c',
      'PublishedAt_c',
      'CreatedAt_c',
      'Headline_c',
      'PriceFrom_c',
    ]);
    expect(ingestFieldSpecs(fields, 'localization').map((f) => f.name)).toEqual([
      'LocalizationId_c',
      'EntryId_c',
      'locale_c',
      'PublishedAt_c',
      'Headline_c',
    ]);
  });

  it('converts locale codes to Salesforce style', () => {
    expect(sfLocale('de-DE')).toBe('de_DE');
    expect(localizationId('abc-123', 'fr-CA')).toBe('abc-123_fr_CA');
  });

  it('builds API-name-safe decision names', () => {
    expect(decisionName('abc-123', 'de-DE')).toBe('E_abc_123_de_DE');
  });

  it('emits an OpenAPI schema with fixed + selected fields', () => {
    const yaml = buildIngestOpenApiYaml(
      { root: 'travelOfferRoot', localization: 'travelOfferLocalization' },
      deriveSyncFields(contentType, ['headline', 'priceFrom'])
    );
    expect(yaml).toContain('    travelOfferRoot:');
    expect(yaml).toContain('    travelOfferLocalization:');
    expect(yaml).toContain('        LocalizationId_c:');
    expect(yaml).toContain('        locale_c:');
    expect(yaml).toContain('        PriceFrom_c:\n          type: number');
    // Non-localized fields stay on the root only.
    expect(yaml.split('travelOfferLocalization:')[1]).not.toContain('PriceFrom_c');
  });
});
