/**
 * Salesforce Personalization Connect REST (/services/data/v66.0/personalization/...) — the subset
 * proven live in orgfarm:
 *   - schemas: POST create; PATCH {attributes: <full list>} to grow (attributes can't be removed
 *     once a Point references the schema; PUT is 405)
 *   - points:  POST create; PUT full body to update. Decisions are matched by `name` (ids kept,
 *     new names appended). Omitting an existing decision is rejected and there's no decision
 *     DELETE, so content is retired by setting `state: "Draft"`.
 *   - Recommendations (proven 2026-10-04): a schema with personalizationType "Recommendations"
 *     and contentObject {name: <item DMO>, fieldNames: [...]} — fieldNames decides which DMO fields
 *     each recommended item returns, and contentObject can't be changed after create. Recommenders
 *     take *Name input keys (the GET returns *Label). A Point decision with `personalizerName`
 *     serves the recommender's ranked items at runtime with no separate recommender refresh.
 * List GETs 405, so lookup-by-name goes through SOQL on the backing sObjects.
 */
import { CONNECT_API_VERSION, sfFetch, type SfParams, type SfSession } from './sfAuth';

export type SchemaAttribute = { name: string; label: string };
export type AttributeValue = { attributeName: string; value: string };
export type DecisionState = 'Live' | 'Draft';

export type Decision = {
  name: string;
  label: string;
  state?: DecisionState;
  attributeValues: AttributeValue[];
  // Targeting set by marketers in the Personalization UI. Read-only here: the API can't write it.
  criteria?: unknown;
  // Recommender link — passed through untouched.
  personalizerName?: string | null;
  description?: string | null;
};

export type Point = {
  id: string;
  name: string;
  label: string;
  isAuthenticationRequired: boolean;
  dataSpaceName: string;
  schemaName: string;
  profileDataGraphName: string;
  source: string;
  maxItemsCount?: number | null;
  decisions: Decision[];
};

const base = (s: SfSession) => `${s.instanceUrl}/services/data/${CONNECT_API_VERSION}/personalization`;

async function soqlFirstId(session: SfSession, sobject: string, value: string, field = 'DeveloperName'): Promise<string | null> {
  const q = `SELECT Id FROM ${sobject} WHERE ${field} = '${value.replace(/'/g, "\\'")}' LIMIT 1`;
  const res = await sfFetch(session, `${session.instanceUrl}/services/data/${CONNECT_API_VERSION}/query?q=${encodeURIComponent(q)}`);
  return res?.records?.[0]?.Id ?? null;
}

export async function getSchema(session: SfSession, id: string): Promise<{ id: string; name: string; attributes: SchemaAttribute[] }> {
  const res = await sfFetch(session, `${base(session)}/personalization-schemas/${id}`);
  return {
    id: res.id,
    name: res.name,
    attributes: (res.attributes ?? []).map((a: any) => ({ name: a.name, label: a.label })),
  };
}

/**
 * Create the ManualContent schema, or grow an existing one. Returns which attributes were added
 * and which requested removals had to be kept (Salesforce won't drop referenced attributes).
 */
export async function upsertManualSchema(
  session: SfSession,
  params: SfParams,
  input: { name: string; label: string; description?: string; attributes: SchemaAttribute[] }
): Promise<{ id: string; created: boolean; added: string[]; retained: string[] }> {
  const existingId = await soqlFirstId(session, 'PersonalizationSchema', input.name);
  if (!existingId) {
    const res = await sfFetch(session, `${base(session)}/personalization-schemas`, {
      method: 'POST',
      body: {
        name: input.name,
        label: input.label,
        description: input.description ?? '',
        personalizationType: 'ManualContent',
        dataSpaceName: params.dataSpace,
        attributes: input.attributes,
      },
    });
    return { id: res.id, created: true, added: input.attributes.map((a) => a.name), retained: [] };
  }

  const current = await getSchema(session, existingId);
  const have = new Set(current.attributes.map((a) => a.name));
  const want = new Set(input.attributes.map((a) => a.name));
  const added = input.attributes.filter((a) => !have.has(a.name));
  const retained = current.attributes.filter((a) => !want.has(a.name)).map((a) => a.name);
  if (added.length) {
    await sfFetch(session, `${base(session)}/personalization-schemas/${existingId}`, {
      method: 'PATCH',
      body: { attributes: [...current.attributes, ...added] },
    });
  }
  return { id: existingId, created: false, added: added.map((a) => a.name), retained };
}

export async function findSchemaId(session: SfSession, name: string): Promise<string | null> {
  return soqlFirstId(session, 'PersonalizationSchema', name);
}

export async function findPointId(session: SfSession, name: string): Promise<string | null> {
  return soqlFirstId(session, 'PersonalizationPoint', name);
}

export async function getPoint(session: SfSession, id: string): Promise<Point> {
  const res = await sfFetch(session, `${base(session)}/personalization-points/${id}`);
  return {
    id: res.id,
    name: res.name,
    label: res.label,
    isAuthenticationRequired: !!res.isAuthenticationRequired,
    dataSpaceName: res.dataSpaceName,
    schemaName: res.schemaName,
    profileDataGraphName: res.profileDataGraphName,
    source: res.source,
    maxItemsCount: res.maxItemsCount,
    decisions: (res.decisions ?? []).map((d: any) => ({
      name: d.name,
      label: d.label,
      state: d.state,
      description: d.description,
      criteria: d.criteria,
      personalizerName: d.personalizerName,
      attributeValues: (d.attributeValues ?? []).map((v: any) => ({ attributeName: v.attributeName, value: v.value })),
    })),
  };
}

function toWireDecision(d: Decision) {
  return {
    name: d.name,
    label: d.label,
    ...(d.state ? { state: d.state } : {}),
    ...(d.description ? { description: d.description } : {}),
    // `criteria` is never sent: Connect rejects it ("Setting criteria is not allowed for non-UI tier
    // requests", 2026-10-13), and the GET shape doesn't even parse as input. Targeting is UI-only.
    ...(d.personalizerName ? { personalizerName: d.personalizerName } : {}),
    attributeValues: d.attributeValues,
  };
}

/**
 * Merge `upserts` (by decision name) and `retireNames` (-> Draft) into the Point's full decision
 * set and PUT it back; creates the Point if it doesn't exist. Content fields are overwritten,
 * targeting (`criteria`) and recommender links set in the Personalization UI are preserved.
 * Read-modify-write via `updatePoint`, which re-reads and retries while another update holds the Point.
 */
// Salesforce rejects a Point with more decisions than this (400 "Maximum number of Personalization
// Decisions exceeded"); Draft decisions count too.
export const MAX_POINT_DECISIONS = 25;
const tooManyDecisions = (pointName: string, n: number) =>
  new Error(
    `Point ${pointName} would have ${n} decisions (one per record per locale, plus retired Draft ones; Salesforce allows ` +
      `${MAX_POINT_DECISIONS}). Retired decisions can't be deleted, so pick fewer Manual records or locales, or rename the ` +
      'Personalization Point (Advanced) to start a fresh one. For more records, use Recommendations.'
  );

export async function upsertPointDecisions(
  session: SfSession,
  params: SfParams,
  input: {
    pointName: string;
    pointLabel: string;
    schemaName: string;
    upserts: Decision[];
    retireNames: string[];
    // Also retire existing decisions matching this predicate that aren't in `upserts`.
    retireUnlisted?: (decisionName: string) => boolean;
  }
): Promise<{ id: string; created: boolean; upserted: number; retired: number }> {
  const pointId = await findPointId(session, input.pointName);
  if (!pointId) {
    if (!input.upserts.length) return { id: '', created: false, upserted: 0, retired: 0 };
    if (input.upserts.length > MAX_POINT_DECISIONS) throw tooManyDecisions(input.pointName, input.upserts.length);
    const res = await sfFetch(session, `${base(session)}/personalization-points`, {
      method: 'POST',
      body: {
        name: input.pointName,
        label: input.pointLabel,
        isAuthenticationRequired: false,
        dataSpaceName: params.dataSpace,
        schemaName: input.schemaName,
        profileDataGraphName: params.profileDataGraphName,
        source: 'PersonalizationApp',
        decisions: input.upserts.map((d) => toWireDecision({ ...d, state: d.state ?? 'Live' })),
      },
    });
    return { id: res.id, created: true, upserted: input.upserts.length, retired: 0 };
  }

  let retired = 0;
  await updatePoint(session, pointId, (point) => {
    const byName = new Map(point.decisions.map((d) => [d.name, d]));
    for (const u of input.upserts) {
      const prev = byName.get(u.name);
      byName.set(u.name, {
        ...prev,
        ...u,
        state: 'Live',
        criteria: prev?.criteria,
        personalizerName: prev?.personalizerName,
        description: prev?.description,
      });
    }
    const upsertNames = new Set(input.upserts.map((u) => u.name));
    const retireNames = new Set(input.retireNames);
    if (input.retireUnlisted) {
      for (const d of point.decisions) {
        if (!upsertNames.has(d.name) && input.retireUnlisted(d.name)) retireNames.add(d.name);
      }
    }
    retired = 0;
    for (const name of retireNames) {
      const prev = byName.get(name);
      if (prev && prev.state !== 'Draft') {
        byName.set(name, { ...prev, state: 'Draft' });
        retired += 1;
      }
    }
    if (byName.size > MAX_POINT_DECISIONS) throw tooManyDecisions(input.pointName, byName.size);
    return input.upserts.length || retired ? [...byName.values()] : null;
  });
  return { id: pointId, created: false, upserted: input.upserts.length, retired };
}

// Seen 2026-10-12 when publishes hit one Point within a second: 400 INVALID_API_INPUT "You cannot
// update records for the PersonalizationPoint object", or 500 "unable to obtain exclusive access to
// this record" (row lock). The Point is busy for ~5–7s after a PUT.
const POINT_BUSY = /cannot update records for the PersonalizationPoint|unable to obtain exclusive access/i;
const POINT_RETRY_DELAYS_MS = [2000, 4000, 8000];
// Two PUTs 50ms apart can also both succeed (seen 2026-10-12, a 10-entry bulk publish): the later
// one was merged from a read taken before the earlier write landed, so the earlier write's changes
// were silently reverted. After each PUT, re-read once things settle and redo the update if a
// decision we changed no longer reads back as written. Jitter keeps racing writers from re-colliding.
const POINT_VERIFY_DELAY_MS = 1500;
const POINT_VERIFY_JITTER_MS = 1500;
const POINT_MAX_VERIFY_RETRIES = 3;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Salesforce stores some characters HTML-escaped (an apostrophe reads back as &#39;), so compare
// unescaped text; otherwise every write looks overwritten and is retried until the timeout.
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeHtml = (v: unknown) =>
  String(v ?? '').replace(/&(#\d+|#x[\da-f]+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
    e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e.toLowerCase()]
  );

// What a write controls about a decision; ids and server-side extras are ignored.
function decisionKey(d: Decision): string {
  const values = [...d.attributeValues].sort((a, b) => a.attributeName.localeCompare(b.attributeName));
  return JSON.stringify([
    unescapeHtml(d.label),
    d.state ?? 'Live',
    d.personalizerName ?? null,
    values.map((v) => [v.attributeName, unescapeHtml(v.value)]),
  ]);
}

/**
 * GET the Point, let `merge` compute its full decision set (null = nothing to change), PUT it back.
 * When another update holds the Point, or overwrote this one's changes, wait and redo the whole
 * read-merge-write so neither update's decisions are lost.
 */
async function updatePoint(session: SfSession, pointId: string, merge: (point: Point) => Decision[] | null): Promise<boolean> {
  let busyRetries = 0;
  let verifyRetries = 0;
  for (;;) {
    const point = await getPoint(session, pointId);
    const decisions = merge(point);
    if (!decisions) return false;
    try {
      await sfFetch(session, `${base(session)}/personalization-points/${pointId}`, {
        method: 'PUT',
        body: {
          name: point.name,
          label: point.label,
          isAuthenticationRequired: point.isAuthenticationRequired,
          dataSpaceName: point.dataSpaceName,
          schemaName: point.schemaName,
          profileDataGraphName: point.profileDataGraphName,
          source: point.source,
          ...(point.maxItemsCount != null ? { maxItemsCount: point.maxItemsCount } : {}),
          decisions: decisions.map(toWireDecision),
        },
      });
    } catch (err) {
      if (busyRetries >= POINT_RETRY_DELAYS_MS.length || !POINT_BUSY.test((err as Error).message)) throw err;
      await sleep(POINT_RETRY_DELAYS_MS[busyRetries++]);
      continue;
    }

    const before = new Map(point.decisions.map((d) => [d.name, decisionKey(d)]));
    const changed = decisions.filter((d) => before.get(d.name) !== decisionKey(d));
    if (!changed.length) return true;
    await sleep(POINT_VERIFY_DELAY_MS + Math.random() * POINT_VERIFY_JITTER_MS);
    const after = new Map((await getPoint(session, pointId)).decisions.map((d) => [d.name, decisionKey(d)]));
    const lost = changed.filter((d) => after.get(d.name) !== decisionKey(d)).map((d) => d.name);
    if (!lost.length) return true;
    if (verifyRetries++ >= POINT_MAX_VERIFY_RETRIES)
      throw new Error(`Point ${point.name}: a concurrent update kept overwriting ${lost.join(', ')}; run a backfill.`);
  }
}

// PersonalizationRecommender.Name holds the *label* (the API name isn't on the sObject), so look up
// by label and confirm the API name through Connect.
export async function findRecommenderId(session: SfSession, name: string, label: string): Promise<string | null> {
  const id = await soqlFirstId(session, 'PersonalizationRecommender', label, 'Name');
  if (!id) return null;
  const res = await sfFetch(session, `${base(session)}/personalization-recommenders/${id}`);
  return res?.name === name ? id : null;
}

/**
 * Rules-based recommender ranked by a Calculated Insight measure (V1: the "newest" CI). It ranks
 * root items, so every locale shares it; Personalization's localization setup swaps in the
 * translated fields per request. sortCriteria only takes a CI here (field sorts are UI-only).
 */
export async function createRecommender(
  session: SfSession,
  params: SfParams,
  input: { name: string; label: string; itemDataGraphName: string; ciName: string; ciMetricName: string }
): Promise<{ id: string }> {
  const res = await sfFetch(session, `${base(session)}/personalization-recommenders`, {
    method: 'POST',
    body: {
      name: input.name,
      label: input.label,
      dataSpaceName: params.dataSpace,
      itemDataGraphName: input.itemDataGraphName,
      profileDataGraphName: params.profileDataGraphName,
      sortCriteria: { calculatedInsightName: input.ciName, calculatedInsightMetricName: input.ciMetricName, sortOrder: 'DESC' },
    },
  });
  return { id: res.id };
}

/**
 * Create the Recommendations schema over the item DMO. The returned-field list is fixed at create
 * time; `missingFields` reports fields wanted now that an existing schema doesn't return.
 */
export async function ensureRecommendationsSchema(
  session: SfSession,
  params: SfParams,
  input: { name: string; label: string; dmoName: string; fieldNames: string[] }
): Promise<{ id: string; created: boolean; missingFields: string[] }> {
  const existingId = await soqlFirstId(session, 'PersonalizationSchema', input.name);
  if (existingId) {
    const res = await sfFetch(session, `${base(session)}/personalization-schemas/${existingId}`);
    const have = new Set((res?.contentObject?.fields ?? []).map((f: any) => f.name));
    // An empty list returns every field the item Data Graph projects.
    const missingFields = have.size ? input.fieldNames.filter((f) => !have.has(f)) : [];
    return { id: existingId, created: false, missingFields };
  }
  const res = await sfFetch(session, `${base(session)}/personalization-schemas`, {
    method: 'POST',
    body: {
      name: input.name,
      label: input.label,
      description: `Recommended items from ${input.dmoName}`,
      personalizationType: 'Recommendations',
      dataSpaceName: params.dataSpace,
      contentObject: { name: input.dmoName, fieldNames: input.fieldNames },
    },
  });
  return { id: res.id, created: true, missingFields: [] };
}

/**
 * Create the Recommendations Point with one Live decision served by `recommenderName`, or make
 * sure an existing Point has such a decision (other decisions are left as they are).
 */
export async function ensureRecommendationsPoint(
  session: SfSession,
  params: SfParams,
  input: { name: string; label: string; schemaName: string; recommenderName: string; maxItemsCount?: number }
): Promise<{ id: string; created: boolean; updated: boolean }> {
  const decision: Decision = {
    name: `${input.name}_Decision`.slice(0, 80),
    label: `${input.label} decision`.slice(0, 80),
    state: 'Live',
    personalizerName: input.recommenderName,
    attributeValues: [],
  };
  const pointId = await findPointId(session, input.name);
  if (!pointId) {
    const res = await sfFetch(session, `${base(session)}/personalization-points`, {
      method: 'POST',
      body: {
        name: input.name,
        label: input.label,
        isAuthenticationRequired: false,
        dataSpaceName: params.dataSpace,
        schemaName: input.schemaName,
        profileDataGraphName: params.profileDataGraphName,
        source: 'PersonalizationApp',
        maxItemsCount: input.maxItemsCount ?? 3,
        decisions: [toWireDecision(decision)],
      },
    });
    return { id: res.id, created: true, updated: false };
  }

  // PUT repoints a Recommendations Point (proven 2026-10-12 on a test Point).
  const updated = await updatePoint(session, pointId, (point) => {
    if (point.decisions.some((d) => d.personalizerName === input.recommenderName && d.state === 'Live')) return null;
    const byName = new Map(point.decisions.map((d) => [d.name, d]));
    byName.set(decision.name, { ...byName.get(decision.name), ...decision });
    return [...byName.values()];
  });
  return { id: pointId, created: false, updated };
}
