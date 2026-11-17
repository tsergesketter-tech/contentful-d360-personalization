/**
 * Dev runner: execute the provisionRecommendations pipeline locally against the org, without
 * deploying the app. Uses an already-minted core token and a content type JSON from the CMA.
 *
 *   npx esbuild scripts/run-pipeline.ts --bundle --platform=node --format=esm --outfile=/tmp/run-pipeline.mjs
 *   [RANK=mostEngaged D360_WEB_CONNECTOR_NAME=...] node /tmp/run-pipeline.mjs <token.json> <contentType.json> [status|provision]
 */
import { readFileSync } from 'node:fs';
import { runPipeline } from '../app/functions/provisionRecommendations';
import { defaultNames, type Linkage } from '../app/functions/lib/linkage';
import { type SfParams } from '../app/functions/lib/sfAuth';

// The VPN route to the org drops connects now and then; retry those (never a sent request).
const rawFetch = globalThis.fetch;
globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rawFetch(...args);
    } catch (e: any) {
      if (attempt >= 5 || e?.cause?.code !== 'UND_ERR_CONNECT_TIMEOUT') throw e;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
};

const [tokenPath, ctPath, op = 'status'] = process.argv.slice(2);
const token = JSON.parse(readFileSync(tokenPath, 'utf8'));
const contentType = JSON.parse(readFileSync(ctPath, 'utf8'));
const core = { instanceUrl: token.instance_url, accessToken: token.access_token };
const sf: SfParams = {
  instanceUrl: token.instance_url,
  clientId: '',
  clientSecret: '',
  ingestSourceName: process.env.D360_INGEST_SOURCE_NAME || 'Contentful',
  ingestConnectionId: '',
  dataSpace: 'default',
  profileDataGraphName: process.env.PROFILE_DATA_GRAPH_NAME || 'Real_Time_Individuals',
  webConnectorName: process.env.D360_WEB_CONNECTOR_NAME || '',
};
const ctId = contentType.sys.id;
const linkage: Linkage = {
  entryId: 'local',
  contentTypeId: ctId,
  isActive: true,
  syncManual: false,
  syncRecommendations: true,
  fieldIds: [],
  recordScope: 'all',
  selectedEntryIds: [],
  ...defaultNames(ctId),
  rankingStrategy: process.env.RANK === 'mostEngaged' ? 'mostEngaged' : 'newest',
};

const res = await runPipeline(core, sf, linkage, contentType, op === 'provision');
for (const s of res.steps) console.log(`${s.state.padEnd(8)} ${s.label}${s.detail ? `\n         ${s.detail.slice(0, 600)}` : ''}`);
console.log(res.ready ? 'READY' : 'NOT READY', JSON.stringify(res.names));
