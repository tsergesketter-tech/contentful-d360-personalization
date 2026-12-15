/**
 * Config-screen "Test connection": walks the auth handshake the other Functions depend on, one
 * check at a time, and turns Salesforce's terse OAuth errors into something an admin can act on.
 *
 *   1. core token     — client_credentials at {instance}/services/oauth2/token
 *   2. Data Cloud     — exchange at {instance}/services/a360/token -> tenant host
 *   3. tenant reach   — one call to the tenant host (proves it's in allowNetworks + has ingest scope)
 *   4. config names   — Ingestion connector, profile Data Graph, Web connector exist (warn only)
 */
import { findIngestConnection, findWebConnection, getDataGraph } from './dataCloud';
import { getCdpSession, getCoreSession, missingSfParams, type SfParams } from './sfAuth';

export type CheckState = 'pass' | 'fail' | 'warn' | 'skip';
export type Check = { id: string; label: string; state: CheckState; detail?: string; hint?: string; ms?: number };
export type OrgCheck = { org: string; instanceUrl: string; ok: boolean; checks: Check[] };

// Map Salesforce token-endpoint and network errors to a next step. Order matters: most specific first.
const HINTS: [RegExp, string][] = [
  [/invalid_client_id|client identifier invalid/i, "Salesforce doesn't recognise this client ID. Check it's the Consumer Key of an External Client App deployed in this org (not another org)."],
  [/invalid client credentials|invalid_client\b/i, "The client secret doesn't match this client ID. Copy the Consumer Secret again, or rotate it."],
  [/request not supported on this domain|unsupported_grant_type/i, 'Use the org\'s My Domain URL (https://…my.salesforce.com), and enable the Client Credentials flow on the External Client App.'],
  [/no client credentials user enabled/i, 'Set a run-as user for the Client Credentials flow on the External Client App\'s policies.'],
  [/user hasn't approved|inactive|user is not admin approved/i, 'The run-as user is inactive or not pre-authorised for this app. Check the app\'s policies and the user.'],
  [/invalid_scope|scope/i, 'Add the Data Cloud OAuth scopes (cdp_api, cdp_ingest_api, cdp_profile_api, cdp_query_api) and "Perform requests at any time" (refresh_token, offline_access) to the External Client App.'],
  [/\(401\)|INVALID_SESSION_ID|INVALID_AUTH_HEADER/i, 'The token was refused. Check the External Client App has the Data Cloud scopes and the run-as user has Data Cloud permissions.'],
  [/\(403\)|INSUFFICIENT_ACCESS/i, "The run-as user can't do this. Give it the Data Cloud Admin (or Architect) and Personalization permission sets."],
  [/fetch failed|ENOTFOUND|ECONNREFUSED|getaddrinfo|network|not allowed|blocked/i, "Couldn't reach this host. If the URL is right, add the host to the app manifest's allowNetworks and re-upload the bundle."],
];

export function hintFor(message: string): string | undefined {
  return HINTS.find(([re]) => re.test(message))?.[1];
}

const short = (s: string) => (s.length > 400 ? `${s.slice(0, 400)}…` : s);
const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

async function timed<T>(work: () => Promise<T>): Promise<{ value?: T; error?: string; ms: number }> {
  const t = Date.now();
  try {
    return { value: await work(), ms: Date.now() - t };
  } catch (e) {
    return { error: (e as Error).message || String(e), ms: Date.now() - t };
  }
}

export async function checkOrg(org: string, sf: SfParams): Promise<OrgCheck> {
  const checks: Check[] = [];
  const done = (ok = checks.every((c) => c.state !== 'fail')): OrgCheck => ({ org, instanceUrl: sf.instanceUrl, ok, checks });

  const missing = missingSfParams(sf);
  if (missing) {
    checks.push({ id: 'params', label: 'Credentials', state: 'fail', detail: missing });
    return done(false);
  }
  if (!/^https:\/\/[^/]+$/.test(sf.instanceUrl)) {
    checks.push({ id: 'params', label: 'Credentials', state: 'fail', detail: `Instance URL "${sf.instanceUrl}" should look like https://YOUR_DOMAIN.my.salesforce.com` });
    return done(false);
  }

  const core = await timed(() => getCoreSession(sf));
  if (!core.value) {
    checks.push({ id: 'core', label: `Salesforce token (${host(sf.instanceUrl)})`, state: 'fail', detail: short(core.error!), hint: hintFor(core.error!), ms: core.ms });
    return done(false);
  }
  checks.push({ id: 'core', label: `Salesforce token (${host(sf.instanceUrl)})`, state: 'pass', detail: 'Client credentials accepted.', ms: core.ms });

  const cdp = await timed(() => getCdpSession(core.value!));
  if (!cdp.value) {
    checks.push({ id: 'cdp', label: 'Data Cloud token exchange', state: 'fail', detail: short(cdp.error!), hint: hintFor(cdp.error!) ?? hintFor('scope'), ms: cdp.ms });
    return done(false);
  }
  const tenant = cdp.value.tenantUrl;
  checks.push({ id: 'cdp', label: 'Data Cloud token exchange', state: 'pass', detail: `Tenant ${host(tenant)}`, ms: cdp.ms });

  // Any HTTP answer proves the host is reachable from the Function; only a thrown fetch means blocked.
  const reach = await timed(async () => {
    const res = await fetch(`${tenant}/api/v1/ingest/jobs?limit=1`, { headers: { Authorization: `Bearer ${cdp.value!.accessToken}` } });
    return res.status;
  });
  if (reach.value === undefined) {
    checks.push({ id: 'tenant', label: `Reach Data Cloud (${host(tenant)})`, state: 'fail', detail: short(reach.error!), hint: hintFor('network'), ms: reach.ms });
  } else if (reach.value === 401 || reach.value === 403) {
    checks.push({ id: 'tenant', label: `Reach Data Cloud (${host(tenant)})`, state: 'warn', detail: `Reachable, but the Ingestion API answered ${reach.value}.`, hint: hintFor('scope'), ms: reach.ms });
  } else {
    checks.push({ id: 'tenant', label: `Reach Data Cloud (${host(tenant)})`, state: 'pass', detail: 'Reachable from the app Functions.', ms: reach.ms });
  }

  // Configured names: missing ones are warnings, since Provision creates some of them.
  const ingest = await timed(() => findIngestConnection(core.value!, sf.ingestSourceName));
  checks.push(
    ingest.error
      ? { id: 'ingest', label: `Ingestion connector "${sf.ingestSourceName}"`, state: 'warn', detail: short(ingest.error), hint: hintFor(ingest.error), ms: ingest.ms }
      : ingest.value
      ? { id: 'ingest', label: `Ingestion connector "${sf.ingestSourceName}"`, state: 'pass', detail: `Found (${ingest.value.id}).${sf.ingestConnectionId && sf.ingestConnectionId !== ingest.value.id ? ` The configured connection id ${sf.ingestConnectionId} differs.` : ''}`, ms: ingest.ms }
      : { id: 'ingest', label: `Ingestion connector "${sf.ingestSourceName}"`, state: 'warn', detail: 'Not found. Recommendations Provision creates it.', ms: ingest.ms }
  );

  const graph = await timed(() => getDataGraph(core.value!, sf.profileDataGraphName));
  checks.push(
    graph.error
      ? { id: 'graph', label: `Profile Data Graph "${sf.profileDataGraphName}"`, state: 'warn', detail: short(graph.error), hint: hintFor(graph.error), ms: graph.ms }
      : graph.value
      ? { id: 'graph', label: `Profile Data Graph "${sf.profileDataGraphName}"`, state: 'pass', detail: 'Found.', ms: graph.ms }
      : { id: 'graph', label: `Profile Data Graph "${sf.profileDataGraphName}"`, state: 'warn', detail: "Not found. New Points and Recommenders need an existing profile Data Graph; check the API name.", ms: graph.ms }
  );

  if (sf.webConnectorName) {
    const web = await timed(() => findWebConnection(core.value!, sf.webConnectorName));
    checks.push(
      web.error
        ? { id: 'web', label: `Web connector "${sf.webConnectorName}"`, state: 'warn', detail: short(web.error), hint: hintFor(web.error), ms: web.ms }
        : web.value
        ? { id: 'web', label: `Web connector "${sf.webConnectorName}"`, state: 'pass', detail: 'Found. Most engaged ranking reuses it.', ms: web.ms }
        : { id: 'web', label: `Web connector "${sf.webConnectorName}"`, state: 'warn', detail: 'Not found. Most engaged Provision creates a new Web connector with this name.', ms: web.ms }
    );
  } else {
    checks.push({ id: 'web', label: 'Web connector', state: 'skip', detail: 'Not set. Only needed for Most engaged ranking.' });
  }

  return done();
}
