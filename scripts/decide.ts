/**
 * Dev runner: request a Personalization Point at runtime, the way a site's server would.
 *
 *   npx esbuild scripts/decide.ts --bundle --platform=node --format=esm --outfile=/tmp/decide.mjs
 *   node /tmp/decide.mjs <token.json> <pointName> [individualId] [locale, Salesforce style: de_DE]
 */
import { readFileSync } from 'node:fs';
import { getCdpSession, sfFetch } from '../app/functions/lib/sfAuth';

const [tokenPath, pointName, individualId, locale] = process.argv.slice(2);
const token = JSON.parse(readFileSync(tokenPath, 'utf8'));
const cdp = await getCdpSession({ instanceUrl: token.instance_url, accessToken: token.access_token });
const res = await sfFetch(cdp, `${cdp.tenantUrl}/personalization/decisions`, {
  method: 'POST',
  body: { personalizationPoints: [{ name: pointName }], context: { ...(individualId ? { individualId } : {}), ...(locale ? { locale } : {}) } },
});
console.log(JSON.stringify(res, null, 2));
