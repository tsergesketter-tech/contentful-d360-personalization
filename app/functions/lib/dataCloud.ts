/**
 * Data Cloud calls for the Recommendations path.
 *
 * Ingestion API (tenant endpoint, CDP token) — proven live:
 *   POST   /api/v1/ingest/sources/{connectionLabel}/{schemaName}   {"data":[...rows]}  -> 202
 *   DELETE /api/v1/ingest/sources/{connectionLabel}/{schemaName}?ids=a,b               (max 200)
 * {connectionLabel} is the connection's LABEL (e.g. PaloniaIngestAPI), not its devName or id.
 * Rows take ~2-4 min to land in the DLO; the mapped DMO is a live view over it.
 *
 * The app never refreshes the item Data Graph: Provision creates it as a streaming graph, and
 * the Recommender's index picks changes up ~15 min after the graph does.
 *
 * Provisioning (core org, /ssot, all proven live 2026-10-04):
 *   connection schema  PUT the FULL schema set (POST is 405); unchanged entries must drop
 *                      availabilityStatus. A schema flips to "In Use" once a stream exists, and
 *                      stays unusable if that stream is deleted, so never delete+recreate streams.
 *   DLO                create first (X_c -> column X_c__c); the stream's auto-create-DLO path
 *                      always 400s "Illegal argument for data stream creation".
 *   data stream        existingDataLakeObjectInfo + explicit `mappings`; without mappings it ends
 *                      CREATE_FAILED. ACTIVE in <40s; name gets an auto suffix.
 *   DMO                fields X -> X__c, key qualifier KQ_<pk>__c added by the platform.
 *   Calculated Insight ACTIVE <1 min, results ~10 min after a run.
 *   Data Graph         "ready" in <40s, first run 6+ min. A CI related object needs
 *                      type "Calculated" and ciFieldType on every field.
 * Not-found shapes differ: DLO -> 400 INVALID_INPUT, Data Graph -> 400 INTERNAL_ERROR
 * "Data Graph not found", DMO / CI -> 404.
 */
import type { DcDataType } from './fieldMapping';
import { CONNECT_API_VERSION, SSOT_API_VERSION, SfApiError, sfFetch, type CdpSession, type SfSession } from './sfAuth';

const PUSH_BATCH = 100; // keeps each streaming request well under the payload size limit
const DELETE_BATCH = 200;

function ingestUrl(cdp: CdpSession, sourceName: string, objectName: string) {
  return `${cdp.tenantUrl}/api/v1/ingest/sources/${encodeURIComponent(sourceName)}/${encodeURIComponent(objectName)}`;
}

// The Ingestion API 404s on a schema object with no data stream on it (status "Available", not
// "In Use"): Provision stopped before creating that stream.
async function ingestFetch(cdp: CdpSession, url: string, init: Parameters<typeof sfFetch>[2], objectName: string) {
  try {
    return await sfFetch(cdp, url, init);
  } catch (e) {
    if (e instanceof SfApiError && e.status === 404)
      throw new Error(`${e.message} — "${objectName}" has no data stream yet; run Provision on the Page again to finish the pipeline.`);
    throw e;
  }
}

export async function pushRows(cdp: CdpSession, sourceName: string, objectName: string, rows: Record<string, unknown>[]): Promise<number> {
  for (let i = 0; i < rows.length; i += PUSH_BATCH) {
    await ingestFetch(cdp, ingestUrl(cdp, sourceName, objectName), { method: 'POST', body: { data: rows.slice(i, i + PUSH_BATCH) } }, objectName);
  }
  return rows.length;
}

export async function deleteRows(cdp: CdpSession, sourceName: string, objectName: string, ids: string[]): Promise<number> {
  for (let i = 0; i < ids.length; i += DELETE_BATCH) {
    const chunk = ids
      .slice(i, i + DELETE_BATCH)
      .map(encodeURIComponent)
      .join(',');
    await ingestFetch(cdp, `${ingestUrl(cdp, sourceName, objectName)}?ids=${chunk}`, { method: 'DELETE' }, objectName);
  }
  return ids.length;
}

const ssot = (s: SfSession) => `${s.instanceUrl}/services/data/${SSOT_API_VERSION}/ssot`;

// GET that maps the endpoint's not-found shape (404, or 400 with "not found"/INVALID_INPUT) to null.
async function getOrNull(session: SfSession, url: string): Promise<any | null> {
  try {
    return await sfFetch(session, url);
  } catch (e: any) {
    if (e?.status === 404) return null;
    if (e?.status === 400 && /not found|INVALID_INPUT|does not exist/i.test(e?.message ?? '')) return null;
    throw e;
  }
}

export async function getDataGraph(session: SfSession, dataGraphName: string): Promise<any | null> {
  return getOrNull(session, `${ssot(session)}/data-graphs/${encodeURIComponent(dataGraphName)}`);
}

export async function getConnectionSchemas(session: SfSession, connectionId: string): Promise<any> {
  return sfFetch(session, `${ssot(session)}/connections/${encodeURIComponent(connectionId)}/schema`);
}

export type IngestField = { name: string; label: string; dataType: DcDataType };

// The connection's developer name (data streams reference it, not the id or the label).
export async function getConnectionDevName(session: SfSession, connectionId: string): Promise<string> {
  const res = await sfFetch(session, `${ssot(session)}/connections/${encodeURIComponent(connectionId)}`);
  return res?.name;
}

// The shared Ingestion API connection by label (the name the ingest URL uses), so only the label
// needs configuring. Returns { id, name (devName), label } or null.
export type IngestConnection = { id: string; name: string; label: string };

export async function findIngestConnection(session: SfSession, label: string): Promise<IngestConnection | null> {
  const res = await sfFetch(session, `${ssot(session)}/connections?connectorType=IngestApi&limit=200`);
  const list: any[] = res?.connections ?? [];
  const hit = list.find((c) => c?.label === label);
  return hit ? { id: hit.id, name: hit.name, label: hit.label } : null;
}

// Same shape as the web connector create; the devName gets a suffix from the platform.
export async function createIngestConnection(session: SfSession, label: string): Promise<IngestConnection> {
  const res = await sfFetch(session, `${ssot(session)}/connections?connectorType=IngestApi`, {
    method: 'POST',
    body: { connectorType: 'IngestApi', label, name: label.replace(/[^A-Za-z0-9_]+/g, '_') },
  });
  return { id: res.id, name: res.name, label: res.label };
}

export function findIngestSchema(schemas: any, objectName: string): any | null {
  return (schemas?.schemas ?? []).find((s: any) => s?.name === objectName) ?? null;
}

/**
 * Register `objectName` on the shared connection, or append missing fields to it. Fields can't be
 * removed. Returns which fields were added (empty when nothing changed).
 * TODO(verify): appending to an "In Use" schema is unproven (only proven on an unused one).
 */
export async function upsertIngestSchema(
  session: SfSession,
  connectionId: string,
  objectName: string,
  fields: IngestField[]
): Promise<{ created: boolean; added: string[] }> {
  const current = await getConnectionSchemas(session, connectionId);
  const schemas: any[] = current?.schemas ?? [];
  const existing = schemas.find((s) => s?.name === objectName);
  const have = new Set((existing?.fields ?? []).map((f: any) => f.name));
  const added = fields.filter((f) => !have.has(f.name));
  if (existing && !added.length) return { created: false, added: [] };

  const strip = (s: any) => ({
    name: s.name,
    label: s.label,
    schemaType: s.schemaType ?? 'IngestApi',
    fields: (s.fields ?? []).map((f: any) => ({ name: f.name, label: f.label, dataType: f.dataType })),
  });
  const next = schemas.filter((s) => s?.name !== objectName).map(strip);
  next.push({
    name: objectName,
    label: existing?.label ?? objectName,
    schemaType: 'IngestApi',
    fields: [...(existing?.fields ?? []).map((f: any) => ({ name: f.name, label: f.label, dataType: f.dataType })), ...added],
  });
  await sfFetch(session, `${ssot(session)}/connections/${encodeURIComponent(connectionId)}/schema`, {
    method: 'PUT',
    body: { schemas: next },
  });
  return { created: !existing, added: added.map((f) => f.name) };
}

export async function getDlo(session: SfSession, dloName: string): Promise<any | null> {
  return getOrNull(session, `${ssot(session)}/data-lake-objects/${encodeURIComponent(dloName)}`);
}

// `primaryKey` is an ingest field name (EntryId_c / LocalizationId_c); PublishedAt_c drives
// last-modified upsert ordering.
export async function createDlo(
  session: SfSession,
  dataSpace: string,
  input: { name: string; label: string; fields: IngestField[]; primaryKey: string }
): Promise<any> {
  return sfFetch(session, `${ssot(session)}/data-lake-objects`, {
    method: 'POST',
    body: {
      name: input.name,
      label: input.label,
      category: 'Other',
      dataspaceInfo: [{ name: dataSpace }],
      dataLakeFieldInputRepresentations: input.fields.map((f) => ({ ...f, isPrimaryKey: f.name === input.primaryKey })),
      recordModifiedFieldName: 'PublishedAt_c',
    },
  });
}

export async function createIngestDataStream(
  session: SfSession,
  input: { label: string; connectionDevName: string; objectName: string; dloName: string; fields: IngestField[] }
): Promise<any> {
  return sfFetch(session, `${ssot(session)}/data-streams`, {
    method: 'POST',
    body: {
      name: input.label,
      label: input.label,
      connectorInfo: {
        connectorType: 'IngestApi',
        connectorDetails: { name: input.connectionDevName, events: [input.objectName] },
      },
      datastreamType: 'INGESTAPI',
      dataAccessMode: 'INGEST',
      refreshConfig: { refreshMode: 'UPSERT' },
      existingDataLakeObjectInfo: { name: input.dloName },
      sourceFields: input.fields.map((f) => ({ name: f.name, dataType: f.dataType })),
      // The DLO's field *names* (no __c) — the column itself is X_c__c.
      mappings: input.fields.map((f) => ({ sourceFieldLabel: f.name, targetFieldName: f.name, targetFieldReturntype: f.dataType })),
    },
  });
}

export async function getDmo(session: SfSession, dmoName: string): Promise<any | null> {
  return getOrNull(session, `${ssot(session)}/data-model-objects/${encodeURIComponent(dmoName)}`);
}

// dmoName is "<Name>__dlm"; ingest field X_c becomes DMO field X__c.
export async function createDmo(
  session: SfSession,
  dataSpace: string,
  input: { dmoName: string; label: string; fields: IngestField[]; primaryKey: string }
): Promise<any> {
  return sfFetch(session, `${ssot(session)}/data-model-objects`, {
    method: 'POST',
    body: {
      name: input.dmoName.replace(/__dlm$/, ''),
      label: input.label,
      category: 'Other',
      dataSpaceName: dataSpace,
      fields: input.fields.map((f) => ({
        name: f.name.replace(/_c$/, ''),
        label: f.label,
        dataType: f.dataType,
        isPrimaryKey: f.name === input.primaryKey,
      })),
    },
  });
}

// "Newest" signal: one row per root item with its CreatedAt as a DateTime measure. The dimension
// is the item key (EntryId) so a V2 engagement CI can join on the same key.
export const NEWEST_CI_DIMENSION = 'item_id__c';
export const NEWEST_CI_MEASURE = 'newest_created_at__c';

export async function getCalculatedInsight(session: SfSession, ciName: string): Promise<any | null> {
  return getOrNull(session, `${ssot(session)}/calculated-insights/${encodeURIComponent(ciName)}`);
}

export async function createNewestCalculatedInsight(
  session: SfSession,
  dataSpace: string,
  input: { ciName: string; label: string; dmoName: string }
): Promise<any> {
  const d = input.dmoName;
  const start = new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 13) + ':00';
  return sfFetch(session, `${ssot(session)}/calculated-insights`, {
    method: 'POST',
    body: {
      apiName: input.ciName.replace(/__cio$/, ''),
      displayName: input.label,
      definitionType: 'CALCULATED_METRIC',
      dataSpaceName: dataSpace,
      description: `Newest-first ranking signal for ${d}: latest CreatedAt per item.`,
      expression: `SELECT ${d}.EntryId__c AS ${NEWEST_CI_DIMENSION}, MAX(${d}.CreatedAt__c) AS ${NEWEST_CI_MEASURE} FROM ${d} GROUP BY ${NEWEST_CI_DIMENSION}`,
      // Hourly is the shortest batch schedule; a new item ranks once the next run includes it.
      publishScheduleInterval: 'One',
      publishScheduleStartDateTime: start,
    },
  });
}

export async function runCalculatedInsight(session: SfSession, ciName: string): Promise<any> {
  return sfFetch(session, `${ssot(session)}/calculated-insights/${encodeURIComponent(ciName)}/actions/run`, { method: 'POST', body: {} });
}

// Data Graph field list for one DMO: every ingest field projected, plus the platform-added key
// qualifier KQ_<pk>__c.
function graphFields(fields: IngestField[], primaryKey: string, prefix: string) {
  const out: any[] = fields.map((f) => {
    const base = f.name.replace(/_c$/, '');
    return {
      devName: `${prefix}_${base}`,
      sourceFieldName: `${base}__c`,
      isKeyColumn: f.name === primaryKey,
      isProjected: true,
      dataType: f.dataType,
      usageTag: 'NONE',
    };
  });
  const pk = primaryKey.replace(/_c$/, '');
  out.splice(1, 0, {
    devName: `${prefix}_KQ_${pk}`,
    sourceFieldName: `KQ_${pk}__c`,
    isKeyColumn: false,
    isProjected: true,
    dataType: 'Text',
    usageTag: 'KEY_QUALIFIER',
  });
  return out;
}

type GraphTable = { dmoName: string; label: string; fields: IngestField[]; primaryKey: string };
// The ranking CI, keyed on the item id; `prefix` names its graph fields.
export type GraphCi = { name: string; label: string; dimension: string; measure: string; measureDataType: DcDataType; prefix: string };

// Item Data Graph: the root DMO, with its localizations (1:N on EntryId) and the ranking CI
// (on the item key) as related objects. Localization is configured in Setup against the
// localization DMO's `locale` field. Created as a streaming graph (GA in 262; uses Streaming Data
// Pipeline credits), so new DMO rows flow through without the app ever refreshing it.
export async function createItemDataGraph(
  session: SfSession,
  dataSpace: string,
  input: { name: string; label: string; root: GraphTable; localization: GraphTable; ci: GraphCi }
): Promise<any> {
  const ci = input.ci;
  const ciDev = ci.name.replace(/__cio$/, '');
  const loc = input.localization;
  return sfFetch(session, `${ssot(session)}/data-graphs`, {
    method: 'POST',
    body: {
      name: input.name,
      label: input.label,
      creationMode: 'live',
      type: 'NONE',
      dataspaceName: dataSpace,
      // `frequency` is ignored for Streaming but the schedule still requires it.
      fullRefreshConfig: { schedule: { timeGranularity: 'Streaming', frequency: 1 } },
      primaryObjectName: input.root.dmoName,
      sourceObject: {
        devName: input.root.dmoName.replace(/__dlm$/, ''),
        name: input.root.dmoName,
        label: input.root.label,
        jsonPath: '$',
        type: 'standard',
        fields: graphFields(input.root.fields, input.root.primaryKey, 'Item'),
        relatedObjects: [
          {
            devName: loc.dmoName.replace(/__dlm$/, ''),
            name: loc.dmoName,
            label: loc.label,
            jsonPath: `$.${loc.dmoName}`,
            type: 'standard',
            path: [{ fieldName: 'EntryId__c', parentFieldName: 'EntryId__c' }],
            fields: graphFields(loc.fields, loc.primaryKey, 'Loc'),
            relatedObjects: [],
          },
          {
            devName: ciDev,
            name: ci.name,
            label: ci.label,
            jsonPath: `$.${ci.name}`,
            type: 'Calculated',
            path: [{ fieldName: ci.dimension, parentFieldName: 'EntryId__c' }],
            fields: [
              {
                devName: `${ci.prefix}_item_id`,
                sourceFieldName: ci.dimension,
                isKeyColumn: false,
                isProjected: true,
                dataType: 'Text',
                usageTag: 'NONE',
                ciFieldType: 'DIMENSION',
              },
              {
                devName: `${ci.prefix}_measure`,
                sourceFieldName: ci.measure,
                isKeyColumn: false,
                isProjected: true,
                dataType: ci.measureDataType,
                usageTag: 'NONE',
                ciFieldType: 'MEASURE',
              },
            ],
            relatedObjects: [],
          },
        ],
      },
    },
  });
}

// DMO relationships live under the source (many) side: GET/POST
// /ssot/data-model-objects/{dmo}/relationships.
export async function hasDmoRelationship(session: SfSession, fromDmo: string, toDmo: string): Promise<boolean> {
  const res = await getOrNull(session, `${ssot(session)}/data-model-objects/${encodeURIComponent(fromDmo)}/relationships?limit=200`);
  const list: any[] = (res && (Object.values(res).find(Array.isArray) as any[])) ?? [];
  return list.some((r) => r?.sourceObject?.name === fromDmo && r?.targetObject?.name === toDmo);
}

// Localization rows N:1 their root item on EntryId__c. The input shape differs from the GET one
// (flat *Name fields, wrapped in `relationships`); without relationshipOwner the server 500s.
// The relationship comes back CREATING and activates asynchronously.
export async function createDmoRelationship(
  session: SfSession,
  input: { fromDmo: string; fromField: string; toDmo: string; toField: string }
): Promise<any> {
  return sfFetch(session, `${ssot(session)}/data-model-objects/${encodeURIComponent(input.fromDmo)}/relationships`, {
    method: 'POST',
    body: {
      relationships: [
        {
          cardinality: 'ManyToOne',
          sourceObjectName: input.fromDmo,
          sourceFieldName: input.fromField,
          targetObjectName: input.toDmo,
          targetFieldName: input.toField,
          relationshipOwner: 'DataCloud',
        },
      ],
    },
  });
}

export async function getDmoMappings(session: SfSession, dataSpace: string, dmoName: string): Promise<any> {
  return sfFetch(
    session,
    `${ssot(session)}/data-model-object-mappings?dataspace=${encodeURIComponent(dataSpace)}&dmoDeveloperName=${encodeURIComponent(dmoName)}`
  );
}

// DLO column X_c__c -> DMO field X__c; system fields map 1:1; cdp_sys_SourceVersion__c has no target.
export async function createDmoMapping(
  session: SfSession,
  dataSpace: string,
  input: { dloName: string; dmoName: string; ingestFieldNames: string[] }
): Promise<any> {
  return createFieldMapping(session, dataSpace, {
    dloName: input.dloName,
    dmoName: input.dmoName,
    pairs: input.ingestFieldNames.map((f) => [`${f}__c`, `${f.replace(/_c$/, '')}__c`]),
  });
}

// pairs = [DLO column, DMO field], both with __c; DataSource / DataSourceObject are added.
export async function createFieldMapping(
  session: SfSession,
  dataSpace: string,
  input: { dloName: string; dmoName: string; pairs: [string, string][] }
): Promise<any> {
  const fieldMapping = [
    ...input.pairs.map(([source, target]) => ({ sourceFieldDeveloperName: source, targetFieldDeveloperName: target })),
    { sourceFieldDeveloperName: 'DataSource__c', targetFieldDeveloperName: 'DataSource__c' },
    { sourceFieldDeveloperName: 'DataSourceObject__c', targetFieldDeveloperName: 'DataSourceObject__c' },
  ];
  return sfFetch(session, `${ssot(session)}/data-model-object-mappings?dataspace=${encodeURIComponent(dataSpace)}`, {
    method: 'POST',
    body: { sourceEntityDeveloperName: input.dloName, targetEntityDeveloperName: input.dmoName, fieldMapping },
  });
}

/*
 * Web engagement (most-engaged ranking), all proven live 2026-10-09:
 *   web connector   POST /connections?connectorType=StreamingApp with connectorType in the body too
 *                   (else 500 "getStreamingAppType() is null").
 *   event schema    PUT /connections/{id}/schema with the FULL set; every object must say
 *                   availabilityStatus 'Available' (even In Use ones) else a bare 500; the SDK's base
 *                   fields must be isDataRequired. Appending fields to an In Use object works.
 *   data stream     one per connector; `events` = schema developerNames (GET returns labels). The DLO
 *                   is auto-created, columns <event>_<field>__c except the base fields. New events:
 *                   PATCH addEvents; new fields on a streamed event: PATCH syncSchema, which adds
 *                   them as UNPREFIXED columns <field>__c (<20s) — see webDloColumn.
 *   events          land in the DLO ~5 min after the SDK posts them.
 */
export type WebConnection = { id: string; name: string; label: string; sourceId: string; tenantSpecificEndpoint?: string };

const toWebConnection = (c: any): WebConnection => ({
  id: c.id,
  name: c.name,
  label: c.label,
  sourceId: c.sourceId,
  tenantSpecificEndpoint: c.tenantSpecificEndpoint,
});

// The site's Web (not Mobile) connector by label.
export async function findWebConnection(session: SfSession, label: string): Promise<WebConnection | null> {
  const res = await sfFetch(session, `${ssot(session)}/connections?connectorType=StreamingApp`);
  const hit = (res?.connections ?? []).find((c: any) => c?.label === label && c?.streamingAppType === 'WEBAPP');
  return hit ? toWebConnection(hit) : null;
}

// The devName gets a source-id suffix from the platform.
export async function createWebConnection(session: SfSession, label: string): Promise<WebConnection> {
  const res = await sfFetch(session, `${ssot(session)}/connections?connectorType=StreamingApp`, {
    method: 'POST',
    body: { connectorType: 'StreamingApp', label, name: label.replace(/[^A-Za-z0-9_]+/g, '_'), streamingAppType: 'WEBAPP' },
  });
  return toWebConnection(res);
}

// The connector's SDK beacon (the site's <script src>); it carries the connector's endpoint + id.
export async function getWebBeaconUrl(session: SfSession, connectionId: string): Promise<string | null> {
  const res = await getOrNull(session, `${ssot(session)}/connections/${encodeURIComponent(connectionId)}/sitemap`);
  return res?.sitemapPath ?? null;
}

export type WebEventSpec = {
  name: string;
  label: string;
  fields: { name: string; dataType: string; required?: boolean; primaryKey?: boolean }[];
};

/**
 * Make the connector's `spec.name` event definition carry every spec field (additive only; fields
 * can't be removed or retyped). Throws if the existing definition requires fields the spec doesn't
 * send, since Data Cloud would reject those events.
 */
export async function upsertWebEventSchema(
  session: SfSession,
  connectionId: string,
  spec: WebEventSpec
): Promise<{ created: boolean; added: string[] }> {
  const current = await getConnectionSchemas(session, connectionId);
  const schemas: any[] = current?.schemas ?? [];
  const existing = schemas.find((s) => s?.name === spec.name);
  const unsent = webEventUnsentRequired(existing, spec);
  if (unsent.length) {
    throw new Error(`The connector's ${spec.name} event requires ${unsent.join(', ')}, which the tracking script doesn't send.`);
  }
  const have = new Set((existing?.fields ?? []).map((f: any) => f.name));
  const added = spec.fields.filter((f) => !have.has(f.name));
  if (existing && !added.length) return { created: false, added: [] };

  const field = (f: any) => ({
    name: f.name,
    label: f.label ?? f.name,
    dataType: f.dataType,
    isDataRequired: !!(f.isDataRequired ?? f.required),
    primaryIndexOrder: f.primaryIndexOrder ?? (f.primaryKey ? 1 : 0),
  });
  const object = (s: any, fields: any[]) => ({
    name: s.name,
    label: s.label,
    category: s.category ?? 'Engagement',
    schemaType: 'StreamingApp',
    availabilityStatus: 'Available',
    fields: fields.map(field),
  });
  const next = schemas.filter((s) => s?.name !== spec.name).map((s) => object(s, s.fields ?? []));
  next.push(object(existing ?? spec, [...(existing?.fields ?? []), ...added]));
  await sfFetch(session, `${ssot(session)}/connections/${encodeURIComponent(connectionId)}/schema`, {
    method: 'PUT',
    body: { schemas: next },
  });
  return { created: !existing, added: added.map((f) => f.name) };
}

export function webEventUnsentRequired(existing: any, spec: WebEventSpec): string[] {
  const sent = new Set(spec.fields.map((f) => f.name));
  return (existing?.fields ?? []).filter((f: any) => f.isDataRequired && !sent.has(f.name)).map((f: any) => f.name);
}

export type WebDataStream = { name: string; events: string[]; dloName: string; dloFields: string[] };

const isConnectorStream = (d: any, connectionDevName: string) =>
  d?.connectorInfo?.connectorType === 'StreamingApp' && d?.connectorInfo?.connectorDetails?.name === connectionDevName;

// The connector's data stream (one per connector), with its events (labels) and DLO columns
// (names without __c). Listing /data-streams costs ~0.3–0.6s per stream (240 streams took 77s,
// american.demo 2026-11-17), so candidates come from SOQL only: a connector's streams are named
// "{connector label}-…" and the DataStream sObject has no connector reference. A stream renamed
// away from that isn't found; creating a second one then fails with Salesforce's error.
export async function findWebDataStream(
  session: SfSession,
  connection: { name: string; label: string }
): Promise<WebDataStream | null> {
  const like = connection.label.replace(/['\\%_]/g, (c) => `\\${c}`);
  const q = `SELECT Id FROM DataStream WHERE Name LIKE '${like}%' LIMIT 10`;
  const ids = await sfFetch(session, `${session.instanceUrl}/services/data/${CONNECT_API_VERSION}/query?q=${encodeURIComponent(q)}`)
    .then((r) => (r?.records ?? []).map((x: any) => x.Id as string))
    .catch(() => [] as string[]);
  let hit: any = null;
  for (const id of ids) {
    const d = await sfFetch(session, `${ssot(session)}/data-streams/${id}`).catch(() => null);
    if (isConnectorStream(d, connection.name)) {
      hit = d;
      break;
    }
  }
  if (!hit) return null;
  return {
    name: hit.name,
    events: hit.connectorInfo.connectorDetails.events ?? [],
    dloName: hit.dataLakeObjectInfo?.name,
    dloFields: (hit.dataLakeObjectInfo?.dataLakeFieldInfoRepresentation ?? []).map((f: any) => f.name),
  };
}

// The DLO (auto-created) is named <name>_<hash>__dll.
export async function createWebDataStream(
  session: SfSession,
  dataSpace: string,
  input: { name: string; connectionDevName: string; events: string[] }
): Promise<any> {
  return sfFetch(session, `${ssot(session)}/data-streams`, {
    method: 'POST',
    body: {
      name: input.name,
      label: input.name.replace(/_/g, ' '),
      connectorInfo: { connectorType: 'StreamingApp', connectorDetails: { name: input.connectionDevName, events: input.events } },
      dataLakeObjectInfo: { dataspaceInfo: [{ name: dataSpace }] },
      refreshConfig: { refreshMode: 'INCREMENTAL' },
    },
  });
}

export async function patchWebDataStream(
  session: SfSession,
  streamName: string,
  patch: { addEvents?: string[]; syncSchema?: boolean }
): Promise<any> {
  return sfFetch(session, `${ssot(session)}/data-streams/${encodeURIComponent(streamName)}`, {
    method: 'PATCH',
    body: { connectorPatchInfo: { connectorType: 'StreamingApp', connectorPatchDetailsConfig: patch } },
  });
}

// DLO column (no __c) for an event field, or null if the DLO doesn't have it. Fields that came in
// with the event (stream create / addEvents) are <event>_<field>; the SDK base fields, and fields
// added to a streamed event later via syncSchema, are unprefixed <field>.
const WEB_BASE_FIELDS = new Set(['eventId', 'dateTime', 'deviceId', 'eventType', 'category', 'sessionId']);
export function webDloColumn(dloFields: string[], eventName: string, field: string): string | null {
  const have = new Set(dloFields.map((f) => f.replace(/__c$/, '')));
  const candidates = WEB_BASE_FIELDS.has(field) ? [field] : [`${eventName}_${field}`, field];
  return candidates.find((c) => have.has(c)) ?? null;
}

export type EngagementField = { name: string; label: string; dataType: DcDataType; source: string; primaryKey?: boolean };

export async function createEngagementDmo(
  session: SfSession,
  dataSpace: string,
  input: { dmoName: string; label: string; fields: EngagementField[] }
): Promise<any> {
  return sfFetch(session, `${ssot(session)}/data-model-objects`, {
    method: 'POST',
    body: {
      name: input.dmoName.replace(/__dlm$/, ''),
      label: input.label,
      category: 'Engagement',
      dataSpaceName: dataSpace,
      fields: input.fields.map((f) => ({ name: f.name, label: f.label, dataType: f.dataType, isPrimaryKey: !!f.primaryKey })),
    },
  });
}

// "Most engaged" signal: catalog events per root item. Sourced FROM the root DMO (a CI relates to
// the DMO its dimension comes from, and the Data Graph needs it related to the root), LEFT JOIN so
// unengaged items count 0. Only catalog events carry CatalogObjectId, and entry ids are unique in
// a space, so no event-type / catalog-type filter is needed.
export const ENGAGED_CI_DIMENSION = 'item_id__c';
export const ENGAGED_CI_MEASURE = 'engagement_count__c';

export async function createEngagedCalculatedInsight(
  session: SfSession,
  dataSpace: string,
  input: { ciName: string; label: string; rootDmoName: string; engagementDmoName: string }
): Promise<any> {
  const r = input.rootDmoName;
  const e = input.engagementDmoName;
  const start = new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 13) + ':00';
  return sfFetch(session, `${ssot(session)}/calculated-insights`, {
    method: 'POST',
    body: {
      apiName: input.ciName.replace(/__cio$/, ''),
      displayName: input.label,
      definitionType: 'CALCULATED_METRIC',
      dataSpaceName: dataSpace,
      description: `Most-engaged ranking signal for ${r}: website catalog events per item (0 when none).`,
      expression: `SELECT ${r}.EntryId__c AS ${ENGAGED_CI_DIMENSION}, COUNT(${e}.EventId__c) AS ${ENGAGED_CI_MEASURE} FROM ${r} LEFT JOIN ${e} ON ${e}.CatalogObjectId__c = ${r}.EntryId__c GROUP BY ${ENGAGED_CI_DIMENSION}`,
      publishScheduleInterval: 'One',
      publishScheduleStartDateTime: start,
    },
  });
}
