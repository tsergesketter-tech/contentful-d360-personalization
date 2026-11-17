/**
 * Dev runner: push a content type's published entries to its root + localization ingest objects
 * with the app's own row builders, the way the publish sync does. Reads CONTENTFUL_ACCESS_TOKEN (CMA) from the env,
 * or falls back to CONTENTFUL_CDA_TOKEN (Delivery API; only sees published content, which is all this pushes).
 *
 *   npx esbuild scripts/push-entries.ts --bundle --platform=node --format=esm --outfile=/tmp/push-entries.mjs
 *   node /tmp/push-entries.mjs <token.json> <spaceId> <contentTypeId>
 */
import { readFileSync } from 'node:fs';
import { collectAssetIds, deriveSyncFields, entryToLocalizationRows, entryToRootRow } from '../app/functions/lib/fieldMapping';
import { recommendationNames } from '../app/functions/lib/linkage';
import { pushRows } from '../app/functions/lib/dataCloud';
import { getCdpSession } from '../app/functions/lib/sfAuth';

const [tokenPath, spaceId, ctId] = process.argv.slice(2);
const token = JSON.parse(readFileSync(tokenPath, 'utf8'));
const core = { instanceUrl: token.instance_url, accessToken: token.access_token };
const cdaToken = process.env.CONTENTFUL_ACCESS_TOKEN ? '' : process.env.CONTENTFUL_CDA_TOKEN;
const cma = async (path: string) => {
  // CDA needs locale=* to return every locale's values, the shape CMA returns by default.
  const url = cdaToken
    ? `https://cdn.contentful.com/spaces/${spaceId}/environments/master${path}${path.includes('?') ? '&' : '?'}locale=*`
    : `https://api.contentful.com/spaces/${spaceId}/environments/master${path}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${cdaToken || process.env.CONTENTFUL_ACCESS_TOKEN}` },
  });
  if (!res.ok) throw new Error(`CMA ${path} ${res.status}`);
  return res.json();
};

const contentType = await cma(`/content_types/${ctId}`);
const locales = (await cma('/locales')).items;
const entries = (await cma(`/entries?content_type=${ctId}${cdaToken ? '' : '&sys.publishedAt[exists]=true'}&limit=200`)).items;
const fields = deriveSyncFields(contentType, []);

const assetIds = [...new Set(entries.flatMap((e: any) => collectAssetIds(e, fields)))];
const assetUrls = new Map<string, string>();
if (assetIds.length) {
  for (const a of (await cma(`/assets?sys.id[in]=${assetIds.join(',')}`)).items) {
    const url = Object.values<any>(a.fields?.file ?? {})[0]?.url;
    if (url) assetUrls.set(a.sys.id, url.startsWith('//') ? `https:${url}` : url);
  }
}

const names = recommendationNames(ctId);
const rootRows = entries.map((e: any) => entryToRootRow(e, fields, locales, assetUrls));
const locRows = entries.flatMap((e: any) => entryToLocalizationRows(e, fields, locales, assetUrls));
const cdp = await getCdpSession(core);
const source = process.env.D360_INGEST_SOURCE_NAME || 'Contentful';
await pushRows(cdp, source, names.root.objectName, rootRows);
if (locRows.length) await pushRows(cdp, source, names.localization.objectName, locRows);
console.log(`Pushed ${rootRows.length} root + ${locRows.length} localization row(s):`);
for (const r of [...rootRows, ...locRows]) console.log(JSON.stringify(r));
