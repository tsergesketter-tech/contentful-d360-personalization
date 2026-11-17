import { describe, expect, it } from 'vitest';
import {
  buildMarkupExample,
  buildTrackingConfig,
  buildTrackingScript,
  CATALOG_ATTRIBUTES,
  CATALOG_EVENT_FIELDS,
  catalogType,
} from './tracking';
import { recommendationNames } from './linkage';
import { webDloColumn } from './dataCloud';

describe('tracking', () => {
  it('builds a config with zones only where both name and selector are set', () => {
    const cfg = buildTrackingConfig(
      [
        { contentTypeId: 'travelOffer', zoneName: 'home_hero', zoneSelector: '.hero-banner' },
        { contentTypeId: 'article', zoneName: 'orphan' },
      ],
      3
    );
    expect(cfg.version).toBe(4);
    expect(cfg.viewInteraction).toBe('View Catalog Object');
    expect(cfg.clickInteraction).toBe('View Catalog Object Detail');
    expect(cfg.items).toEqual([
      { contentTypeId: 'travelOffer', catalogType: 'TravelOffer', zones: [{ name: 'home_hero', selector: '.hero-banner' }] },
      { contentTypeId: 'article', catalogType: 'Article', zones: [] },
    ]);
  });

  it('only sends attributes the catalog event schema carries', () => {
    const schema = new Set(CATALOG_EVENT_FIELDS.map((f) => f.name));
    for (const a of buildTrackingConfig([]).attributes) expect(schema.has(`attribute${a[0].toUpperCase()}${a.slice(1)}`)).toBe(true);
    expect(CATALOG_ATTRIBUTES).toEqual(['zone', 'point', 'position', 'locale']);
    // The SDK's required base fields, keyed by eventId.
    expect(CATALOG_EVENT_FIELDS.filter((f) => f.required).map((f) => f.name)).toEqual(
      expect.arrayContaining(['eventId', 'dateTime', 'deviceId', 'eventType', 'category', 'sessionId', 'id', 'type'])
    );
    const dlo = ['eventId', 'catalog_id', 'attributeZone__c', 'catalog_attributeZone'];
    expect(webDloColumn(dlo, 'catalog', 'eventId')).toBe('eventId');
    expect(webDloColumn(dlo, 'catalog', 'id')).toBe('catalog_id');
    // Prefixed (came with the event) wins over unprefixed (added later via syncSchema).
    expect(webDloColumn(dlo, 'catalog', 'attributeZone')).toBe('catalog_attributeZone');
    expect(webDloColumn(['attributeZone__c'], 'catalog', 'attributeZone')).toBe('attributeZone');
    expect(webDloColumn([], 'catalog', 'type')).toBeNull();
  });

  it('tags markup with the catalog type and entry id', () => {
    const html = buildMarkupExample('travelOffer', '.hero-banner');
    expect(html).toContain('class="hero-banner"');
    expect(html).toContain(`data-sfp-item-type="${catalogType('travelOffer')}"`);
    expect(html).toContain('data-sfp-item-id="{{ EntryId }}"');
  });

  it('generates a syntactically valid standalone script pointing at the config entry', () => {
    const html = buildTrackingScript({ spaceId: 'sp1', environmentId: 'master', cdaToken: 'tok' });
    const js = html.replace(/^[\s\S]*?<script>/, '').replace(/<\/script>\s*$/, '');
    expect(() => new Function(js)).not.toThrow();
    expect(js).toContain('/spaces/sp1/environments/master/entries/sfpTrackingConfig?access_token=tok');
    expect(js).not.toContain('initSitemap');
  });

  it('names ranking objects per strategy, ignoring a name left by the other one', () => {
    expect(recommendationNames('paloniaTravelOffer').recommenderName).toBe('PaloniaTravelOffer_Newest');
    const engaged = recommendationNames('paloniaTravelOffer', {
      rankingStrategy: 'mostEngaged',
      dataGraphName: 'PaloniaTravelOffer_Catalog',
      recommenderName: 'PaloniaTravelOffer_Newest',
    });
    expect(engaged).toMatchObject({
      ciName: 'PaloniaTravelOfferRoot_MostEngaged__cio',
      dataGraphName: 'PaloniaTravelOffer_Engaged',
      recommenderName: 'PaloniaTravelOffer_MostEngaged',
      pointName: 'PaloniaTravelOffer_Recommendations',
    });
  });
});
