/**
 * Website engagement tracking through the site's Salesforce Interactions (Data Cloud Web) SDK.
 *
 * A standalone script (buildTrackingScript) is added once, after the site's web connector beacon
 * (`<script src="…/c360a.min.js">`) — the site's sitemap is never edited. It watches any element
 * tagged data-sfp-item-type / data-sfp-item-id and sends standard catalog interactions:
 *   impression (≥ viewThreshold visible, once per element per page)  View Catalog Object
 *   click                                                            View Catalog Object Detail
 * with catalogObject { type, id, attributes: { zone, point, position, locale } }. The SDK maps
 * these to eventType `catalog` and flattens attributes.zone -> attributeZone (and so on).
 *
 * The web connector's `catalog` event schema must carry every field sent, or Data Cloud drops it:
 * CATALOG_EVENT_FIELDS below is the one list both the snippet and the schema provisioning
 * (provisionRecommendations, rankingStrategy=mostEngaged) use, and the admin Page only publishes
 * the tracking config once the pipeline reports that schema in place.
 *
 * The per-content-type config (buildTrackingConfig: zones per content type) is published by the
 * admin Page as a Contentful entry (TRACKING_CONFIG_ENTRY_ID) that the script fetches from the CDA.
 * Events are keyed by the Contentful entry id — the same key the root DMO carries as EntryId,
 * which the most-engaged CI counts on. Consent is the site's: the SDK collects nothing without it.
 */
import { pascalCase } from './fieldMapping';

export const TRACKING_CONTENT_TYPE = 'personalizationTrackingConfig';
export const TRACKING_CONFIG_ENTRY_ID = 'sfpTrackingConfig';

// Attributes prepended to every ManualContent schema and decision so the site can tag what it
// rendered. (Recommendations return item DMO fields, which already include EntryId_c.)
export const MANUAL_FIXED_ATTRIBUTES = [
  { name: 'EntryId', label: 'Entry Id' },
  { name: 'ItemType', label: 'Item Type' },
] as const;

export function catalogType(contentTypeId: string): string {
  return pascalCase(contentTypeId);
}

// The catalog event definition on the web connector, developerName `catalog` (the SDK hardcodes
// that eventType for catalog interactions). Base fields are the SDK's; Data Cloud requires the
// ones marked required on every Engagement event. `send` = attributes the script sets.
export const CATALOG_EVENT = 'catalog';
export const CATALOG_EVENT_LABEL = 'Catalog';
export const CATALOG_ATTRIBUTES = ['zone', 'point', 'position', 'locale'] as const;

export type WebEventField = { name: string; dataType: 'Text' | 'DateTime' | 'Number'; required?: boolean; primaryKey?: boolean };

export const CATALOG_EVENT_FIELDS: WebEventField[] = [
  { name: 'eventId', dataType: 'Text', required: true, primaryKey: true },
  { name: 'dateTime', dataType: 'DateTime', required: true },
  { name: 'deviceId', dataType: 'Text', required: true },
  { name: 'eventType', dataType: 'Text', required: true },
  { name: 'category', dataType: 'Text', required: true },
  { name: 'sessionId', dataType: 'Text', required: true },
  { name: 'interactionName', dataType: 'Text', required: true },
  { name: 'id', dataType: 'Text', required: true },
  { name: 'type', dataType: 'Text', required: true },
  // Page context the SDK adds to every event.
  ...['pageView', 'sourceUrl', 'sourceUrlReferrer', 'sourceChannel', 'sourceLocale', 'sourcePageType'].map((name) => ({
    name,
    dataType: 'Text' as const,
  })),
  ...CATALOG_ATTRIBUTES.map((a) => ({ name: attributeField(a), dataType: 'Text' as const })),
];

// catalogObject.attributes.zone arrives as attributeZone.
export function attributeField(attribute: string): string {
  return `attribute${attribute.charAt(0).toUpperCase()}${attribute.slice(1)}`;
}

export type TrackingZone = { name: string; selector: string };

export type TrackingConfig = {
  version: number;
  generatedAt: string;
  itemIdAttribute: string;
  itemTypeAttribute: string;
  pointAttribute: string;
  positionAttribute: string;
  viewInteraction: string;
  clickInteraction: string;
  viewThreshold: number;
  // catalogObject.attributes the script sends; each is a field on the connector's catalog schema.
  attributes: string[];
  items: { contentTypeId: string; catalogType: string; zones: TrackingZone[] }[];
};

export function buildTrackingConfig(
  linkages: { contentTypeId: string; zoneName?: string; zoneSelector?: string }[],
  previousVersion = 0
): TrackingConfig {
  return {
    version: previousVersion + 1,
    generatedAt: new Date().toISOString(),
    itemIdAttribute: 'data-sfp-item-id',
    itemTypeAttribute: 'data-sfp-item-type',
    pointAttribute: 'data-sfp-point',
    positionAttribute: 'data-sfp-position',
    viewInteraction: 'View Catalog Object',
    clickInteraction: 'View Catalog Object Detail',
    viewThreshold: 0.5,
    attributes: [...CATALOG_ATTRIBUTES],
    items: linkages.map((l) => ({
      contentTypeId: l.contentTypeId,
      catalogType: catalogType(l.contentTypeId),
      zones: l.zoneName && l.zoneSelector ? [{ name: l.zoneName, selector: l.zoneSelector }] : [],
    })),
  };
}

export function buildMarkupExample(contentTypeId: string, zoneSelector?: string): string {
  const cls = zoneSelector?.startsWith('.') ? zoneSelector.slice(1) : 'personalized-banner';
  return [
    `<!-- Render the Personalization response; echo the item identity it returns -->`,
    `<div class="${cls}">`,
    `  <div data-sfp-item-type="${catalogType(contentTypeId)}"`,
    `       data-sfp-item-id="{{ EntryId }}"`,
    `       data-sfp-point="{{ point name }}" data-sfp-position="{{ 1-based slot }}">`,
    `    <h2>{{ Headline }}</h2>`,
    `    <a href="{{ CtaUrl }}">{{ CtaLabel }}</a>`,
    `  </div>`,
    `</div>`,
  ].join('\n');
}

/**
 * The once-added tracking script: goes after the site's web connector beacon (and its consent
 * setup), no sitemap edit. Waits for SalesforceInteractions, then tracks tagged elements.
 */
export function buildTrackingScript(input: { spaceId: string; environmentId: string; cdaToken?: string }): string {
  const token = input.cdaToken || '<CONTENTFUL_DELIVERY_TOKEN>';
  return `<!-- Contentful -> Salesforce Personalization engagement tracking (generated; add once, after the beacon) -->
<script>
(function () {
  var CONFIG_URL = 'https://cdn.contentful.com/spaces/${input.spaceId}/environments/${input.environmentId}/entries/${TRACKING_CONFIG_ENTRY_ID}?access_token=${token}';

  function whenReady(fn, tries) {
    if (window.SalesforceInteractions && SalesforceInteractions.sendEvent) return fn(SalesforceInteractions);
    if ((tries || 0) < 100) setTimeout(function () { whenReady(fn, (tries || 0) + 1); }, 100);
  }

  fetch(CONFIG_URL)
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (entry) {
      var cfg = entry && entry.fields && entry.fields.config;
      if (!cfg) return; // tracking config not published yet
      whenReady(function (SI) { track(SI, cfg); });
    })
    .catch(function () {});

  function track(SI, cfg) {
    var selector = '[' + cfg.itemIdAttribute + '][' + cfg.itemTypeAttribute + ']';
    var zones = cfg.items.reduce(function (all, item) { return all.concat(item.zones); }, []);
    var lang = document.documentElement.lang;
    var locale = lang ? lang.replace(/-/g, '_') : '';

    // Only attributes on the connector's catalog schema (cfg.attributes); anything else is dropped.
    function catalogObject(el) {
      var zone = zones.find(function (z) { return el.closest(z.selector); });
      var values = {
        zone: zone ? zone.name : '',
        point: el.getAttribute(cfg.pointAttribute) || '',
        position: el.getAttribute(cfg.positionAttribute) || '',
        locale: locale,
      };
      var attributes = {};
      cfg.attributes.forEach(function (a) { if (values[a]) attributes[a] = values[a]; });
      return { type: el.getAttribute(cfg.itemTypeAttribute), id: el.getAttribute(cfg.itemIdAttribute), attributes: attributes };
    }
    function send(name, el) {
      SI.sendEvent({ interaction: { name: name, catalogObject: catalogObject(el) } });
    }

    document.addEventListener('click', function (e) {
      var el = e.target.closest && e.target.closest(selector);
      if (el) send(cfg.clickInteraction, el);
    }, true);

    // One impression per element per page view, once it's at least viewThreshold visible.
    var seen = new WeakSet();
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting || seen.has(en.target)) return;
        seen.add(en.target);
        send(cfg.viewInteraction, en.target);
      });
    }, { threshold: cfg.viewThreshold });
    var watch = function () { document.querySelectorAll(selector).forEach(function (el) { io.observe(el); }); };
    watch();
    new MutationObserver(watch).observe(document.body, { childList: true, subtree: true });
  }
})();
</script>`;
}
