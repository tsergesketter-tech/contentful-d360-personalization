/**
 * Salesforce auth for the Functions. Two tokens:
 *   - core token: OAuth client-credentials against the core org (Connect REST: personalization
 *     schemas/points, ssot data streams/mappings/data graphs)
 *   - CDP token: core token exchanged at /services/a360/token, used against the tenant-specific
 *     endpoint for the Ingestion API (/api/v1/ingest/...)
 *
 * Every outbound host must also be listed in the manifest's allowNetworks.
 */
import type { FunctionEventContext } from '@contentful/node-apps-toolkit';

export const CONNECT_API_VERSION = 'v66.0'; // /personalization/* (v60 404s)
export const SSOT_API_VERSION = 'v68.0'; // /ssot/data-graphs/*/actions/* only exist at v68

export type SfParams = {
  instanceUrl: string;
  clientId: string;
  clientSecret: string;
  ingestSourceName: string;
  ingestConnectionId: string;
  dataSpace: string;
  profileDataGraphName: string;
  // Label of the site's Data Cloud Web connector (one site per connector); created if missing.
  // Only the most-engaged ranking uses it.
  webConnectorName: string;
  // Key into SF_ADDITIONAL_ORGS when the linkage targets an org other than the installation's.
  targetOrg?: string;
};

export function readSfParams(context: FunctionEventContext, targetOrg?: string): SfParams {
  const p = (context.appInstallationParameters ?? {}) as Record<string, string | undefined>;
  const params: SfParams = {
    instanceUrl: (p.SF_INSTANCE_URL ?? '').replace(/\/+$/, ''),
    clientId: p.SF_CLIENT_ID ?? '',
    clientSecret: p.SF_CLIENT_SECRET ?? '',
    ingestSourceName: p.D360_INGEST_SOURCE_NAME || 'Contentful',
    ingestConnectionId: p.D360_INGEST_CONNECTION_ID ?? '',
    dataSpace: p.D360_DATASPACE || 'default',
    profileDataGraphName: p.PROFILE_DATA_GRAPH_NAME || 'Real_Time_Individuals',
    webConnectorName: (p.D360_WEB_CONNECTOR_NAME ?? '').trim(),
  };
  return targetOrg ? additionalOrgParams(p.SF_ADDITIONAL_ORGS, targetOrg, params) : params;
}

type AdditionalOrg = Partial<SfParams>;

/**
 * A linkage can sync to a different org than the installation's (e.g. a site's demo org) by naming
 * a key of the secret SF_ADDITIONAL_ORGS install param, a JSON object of
 * `{ "<key>": { instanceUrl, clientId, clientSecret, dataSpace?, profileDataGraphName?, ... } }`.
 * Unset fields fall back to the defaults, not to the installation's org. An unknown key returns
 * params with no credentials, so `missingSfParams` reports it.
 */
function additionalOrgParams(raw: string | undefined, key: string, installation: SfParams): SfParams {
  let orgs: Record<string, AdditionalOrg> = {};
  try {
    orgs = raw ? JSON.parse(raw) : {};
  } catch {
    // reported below as an unknown org
  }
  const org = orgs[key];
  if (!org) return { ...installation, instanceUrl: '', clientId: '', clientSecret: '', targetOrg: key };
  return {
    instanceUrl: (org.instanceUrl ?? '').replace(/\/+$/, ''),
    clientId: org.clientId ?? '',
    clientSecret: org.clientSecret ?? '',
    ingestSourceName: org.ingestSourceName || 'Contentful',
    ingestConnectionId: org.ingestConnectionId ?? '',
    dataSpace: org.dataSpace || 'default',
    profileDataGraphName: org.profileDataGraphName || 'Real_Time_Individuals',
    webConnectorName: (org.webConnectorName ?? '').trim(),
    targetOrg: key,
  };
}

export function missingSfParams(params: SfParams): string | null {
  const missing = (['instanceUrl', 'clientId', 'clientSecret'] as const).filter((k) => !params[k]);
  if (!missing.length) return null;
  return params.targetOrg
    ? `Salesforce org "${params.targetOrg}" is not configured in SF_ADDITIONAL_ORGS (missing ${missing.join(', ')}).`
    : `Salesforce connection is not configured on this app installation (missing ${missing.join(', ')}).`;
}

export type SfSession = { instanceUrl: string; accessToken: string };
export type CdpSession = { tenantUrl: string; accessToken: string };

async function postForm(url: string, form: Record<string, string>): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Token request to ${new URL(url).host} failed (${res.status}): ${text}`);
  return JSON.parse(text);
}

export async function getCoreSession(params: SfParams): Promise<SfSession> {
  const json = await postForm(`${params.instanceUrl}/services/oauth2/token`, {
    grant_type: 'client_credentials',
    client_id: params.clientId,
    client_secret: params.clientSecret,
  });
  return { instanceUrl: (json.instance_url ?? params.instanceUrl).replace(/\/+$/, ''), accessToken: json.access_token };
}

export async function getCdpSession(core: SfSession): Promise<CdpSession> {
  const json = await postForm(`${core.instanceUrl}/services/a360/token`, {
    grant_type: 'urn:salesforce:grant-type:external:cdp',
    subject_token: core.accessToken,
    subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
  });
  const tenant = String(json.instance_url ?? '');
  return { tenantUrl: (tenant.startsWith('http') ? tenant : `https://${tenant}`).replace(/\/+$/, ''), accessToken: json.access_token };
}

export class SfApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown
  ) {
    super(message);
  }
}

export async function sfFetch(session: { accessToken: string }, url: string, init: { method?: string; body?: unknown } = {}): Promise<any> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${session.accessToken}`,
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // leave as raw text
  }
  if (!res.ok) {
    throw new SfApiError(`${init.method ?? 'GET'} ${new URL(url).pathname} failed (${res.status}): ${text}`, res.status, body);
  }
  return body;
}
