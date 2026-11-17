/**
 * "Embed code" for a synced content type: what the site adds to request its Point and render what
 * comes back. Pure, so the admin Page can generate it.
 *
 * Response shapes (proven live, POST {tenant}/personalization/decisions and the browser SDK's
 * SalesforceInteractions.Personalization.fetch, 2026-11-17 on salesforce-wkl086):
 *   Recommendations: personalizations[0].data[] = ranked items keyed by DMO field (Headline__c ...)
 *   Manual content:  personalizations[0].attributes = the one decision chosen, keyed by schema
 *                    attribute (Headline ...), plus EntryId / ItemType
 * One Recommendations Point serves every locale: the request carries the locale (Salesforce style,
 * en_US) and the localization setup in Salesforce swaps in the matching localization row.
 * Each rendered item carries data-sfp-* so lib/tracking.ts can report views and clicks.
 *
 * The browser fetch needs SalesforceInteractions.init to have run on the page (it sets the tenant
 * endpoint); without it the SDK throws INIT_REQUIRES_TSE.
 */
import { catalogType } from './tracking';

export type EmbedMode = 'manual' | 'recommendations';

export type EmbedInput = {
  mode?: EmbedMode;
  contentTypeId: string;
  pointName: string;
  // Default locale, Salesforce style (en_US); used in the server example.
  defaultLocale: string;
  // Recommendations: DMO field names (X__c). Manual: schema attribute names (X).
  fieldNames: string[];
  tenantUrl?: string;
  zoneSelector?: string;
};

// Bookkeeping fields every row carries; not content worth rendering.
const SYSTEM_FIELDS = new Set(['EntryId', 'ItemType', 'PublishedAt', 'CreatedAt', 'LocalizationId', 'locale']);
const bare = (name: string) => name.replace(/__c$/, '');
const pick = (fields: string[], ...candidates: string[]) => fields.find((f) => candidates.includes(bare(f)));

// A starting render: heading / image / CTA when the type has them, then up to two other fields.
function renderFunction(input: EmbedInput, itemType: string, idField: string): string {
  const f = input.fieldNames;
  const heading = pick(f, 'Headline', 'Title', 'Name', 'InternalName');
  const image = pick(f, 'HeroImage', 'Image', 'CardImage');
  const ctaUrl = pick(f, 'CtaUrl', 'CtaHref', 'Url');
  const ctaLabel = pick(f, 'CtaLabel');
  const shown = new Set([heading, image, ctaUrl, ctaLabel]);
  const rest = f.filter((n) => !shown.has(n) && !SYSTEM_FIELDS.has(bare(n)));
  return [
    `function renderItem(item, i) {`,
    `  // Fields returned: ${f.join(', ')}`,
    `  return '<div data-sfp-item-type="' + esc(${itemType}) + '" data-sfp-item-id="' + esc(item.${idField}) + '"' +`,
    `    ' data-sfp-point="${input.pointName}" data-sfp-position="' + (i + 1) + '">' +`,
    ...(image ? [`    (item.${image} ? '<img src="' + esc(item.${image}) + '" alt="">' : '') +`] : []),
    ...(heading ? [`    '<h3>' + esc(item.${heading}) + '</h3>' +`] : []),
    ...rest.slice(0, 2).map((n) => `    (item.${n} ? '<p>' + esc(item.${n}) + '</p>' : '') +`),
    ...(ctaUrl ? [`    '<a href="' + esc(item.${ctaUrl}) + '">' + esc(${ctaLabel ? `item.${ctaLabel}` : `'Learn more'`}) + '</a>' +`] : []),
    `    '</div>';`,
    `}`,
  ].join('\n');
}

// The zone selector names the element the items render into; the snippet creates it when it is a
// plain #id or .class, so the generated container and the query always agree.
function container(zoneSelector: string | undefined, contentTypeId: string): { html: string; selector: string } {
  const sel = zoneSelector?.trim() || `#${contentTypeId}-personalization`;
  const id = /^#([A-Za-z][\w-]*)$/.exec(sel)?.[1];
  const cls = /^\.([A-Za-z][\w-]*)$/.exec(sel)?.[1];
  const html = id ? `<div id="${id}"></div>` : cls ? `<div class="${cls}"></div>` : `<!-- render target: an existing element matching ${sel} -->`;
  return { html, selector: sel };
}

export function buildRecommendationsEmbed(input: EmbedInput): { browser: string; server: string } {
  const mode = input.mode ?? 'recommendations';
  const manual = mode === 'manual';
  const target = container(input.zoneSelector, input.contentTypeId);
  const itemsExpr = manual
    ? `p && p.attributes && p.attributes.EntryId ? [p.attributes] : []`
    : `(p && p.data) || []`;
  const browser = `<!-- ${input.contentTypeId}: ${manual ? 'personalized content' : 'recommended items'} (generated) -->
${target.html}
<script>
// Needs SalesforceInteractions.init(...) on the page first (normally the site's sitemap).
// Scoped so several snippets can share a page.
(function () {
function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
${renderFunction(input, manual ? 'item.ItemType' : `'${catalogType(input.contentTypeId)}'`, manual ? 'EntryId' : 'EntryId__c')}

SalesforceInteractions.Personalization.fetch(['${input.pointName}']).then(function (res) {
  var p = (res.personalizations || []).find(function (x) { return x.personalizationPointName === '${input.pointName}'; });
  var items = ${itemsExpr};
  var el = document.querySelector('${target.selector}');
  if (el && items.length) el.innerHTML = items.map(renderItem).join('');
}).catch(function (e) { console.warn('${input.pointName}:', e); });
})();
</script>`;

  const tenant = input.tenantUrl ? `https://${input.tenantUrl.replace(/^https?:\/\//, '')}` : 'https://<tenant>';
  const server = `# Server-side: CDP token from POST {core}/services/a360/token, then
curl -X POST '${tenant}/personalization/decisions' \\
  -H 'Authorization: Bearer <CDP_TOKEN>' -H 'Content-Type: application/json' \\
  -d '{"personalizationPoints":[{"name":"${input.pointName}"}],"context":{"individualId":"<INDIVIDUAL_ID>"${manual ? '' : `,"locale":"${input.defaultLocale}"`}}}'
${
  manual
    ? `# -> personalizations[0].attributes = { ${input.fieldNames.join(', ')} } for the decision chosen`
    : `# context.locale (en_US style) picks the translation; untranslated items fall back to the root values.
# -> personalizations[0].data[] = items with ${input.fieldNames.join(', ')}`
}`;

  return { browser, server };
}
