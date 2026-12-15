/**
 * App Action (Custom): the Recommendations pipeline for a linked content type.
 *
 *   operation=status     read-only checklist of each pipeline step
 *   operation=provision  create every missing step, in order (idempotent; re-run to resume)
 *
 * Pipeline (see lib/dataCloud.ts for the quirks). Two tables per content type, each:
 *   ingest schema object on the shared connection -> DLO -> data stream onto that DLO -> DMO ->
 *   DLO->DMO mapping
 * for the root item (one row per entry, keyed EntryId) and its localizations (one row per entry +
 * locale, keyed LocalizationId, `locale` = en_US). Then:
 *   localization -> root DMO relationship (N:1 on EntryId) -> ranking Calculated Insight over the
 *   root -> item Data Graph (root + localizations + CI) -> one rules-based Recommender (sorted by
 *   the CI) -> Recommendations content schema -> one Point.
 * rankingStrategy=mostEngaged adds, before the CI, the site's engagement path (shared by every
 * content type on that web connector): web connector -> its `catalog` event schema (the fields
 * lib/tracking.ts sends) -> the connector's data stream (auto DLO) -> engagement DMO + mapping ->
 * engagement -> root relationship (CatalogObjectId = EntryId). The CI then counts catalog events
 * per item. Switching strategy repoints the Point's decision at the other Recommender.
 * Locale is resolved by Salesforce Personalization's localization setup (a one-time Setup step
 * pointing at the localization DMO's `locale` field) from the request's context.locale.
 *
 * Steps that depend on data that isn't there yet (the Data Graph needs the relationship and the CI
 * to be ACTIVE; the Point needs an ACTIVE Recommender) are reported as `pending` instead of
 * failing; Provision again.
 */
import type { AppActionRequest, FunctionEventContext, FunctionEventHandler, FunctionTypeEnum } from '@contentful/node-apps-toolkit';
import {
  deriveSyncFields,
  dmoFieldName,
  ingestFieldSpecs,
  primaryKeyField,
  type ContentTypeLike,
  type IngestTable,
} from './lib/fieldMapping';
import {
  createDlo,
  createDmo,
  createDmoMapping,
  createDmoRelationship,
  createEngagedCalculatedInsight,
  createEngagementDmo,
  createFieldMapping,
  createIngestConnection,
  createIngestDataStream,
  createItemDataGraph,
  createNewestCalculatedInsight,
  createWebConnection,
  createWebDataStream,
  ENGAGED_CI_DIMENSION,
  ENGAGED_CI_MEASURE,
  findIngestConnection,
  findWebConnection,
  findWebDataStream,
  getWebBeaconUrl,
  findIngestSchema,
  getCalculatedInsight,
  getConnectionSchemas,
  getDataGraph,
  getDlo,
  getDmo,
  getDmoMappings,
  hasDmoRelationship,
  NEWEST_CI_DIMENSION,
  NEWEST_CI_MEASURE,
  patchWebDataStream,
  upsertIngestSchema,
  upsertWebEventSchema,
  webDloColumn,
  webEventUnsentRequired,
  type EngagementField,
  type GraphCi,
  type IngestConnection,
  type IngestField,
  type WebConnection,
  type WebDataStream,
  type WebEventSpec,
} from './lib/dataCloud';
import {
  createRecommender,
  ensureRecommendationsPoint,
  ensureRecommendationsSchema,
  findPointId,
  findRecommenderId,
  findSchemaId,
  getPoint,
} from './lib/personalization';
import { getCoreSession, missingSfParams, readSfParams, type SfParams, type SfSession } from './lib/sfAuth';
import { envOf, loadContentType, loadLinkage, updateLinkageFields } from './lib/sync';
import { engagementNames, recommendationNames, type Linkage } from './lib/linkage';
import { testDecisions, type TestPoint } from './lib/testDecision';
import { attributeField, CATALOG_ATTRIBUTES, CATALOG_EVENT, CATALOG_EVENT_FIELDS, CATALOG_EVENT_LABEL } from './lib/tracking';

type StepState = 'done' | 'missing' | 'created' | 'pending' | 'error';
export type Step = { id: string; label: string; state: StepState; detail?: string };

export type PipelineResult = {
  ready: boolean;
  // Stopped at the time or request budget with steps left; call again with `resumeFrom`.
  more: boolean;
  // First step this round didn't reach; pass it back so the next round skips the steps before it.
  resumeFrom?: string;
  steps: Step[];
  names: ReturnType<typeof recommendationNames>;
  // mostEngaged: the site's web connector, once found or created. `catalogSchemaReady` = its
  // catalog event carries every field the tracking script sends (gates publishing the config).
  web?: { connectorLabel: string; beaconUrl: string | null; catalogSchemaReady: boolean };
};

const CATALOG_SPEC: WebEventSpec = { name: CATALOG_EVENT, label: CATALOG_EVENT_LABEL, fields: CATALOG_EVENT_FIELDS };

// Engagement DMO fields and the catalog-event field each is mapped from.
const ENGAGEMENT_FIELDS: EngagementField[] = [
  { name: 'EventId', label: 'Event Id', dataType: 'Text', source: 'eventId', primaryKey: true },
  { name: 'EngagementDateTime', label: 'Engagement Date Time', dataType: 'DateTime', source: 'dateTime' },
  { name: 'DeviceId', label: 'Device Id', dataType: 'Text', source: 'deviceId' },
  { name: 'SessionId', label: 'Session Id', dataType: 'Text', source: 'sessionId' },
  { name: 'EventType', label: 'Event Type', dataType: 'Text', source: 'eventType' },
  { name: 'InteractionName', label: 'Interaction Name', dataType: 'Text', source: 'interactionName' },
  { name: 'CatalogObjectId', label: 'Catalog Object Id', dataType: 'Text', source: 'id' },
  { name: 'CatalogObjectType', label: 'Catalog Object Type', dataType: 'Text', source: 'type' },
  { name: 'SourceUrl', label: 'Source Url', dataType: 'Text', source: 'sourceUrl' },
  { name: 'SourceLocale', label: 'Source Locale', dataType: 'Text', source: 'sourceLocale' },
  ...CATALOG_ATTRIBUTES.map((a) => ({
    name: `Content${a.charAt(0).toUpperCase()}${a.slice(1)}`,
    label: `Content ${a.charAt(0).toUpperCase()}${a.slice(1)}`,
    dataType: 'Text' as const,
    source: attributeField(a),
  })),
];

// A DMO can't be related until its just-created mapping is ACTIVE.
async function relate(core: SfSession, input: Parameters<typeof createDmoRelationship>[1]) {
  try {
    await createDmoRelationship(core, input);
  } catch (e) {
    if (/No ObjectSourceTargetMap is ACTIVE/i.test((e as Error).message)) {
      throw new Error(`PENDING: waiting for the ${input.fromDmo} mapping to become active. Provision again in a minute.`);
    }
    throw e;
  }
}

const isCatalog = (events: string[]) => events.some((e) => e.toLowerCase() === CATALOG_EVENT);
const lackingColumns = (stream: WebDataStream) =>
  CATALOG_EVENT_FIELDS.map((f) => f.name).filter((f) => !webDloColumn(stream.dloFields, CATALOG_EVENT, f));

const TABLES: IngestTable[] = ['root', 'localization'];
const TABLE_LABEL: Record<IngestTable, string> = { root: '', localization: ' Localization' };

/**
 * Walk the pipeline in order; with `create`, build each missing step. Stops at the first error
 * (later steps depend on earlier ones) and marks the rest `missing`.
 */
export async function runPipeline(
  core: SfSession,
  sf: SfParams,
  linkage: Linkage,
  contentType: ContentTypeLike,
  create: boolean,
  // Epoch ms after which no new create starts; the caller runs Provision again for the rest.
  deadline?: number,
  // A step id from the previous round's `resumeFrom`: every step before it is reported done
  // without being checked again (their checks are what used up that round's budget).
  resumeFrom?: string
): Promise<PipelineResult> {
  const names = recommendationNames(linkage.contentTypeId, linkage);
  const syncFields = deriveSyncFields(contentType, linkage.fieldIds);
  const fields: Record<IngestTable, IngestField[]> = {
    root: ingestFieldSpecs(syncFields, 'root'),
    localization: ingestFieldSpecs(syncFields, 'localization'),
  };
  const label = contentType.name;
  const steps: Step[] = [];
  let blocked = false;
  let outOfTime = false;
  let stoppedAt: string | undefined;
  let skipping = !!resumeFrom;
  const skipped = new Set<string>();
  // Steps that did real work this round; the first one always runs so a round can't stall.
  let worked = 0;
  const overBudget = (cost: number) =>
    worked > 0 && ((deadline !== undefined && Date.now() > deadline) || (core.requests ?? 0) + cost > PROVISION_REQUEST_LIMIT);
  const stopHere = (id: string, stepLabel: string) => {
    steps.push({ id, label: stepLabel, state: 'pending', detail: 'Next round continues from here.' });
    stoppedAt = id;
    blocked = outOfTime = true;
    return false;
  };

  // One step: `exists` checks, `make` creates. Returns whether the step is now in place.
  // `always` steps are checked even when resuming (later steps need what they look up).
  const step = async (
    id: string,
    stepLabel: string,
    exists: () => Promise<boolean>,
    make?: () => Promise<void>,
    opts: { checkCost?: number; makeCost?: number; always?: boolean } = {}
  ) => {
    if (blocked) {
      steps.push({ id, label: stepLabel, state: 'missing' });
      return false;
    }
    if (skipping && id === resumeFrom) skipping = false;
    if (skipping && !opts.always) {
      skipped.add(id);
      steps.push({ id, label: stepLabel, state: 'done' });
      return true;
    }
    if (!opts.always && overBudget(opts.checkCost ?? CHECK_COST)) return stopHere(id, stepLabel);
    // The round's first real step also gets to create: stopping there would hand the next round
    // the same step at the same cost, forever.
    const firstOfRound = !opts.always && worked === 0;
    if (!opts.always) worked++;
    try {
      if (await exists()) {
        steps.push({ id, label: stepLabel, state: 'done' });
        return true;
      }
      if (!create || !make) {
        steps.push({ id, label: stepLabel, state: 'missing' });
        blocked = create;
        return false;
      }
      if (!firstOfRound && overBudget(opts.makeCost ?? MAKE_COST)) {
        return stopHere(id, stepLabel);
      }
      await make();
      steps.push({ id, label: stepLabel, state: 'created' });
      return true;
    } catch (e) {
      const message = (e as Error).message;
      const pending = /PENDING:/.test(message);
      steps.push({ id, label: stepLabel, state: pending ? 'pending' : 'error', detail: message.replace('PENDING:', '').trim() });
      blocked = true;
      return false;
    }
  };

  // Every content type shares this one connection.
  let found: IngestConnection | null = null;
  await step(
    'connection',
    `Ingestion API connection "${sf.ingestSourceName}"`,
    async () => !!(found = await findIngestConnection(core, sf.ingestSourceName)),
    async () => {
      found = await createIngestConnection(core, sf.ingestSourceName);
    },
    { always: true }
  );
  const connection = found as IngestConnection | null;
  if (!connection) return { ready: false, more: outOfTime, resumeFrom: stoppedAt, steps, names };

  // One read serves both tables; re-read only after a PUT changes it.
  let ingestSchemas: any = null;
  const readIngestSchemas = async () => (ingestSchemas ??= await getConnectionSchemas(core, connection.id));

  for (const table of TABLES) {
    const t = names[table];
    const primaryKey = primaryKeyField(table);
    const tableLabel = `${label}${TABLE_LABEL[table]}`;

    await step(
      `ingestSchema:${table}`,
      `Ingest schema object "${t.objectName}"`,
      async () => {
        const s = findIngestSchema(await readIngestSchemas(), t.objectName);
        const have = new Set((s?.fields ?? []).map((f: any) => f.name));
        return !!s && fields[table].every((f) => have.has(f.name));
      },
      async () => {
        await upsertIngestSchema(core, connection.id, t.objectName, fields[table]);
        ingestSchemas = null;
      }
    );
    // Registered fields can never be retyped or removed (even on an unused object, and an object
    // dropped from the set comes back on the next PUT), so every later step uses the registered type.
    if (!blocked) {
      const registered = findIngestSchema(await readIngestSchemas(), t.objectName);
      const types = new Map<string, any>((registered?.fields ?? []).map((f: any) => [f.name, f.dataType]));
      fields[table] = fields[table].map((f) => ({ ...f, dataType: types.get(f.name) ?? f.dataType }));
    }

    await step(
      `dlo:${table}`,
      `Data Lake Object ${t.dloName}`,
      async () => !!(await getDlo(core, t.dloName)),
      async () => {
        await createDlo(core, sf.dataSpace, { name: t.dloName, label: tableLabel, fields: fields[table], primaryKey });
      }
    );

    // A schema object flips to "In Use" once a stream exists on it; never delete + recreate streams.
    await step(
      `dataStream:${table}`,
      `Data stream ${connection.label} → ${t.objectName}`,
      async () => findIngestSchema(await readIngestSchemas(), t.objectName)?.availabilityStatus === 'In Use',
      async () => {
        await createIngestDataStream(core, {
          label: `${connection.label}_${t.objectName}`,
          connectionDevName: connection.name,
          objectName: t.objectName,
          dloName: t.dloName,
          fields: fields[table],
        });
      }
    );

    await step(
      `dmo:${table}`,
      `Data Model Object ${t.dmoName}`,
      async () => {
        const dmo = await getDmo(core, t.dmoName);
        if (!dmo) return false;
        const have = new Set((dmo.fields ?? []).map((f: any) => f.name));
        const lacking = fields[table].map((f) => dmoFieldName(f.name)).filter((n) => !have.has(n));
        if (lacking.length) throw new Error(`${t.dmoName} already exists without ${lacking.join(', ')}.`);
        return true;
      },
      async () => {
        await createDmo(core, sf.dataSpace, { dmoName: t.dmoName, label: tableLabel, fields: fields[table], primaryKey });
      }
    );

    await step(
      `dmoMapping:${table}`,
      `Mapping ${t.dloName} → ${t.dmoName}`,
      async () => {
        // 404 while the DMO doesn't exist yet.
        const mappings = await getDmoMappings(core, sf.dataSpace, t.dmoName).catch((e) => (e?.status === 404 ? null : Promise.reject(e)));
        return JSON.stringify(mappings ?? '').includes(t.dloName);
      },
      async () => {
        await createDmoMapping(core, sf.dataSpace, {
          dloName: t.dloName,
          dmoName: t.dmoName,
          ingestFieldNames: fields[table].map((f) => f.name),
        });
      }
    );
  }

  await step(
    'relationship',
    `Relationship ${names.localization.dmoName} → ${names.root.dmoName} (EntryId)`,
    async () => hasDmoRelationship(core, names.localization.dmoName, names.root.dmoName),
    async () => {
      await relate(core, {
        fromDmo: names.localization.dmoName,
        fromField: 'EntryId__c',
        toDmo: names.root.dmoName,
        toField: 'EntryId__c',
      });
    }
  );

  const engaged = linkage.rankingStrategy === 'mostEngaged';
  const engagement = engaged ? await provisionEngagement() : null;

  async function provisionEngagement() {
    if (!sf.webConnectorName) {
      steps.push({
        id: 'webConnector',
        label: 'Web connector',
        state: 'error',
        detail: "Most engaged ranking needs the site's Web connector name in the app configuration.",
      });
      blocked = true;
      return null;
    }
    const e = engagementNames(sf.webConnectorName);
    let web: WebConnection | null = null;
    let stream: WebDataStream | null = null;
    let catalogSchemaReady = false;
    // The stream lookup is the walk's costliest check; refetch only if the step above changed it.
    let streamChanged = false;

    await step(
      'webConnector',
      `Web connector "${sf.webConnectorName}"`,
      async () => !!(web = await findWebConnection(core, sf.webConnectorName)),
      async () => {
        web = await createWebConnection(core, sf.webConnectorName);
      },
      { always: true }
    );
    await step(
      'catalogSchema',
      `Web connector event "${CATALOG_EVENT}" (fields the tracking script sends)`,
      async () => {
        if (!web) return false; // status check, connector not created yet
        const s = (await getConnectionSchemas(core, web.id))?.schemas?.find((x: any) => x?.name === CATALOG_EVENT);
        const unsent = webEventUnsentRequired(s, CATALOG_SPEC);
        if (unsent.length)
          throw new Error(`The connector's ${CATALOG_EVENT} event requires ${unsent.join(', ')}, which the tracking script doesn't send.`);
        const have = new Set((s?.fields ?? []).map((f: any) => f.name));
        return (catalogSchemaReady = !!s && CATALOG_EVENT_FIELDS.every((f) => have.has(f.name)));
      },
      async () => {
        await upsertWebEventSchema(core, web!.id, CATALOG_SPEC);
        catalogSchemaReady = true;
      }
    );
    if (skipped.has('catalogSchema')) catalogSchemaReady = true;
    await step(
      'engagementStream',
      `Data stream ${sf.webConnectorName} → ${CATALOG_EVENT} events`,
      async () => {
        if (!web) return false;
        stream = await findWebDataStream(core, web);
        return !!stream && isCatalog(stream.events) && !lackingColumns(stream).length;
      },
      async () => {
        streamChanged = true;
        // New fields on an already-streamed event need syncSchema to reach the DLO.
        if (!stream)
          await createWebDataStream(core, sf.dataSpace, { name: e.streamName, connectionDevName: web!.name, events: [CATALOG_EVENT] });
        else if (!isCatalog(stream.events)) await patchWebDataStream(core, stream.name, { addEvents: [CATALOG_EVENT] });
        else await patchWebDataStream(core, stream.name, { syncSchema: true });
      },
      // The create is one stream POST or PATCH.
      { checkCost: STREAM_LOOKUP_COST, makeCost: 2 }
    );
    await step(
      'engagementDmo',
      `Engagement Data Model Object ${e.dmoName}`,
      async () => {
        const dmo = await getDmo(core, e.dmoName);
        if (!dmo) return false;
        const have = new Set((dmo.fields ?? []).map((f: any) => f.name));
        const lacking = ENGAGEMENT_FIELDS.map((f) => `${f.name}__c`).filter((n) => !have.has(n));
        if (lacking.length) throw new Error(`${e.dmoName} already exists without ${lacking.join(', ')}.`);
        return true;
      },
      async () => {
        await createEngagementDmo(core, sf.dataSpace, {
          dmoName: e.dmoName,
          label: `${sf.webConnectorName} Engagement`,
          fields: ENGAGEMENT_FIELDS,
        });
      }
    );
    await step(
      'engagementMapping',
      `Mapping ${sf.webConnectorName} events → ${e.dmoName}`,
      async () => {
        if (!web) return false;
        if (!stream || streamChanged) stream = await findWebDataStream(core, web);
        const mappings = await getDmoMappings(core, sf.dataSpace, e.dmoName).catch((err) =>
          err?.status === 404 ? null : Promise.reject(err)
        );
        return !!stream?.dloName && JSON.stringify(mappings ?? '').includes(stream.dloName);
      },
      async () => {
        const lacking = stream ? lackingColumns(stream) : ['(no data stream yet)'];
        if (!stream?.dloName || lacking.length) {
          throw new Error(`PENDING: waiting for the data stream's DLO to gain ${lacking.join(', ')}. Provision again in a minute.`);
        }
        await createFieldMapping(core, sf.dataSpace, {
          dloName: stream.dloName,
          dmoName: e.dmoName,
          pairs: ENGAGEMENT_FIELDS.map((f) => [`${webDloColumn(stream!.dloFields, CATALOG_EVENT, f.source)}__c`, `${f.name}__c`]),
        });
      },
      // Re-reads the stream when this round skipped engagementStream or that step changed it.
      { checkCost: stream && !streamChanged ? CHECK_COST : STREAM_LOOKUP_COST + 1 }
    );
    // TODO(verify): one engagement DMO related to several content types' roots on the same field.
    await step(
      'engagementRelationship',
      `Relationship ${e.dmoName} → ${names.root.dmoName} (CatalogObjectId = EntryId)`,
      async () => hasDmoRelationship(core, e.dmoName, names.root.dmoName),
      async () => {
        await relate(core, { fromDmo: e.dmoName, fromField: 'CatalogObjectId__c', toDmo: names.root.dmoName, toField: 'EntryId__c' });
      }
    );

    const w = web as WebConnection | null;
    const beaconUrl = w ? await getWebBeaconUrl(core, w.id).catch(() => null) : null;
    return { names: e, web: w ? { connectorLabel: w.label, beaconUrl, catalogSchemaReady } : undefined };
  }

  const rankLabel = engaged ? 'most engaged' : 'newest';
  const ciLabel = `${label} ${engaged ? 'Most Engaged' : 'Newest'}`;
  const ci: GraphCi = engaged
    ? {
        name: names.ciName,
        label: ciLabel,
        dimension: ENGAGED_CI_DIMENSION,
        measure: ENGAGED_CI_MEASURE,
        measureDataType: 'Number',
        prefix: 'Engaged',
      }
    : {
        name: names.ciName,
        label: ciLabel,
        dimension: NEWEST_CI_DIMENSION,
        measure: NEWEST_CI_MEASURE,
        measureDataType: 'DateTime',
        prefix: 'Newest',
      };

  await step(
    'ci',
    `Calculated Insight ${names.ciName} (${rankLabel})`,
    async () => {
      const existing = await getCalculatedInsight(core, names.ciName);
      const dmo = engagement?.names.dmoName;
      if (existing && dmo && existing.expression && !String(existing.expression).includes(dmo)) {
        throw new Error(`${names.ciName} already exists but doesn't count ${dmo}; delete it (and any Data Graph using it) to rebuild.`);
      }
      return !!existing;
    },
    async () => {
      if (engagement) {
        await createEngagedCalculatedInsight(core, sf.dataSpace, {
          ciName: names.ciName,
          label: ciLabel,
          rootDmoName: names.root.dmoName,
          engagementDmoName: engagement.names.dmoName,
        });
      } else {
        await createNewestCalculatedInsight(core, sf.dataSpace, { ciName: names.ciName, label: ciLabel, dmoName: names.root.dmoName });
      }
    }
  );

  await step(
    'dataGraph',
    `Item Data Graph ${names.dataGraphName}`,
    async () => !!(await getDataGraph(core, names.dataGraphName)),
    async () => {
      try {
        await createItemDataGraph(core, sf.dataSpace, {
          name: names.dataGraphName,
          label: `${label} ${engaged ? 'Engaged' : 'Catalog'}`,
          root: { dmoName: names.root.dmoName, label, fields: fields.root, primaryKey: primaryKeyField('root') },
          localization: {
            dmoName: names.localization.dmoName,
            label: `${label} Localization`,
            fields: fields.localization,
            primaryKey: primaryKeyField('localization'),
          },
          ci,
        });
      } catch (e) {
        // A just-created relationship syncs to Data Cloud asynchronously (minutes, sometimes ~30+).
        if (/Participating DMOs are not related/i.test((e as Error).message)) {
          throw new Error(
            `PENDING: waiting for the relationships to ${names.root.dmoName} to become active. Provision again in a few minutes.`
          );
        }
        // A just-created CI can't back a Data Graph until it is ACTIVE.
        const existing = await getCalculatedInsight(core, names.ciName).catch(() => null);
        if (existing && existing.calculatedInsightStatus !== 'ACTIVE') {
          throw new Error(
            `PENDING: waiting for ${names.ciName} to become ACTIVE (status ${existing.calculatedInsightStatus}). Provision again in a few minutes.`
          );
        }
        throw e;
      }
    }
  );

  await step(
    'recommender',
    `Recommender ${names.recommenderName} (${rankLabel} first)`,
    async () => !!(await findRecommenderId(core, names.recommenderName, ciLabel)),
    async () => {
      await createRecommender(core, sf, {
        name: names.recommenderName,
        label: ciLabel,
        itemDataGraphName: names.dataGraphName,
        ciName: names.ciName,
        ciMetricName: ci.measure,
      });
    }
  );

  // The schema fixes which root DMO fields each recommended item returns (can't change after create).
  const fieldNames = fields.root.map((f) => dmoFieldName(f.name));
  await step(
    'schema',
    `Recommendations content schema ${names.schemaName}`,
    async () => !!(await findSchemaId(core, names.schemaName)),
    async () => {
      const res = await ensureRecommendationsSchema(core, sf, {
        name: names.schemaName,
        label: `${label} Recommendations`,
        dmoName: names.root.dmoName,
        fieldNames,
      });
      if (res.missingFields.length) {
        throw new Error(
          `${names.schemaName} doesn't return ${res.missingFields.join(', ')}; Salesforce can't add fields to an existing schema.`
        );
      }
    }
  );

  // Done when the Point's decision is served by this strategy's Recommender; otherwise the
  // (single, fixed-name) decision is repointed.
  await step(
    'point',
    `Personalization Point ${names.pointName} → ${names.recommenderName}`,
    async () => {
      const id = await findPointId(core, names.pointName);
      if (!id) return false;
      const point = await getPoint(core, id);
      return point.decisions.some((d) => d.personalizerName === names.recommenderName && d.state === 'Live');
    },
    async () => {
      try {
        await ensureRecommendationsPoint(core, sf, {
          name: names.pointName,
          label: `${label} - Recommendations`,
          schemaName: names.schemaName,
          recommenderName: names.recommenderName,
        });
      } catch (e) {
        // A just-created recommender activates a minute or so later.
        if (/recommender has a non-ACTIVE status/i.test((e as Error).message)) {
          throw new Error(`PENDING: waiting for ${names.recommenderName} to become ACTIVE. Provision again in a minute.`);
        }
        throw e;
      }
    }
  );

  // A resumeFrom that matched no step (e.g. the ranking changed): everything was skipped, so walk again from the top.
  // (Not when an always-run step blocked before resumeFrom was reached: that's a real stop.)
  if (skipping && !blocked) return { ready: false, more: true, resumeFrom: undefined, steps, names, web: engagement?.web };
  const ready = steps.every((s) => s.state === 'done' || s.state === 'created');
  return { ready, more: outOfTime, resumeFrom: stoppedAt, steps, names, web: engagement?.web };
}

// Contentful kills a Function that runs too long ("failed (timeout)"). Stop starting new creates
// well before that; checks are fast (~5s for a full walk), creates are the slow part.
const PROVISION_BUDGET_MS = 15_000;
// Contentful Functions run as Cloudflare Workers with a per-invocation subrequest cap ("Too many
// subrequests"). It's lower than Cloudflare's documented 50: wkl086 (2026-12-15) failed at about
// the 20th request, a full 17-request status walk plus the handler's own calls. Salesforce
// requests per round stay under PROVISION_REQUEST_LIMIT; the handler adds ~3 (CMA reads, token
// exchange), plus 2 for the linkage write on the final round.
const PROVISION_REQUEST_LIMIT = 13;
const CHECK_COST = 2;
// SOQL for candidates plus up to 10 data-stream reads (findWebDataStream).
const STREAM_LOOKUP_COST = 11;
// Largest create: Point update with a verify read (and the Data Graph's CI fallback read).
const MAKE_COST = 6;

export const handler: FunctionEventHandler<FunctionTypeEnum.AppActionCall> = async (
  event: AppActionRequest,
  context: FunctionEventContext
) => {
  const started = Date.now();
  const {
    linkageEntryId,
    operation = 'status',
    locale,
    individualId,
    resumeFrom,
  } = (event.body ?? {}) as { linkageEntryId?: string; operation?: string; locale?: string; individualId?: string; resumeFrom?: string };
  if (!linkageEntryId) return { ok: false, error: 'linkageEntryId is required' };

  const env = envOf(context);
  try {
    const linkage = await loadLinkage(env, linkageEntryId);
    const sf = readSfParams(context);
    const missing = missingSfParams(sf);
    if (missing) return { ok: false, error: missing };
    const core = await getCoreSession(sf);

    // Runtime check only: request the linkage's Point(s) as the site would. No pipeline walk.
    if (operation === 'test') {
      const points: TestPoint[] = [
        ...(linkage.syncRecommendations
          ? [{ pointName: recommendationNames(linkage.contentTypeId, linkage).pointName, mode: 'recommendations' as const }]
          : []),
        ...(linkage.syncManual ? [{ pointName: linkage.pointName, mode: 'manual' as const }] : []),
      ];
      if (!points.length) return { ok: false, error: 'This content type has no Point to test.' };
      return { ok: true, test: await testDecisions(core, points, { locale, individualId }) };
    }

    const contentType = await loadContentType(env, linkage.contentTypeId);
    const provision = operation === 'provision';
    const res = await runPipeline(core, sf, linkage, contentType, provision, started + PROVISION_BUDGET_MS, resumeFrom);
    // Mid-walk rounds don't know the overall state yet; skip the write (and its 2 requests).
    if (!res.more)
      await updateLinkageFields(env, linkageEntryId, {
      status: res.ready ? 'ready' : 'pending',
      dloName: res.names.root.dloName,
      dmoName: res.names.root.dmoName,
      dataGraphName: res.names.dataGraphName,
      recommenderName: res.names.recommenderName,
    });
    return { ok: true, ...res };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
};
