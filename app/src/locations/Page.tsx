import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PageAppSDK } from '@contentful/app-sdk';
import { useCMA, useSDK } from '@contentful/react-apps-toolkit';
import {
  Accordion,
  Badge,
  Box,
  Button,
  Card,
  Checkbox,
  CopyButton,
  Flex,
  FormControl,
  Grid,
  Heading,
  Note,
  Paragraph,
  Radio,
  Select,
  Spinner,
  Table,
  Tabs,
  Text,
  TextInput,
  TextLink,
  Tooltip,
} from '@contentful/f36-components';
import type { ContentTypeProps, EntryProps } from 'contentful-management';
import {
  buildIngestOpenApiYaml,
  deriveSyncFields,
  dmoFieldName,
  fieldKind,
  ingestFieldSpecs,
  isEligibleField,
  sfLocale,
  type ContentTypeField,
  type ContentTypeLike,
} from '../../functions/lib/fieldMapping';
import {
  defaultNames,
  LINKAGE_CONTENT_TYPE,
  manualLocaleCodes,
  parseLinkage,
  spaceNameKey,
  recommendationNames,
  type Linkage,
  type RankingStrategy,
  type RecordScope,
} from '../../functions/lib/linkage';
import { callAppAction, type AppActionIds } from '../lib/appActions';
import RecordPicker from '../components/RecordPicker';
import LocalePicker from '../components/LocalePicker';
import { MAX_POINT_DECISIONS } from '../../functions/lib/personalization';
import PipelinePanel, { type PipelineStep } from '../components/PipelinePanel';
import TestPanel from '../components/TestPanel';
import InstallProgress, { type Phase, type PhaseState } from '../components/InstallProgress';
import type { TestResult } from '../../functions/lib/testDecision';
import TrackingPanel, { type WebInfo } from '../components/TrackingPanel';
import { MANUAL_FIXED_ATTRIBUTES, TRACKING_CONTENT_TYPE } from '../../functions/lib/tracking';
import { buildRecommendationsEmbed, type EmbedMode } from '../../functions/lib/embed';

// Provision rounds per click; each stops at its own time budget (provisionRecommendations.ts).
const MAX_PROVISION_ROUNDS = 30;

// The content types backing this app's own config are never sync targets.
const ADMIN_CONTENT_TYPES = new Set([LINKAGE_CONTENT_TYPE, TRACKING_CONTENT_TYPE]);
// Linkage fields added by migrations/04.
const REQUIRED_LINKAGE_FIELDS = ['localizationLocaleCodes', 'manualEntryIds', 'nameKey'];
const MAX_BACKFILL_ROUNDS = 200;

type Draft = {
  syncManual: boolean;
  syncRecommendations: boolean;
  fieldIds: string[];
  recordScope: RecordScope;
  selectedEntryIds: string[];
  schemaName: string;
  pointName: string;
  ingestObjectName: string;
  rankingStrategy: RankingStrategy;
  localeCodes: string[];
  localizationLocaleCodes: string[];
  manualEntryIds: string[];
  // Space key baked into Salesforce names; undefined for older linkages (legacy names).
  nameKey?: string;
  zoneName: string;
  zoneSelector: string;
  dataGraphName: string;
  recommenderName: string;
};

function draftFrom(contentType: ContentTypeProps, defaultLocale: string, spaceKey: string, localeCodes: string[], linkage?: Linkage): Draft {
  const eligible = (contentType.fields as ContentTypeField[]).filter(isEligibleField).map((f) => f.id);
  // New linkages get the space key; existing ones keep the names their Salesforce objects already have.
  const nameKey = linkage ? linkage.nameKey : spaceKey;
  const names = defaultNames(contentType.sys.id, nameKey);
  return {
    syncManual: linkage ? linkage.syncManual : true,
    syncRecommendations: linkage ? linkage.syncRecommendations : false,
    fieldIds: linkage?.fieldIds.length ? linkage.fieldIds : eligible,
    recordScope: linkage?.recordScope ?? 'all',
    selectedEntryIds: linkage?.selectedEntryIds ?? [],
    schemaName: linkage?.schemaName ?? names.schemaName,
    pointName: linkage?.pointName ?? names.pointName,
    ingestObjectName: linkage?.ingestObjectName ?? names.ingestObjectName,
    rankingStrategy: linkage?.rankingStrategy ?? 'newest',
    // Drop codes for locales the space no longer has.
    localeCodes: manualLocaleCodes({ localeCodes: (linkage?.localeCodes ?? []).filter((c) => localeCodes.includes(c)) }, defaultLocale),
    localizationLocaleCodes: linkage?.localizationLocaleCodes ?? [],
    // Older linkages: their selected records, if any; empty is filled in by the auto-pick.
    manualEntryIds: linkage?.manualEntryIds ?? (linkage?.recordScope === 'selected' ? linkage.selectedEntryIds : []),
    nameKey,
    zoneName: linkage?.zoneName ?? '',
    zoneSelector: linkage?.zoneSelector ?? '',
    dataGraphName: linkage?.dataGraphName ?? '',
    recommenderName: linkage?.recommenderName ?? '',
  };
}

function linkageFields(contentTypeId: string, d: Draft, isActive: boolean) {
  const v = (x: unknown) => ({ 'en-US': x });
  const opt = (x: string) => (x.trim() ? v(x.trim()) : undefined);
  const fields: Record<string, unknown> = {
    contentTypeId: v(contentTypeId),
    isActive: v(isActive),
    syncManual: v(d.syncManual),
    syncRecommendations: v(d.syncRecommendations),
    fieldIds: v(d.fieldIds),
    recordScope: v(d.recordScope),
    selectedEntryIds: v(d.recordScope === 'selected' ? d.selectedEntryIds : []),
    schemaName: v(d.schemaName.trim()),
    pointName: v(d.pointName.trim()),
    ingestObjectName: v(d.ingestObjectName.trim()),
    rankingStrategy: v(d.rankingStrategy),
    localeCodes: v(d.localeCodes),
    localizationLocaleCodes: v(d.localizationLocaleCodes),
    manualEntryIds: v(d.manualEntryIds),
    nameKey: d.nameKey ? v(d.nameKey) : undefined,
    // Cleared zones must be written as blank, not skipped, or the old value would survive the merge.
    zoneName: v(d.zoneName.trim() || undefined),
    zoneSelector: v(d.zoneSelector.trim() || undefined),
    dataGraphName: opt(d.dataGraphName),
    recommenderName: opt(d.recommenderName),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, x]) => x !== undefined)) as Record<string, any>;
}

function download(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/yaml' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

const API_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

const Page = () => {
  const sdk = useSDK<PageAppSDK>();
  const cma = useCMA();
  const defaultLocale = sdk.locales.default;
  const spaceLocales = useMemo(
    () => sdk.locales.available.map((code) => ({ code, name: sdk.locales.names[code] ?? code })),
    [sdk.locales],
  );

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [contentTypes, setContentTypes] = useState<ContentTypeProps[]>([]);
  const [linkageEntries, setLinkageEntries] = useState<EntryProps[]>([]);
  // Spaces that haven't run migrations/04 lack the linkage fields this version writes.
  const [needsMigration, setNeedsMigration] = useState(false);
  // Content types whose Manual records were auto-picked this session, and what was picked.
  const autoPicked = useRef(new Set<string>());
  const [autoPickNote, setAutoPickNote] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [syncFilter, setSyncFilter] = useState<'all' | 'synced' | 'unsynced'>('all');

  const [selectedContentTypeId, setSelectedContentTypeId] = useState<string | null>(null);
  const selectedContentTypeIdRef = useRef<string | null>(null);
  selectedContentTypeIdRef.current = selectedContentTypeId;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [phases, setPhases] = useState<Phase[]>([]);
  const [pipelineRound, setPipelineRound] = useState(1);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pipelineSteps, setPipelineSteps] = useState<PipelineStep[] | null>(null);
  // The site's web connector as the last most-engaged pipeline check saw it (connector-wide).
  const [web, setWeb] = useState<WebInfo | null>(null);
  const [snippetTab, setSnippetTab] = useState<EmbedMode>('manual');

  const ids: AppActionIds | null = sdk.ids.app
    ? { spaceId: sdk.ids.space, environmentId: sdk.ids.environment, appDefinitionId: sdk.ids.app }
    : null;

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ctRes, linkageRes] = await Promise.all([
        cma.contentType.getMany({ query: { limit: 1000 } }),
        cma.entry.getMany({ query: { content_type: LINKAGE_CONTENT_TYPE, limit: 1000, 'sys.archivedAt[exists]': false } }),
      ]);
      setContentTypes(ctRes.items.filter((ct) => !ADMIN_CONTENT_TYPES.has(ct.sys.id)));
      const linkageType = ctRes.items.find((ct) => ct.sys.id === LINKAGE_CONTENT_TYPE);
      const has = new Set(linkageType?.fields.map((f) => f.id));
      setNeedsMigration(!REQUIRED_LINKAGE_FIELDS.every((id) => has.has(id)));
      setLinkageEntries(linkageRes.items);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(
        /personalizationSyncLinkage|unknownContentType|content_type/i.test(message)
          ? 'The personalizationSyncLinkage content type is missing — run migrations/01-personalization-sync-linkage.js first.'
          : message
      );
    } finally {
      setLoading(false);
    }
  }, [cma]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // contentTypeId -> its linkage; an active row wins over a soft-unlinked one.
  const linkageByContentType = useMemo(() => {
    const map = new Map<string, { entry: EntryProps; linkage: Linkage }>();
    for (const entry of linkageEntries) {
      const linkage = parseLinkage(entry as any, defaultLocale);
      if (!linkage.contentTypeId) continue;
      if (linkage.isActive || !map.has(linkage.contentTypeId)) map.set(linkage.contentTypeId, { entry, linkage });
    }
    return map;
  }, [linkageEntries, defaultLocale]);

  const filteredContentTypes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return contentTypes.filter((ct) => {
      if (q && !ct.name.toLowerCase().includes(q) && !ct.sys.id.toLowerCase().includes(q)) return false;
      if (syncFilter === 'all') return true;
      const active = !!linkageByContentType.get(ct.sys.id)?.linkage.isActive;
      return syncFilter === 'synced' ? active : !active;
    });
  }, [contentTypes, search, syncFilter, linkageByContentType]);

  const activeLinkages = useMemo(
    () => [...linkageByContentType.values()].map((x) => x.linkage).filter((l) => l.isActive),
    [linkageByContentType]
  );

  const selectedContentType = contentTypes.find((ct) => ct.sys.id === selectedContentTypeId);
  const existing = selectedContentTypeId ? linkageByContentType.get(selectedContentTypeId) : undefined;
  const existingActive = !!existing?.linkage.isActive;

  const selectContentType = (ct: ContentTypeProps | null) => {
    setSelectedContentTypeId(ct?.sys.id ?? null);
    setAutoPickNote(null);
    setDraft(ct ? draftFrom(ct, defaultLocale, spaceNameKey(sdk.ids.space), sdk.locales.available, linkageByContentType.get(ct.sys.id)?.linkage) : null);
    setPhases([]);
    setActionError(null);
    setPipelineSteps(null);
  };

  const eligibleFields = useMemo(
    () => ((selectedContentType?.fields ?? []) as ContentTypeField[]).filter(isEligibleField),
    [selectedContentType]
  );
  const ineligibleFields = useMemo(
    () => ((selectedContentType?.fields ?? []) as ContentTypeField[]).filter((f) => !f.disabled && !f.omitted && !isEligibleField(f)),
    [selectedContentType]
  );

  // Fields that were synced before and are now unchecked: Salesforce keeps them on the schema
  // (attributes can't be removed once a Point uses it); they just stop receiving values.
  const droppedFieldIds = useMemo(() => {
    if (!existing?.linkage.fieldIds.length || !draft) return [];
    const now = new Set(draft.fieldIds);
    return existing.linkage.fieldIds.filter((id) => !now.has(id));
  }, [existing, draft]);

  // Manual needs picked records: start with the most recently updated published ones that fit the
  // Point (25 decisions / locales). Once per content type per visit, and only while none are picked.
  const autoPickCount = draft ? Math.floor(MAX_POINT_DECISIONS / Math.max(1, draft.localeCodes.length)) : 0;
  const needsAutoPick = !!draft?.syncManual && draft.manualEntryIds.length === 0 && !!selectedContentTypeId && !autoPicked.current.has(selectedContentTypeId);
  useEffect(() => {
    if (!needsAutoPick || !selectedContentTypeId) return;
    autoPicked.current.add(selectedContentTypeId);
    const ctId = selectedContentTypeId;
    cma.entry
      .getMany({
        query: {
          content_type: ctId,
          limit: autoPickCount,
          order: '-sys.updatedAt',
          'sys.publishedAt[exists]': true,
          'sys.archivedAt[exists]': false,
        },
      })
      .then((r) => {
        const picked = r.items.map((e) => e.sys.id);
        setDraft((d) => (d && d.manualEntryIds.length === 0 && selectedContentTypeIdRef.current === ctId ? { ...d, manualEntryIds: picked } : d));
        setAutoPickNote(
          picked.length
            ? `Picked the ${picked.length} most recently updated of ${r.total} published record(s). Adjust below.`
            : 'No published records yet.'
        );
      })
      .catch(() => undefined);
  }, [cma, needsAutoPick, selectedContentTypeId, autoPickCount]);

  // Manual decisions this sync would put on its Point (records x locales).
  const manualDecisionCount = draft?.syncManual ? draft.manualEntryIds.length * draft.localeCodes.length : null;

  const validation = useMemo(() => {
    if (!draft) return null;
    if (!draft.syncManual && !draft.syncRecommendations) return 'Choose at least one sync mode.';
    if (!draft.fieldIds.length) return 'Select at least one field.';
    if (needsMigration) return 'This space needs migrations/04-linkage-drop-target-org.js before syncs can be saved.';
    if (draft.syncManual && !draft.manualEntryIds.length) return 'Pick at least one Manual record.';
    if (draft.syncManual && !draft.localeCodes.length) return 'Select at least one locale for Manual content.';
    if (draft.syncRecommendations && draft.recordScope === 'selected' && !draft.selectedEntryIds.length) {
      return 'Select at least one Recommendations record, or sync all published.';
    }
    if (manualDecisionCount !== null && manualDecisionCount > MAX_POINT_DECISIONS) {
      return (
        `Manual would make ${manualDecisionCount} decisions (records × locales); a Personalization Point holds ${MAX_POINT_DECISIONS}. ` +
        'Pick fewer records or locales, or use Recommendations: it serves every record and locale from one Point.'
      );
    }
    if (!API_NAME.test(draft.schemaName)) return 'Content schema name must be an API name (letters, digits, underscores).';
    if (draft.syncManual && !API_NAME.test(draft.pointName)) return 'Personalization Point name must be an API name.';
    if (draft.syncRecommendations && !/^[A-Za-z][A-Za-z0-9_]*$/.test(draft.ingestObjectName)) {
      return 'Ingestion schema object name must be an API name.';
    }
    if (!!draft.zoneName.trim() !== !!draft.zoneSelector.trim()) return 'Set both the zone name and CSS selector, or neither.';
    return null;
  }, [draft, manualDecisionCount, needsMigration]);

  const patch = (p: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...p } : d));
  // Save & sync progress: one row per phase (InstallProgress). `startPhases` resets the stepper.
  const startPhases = (list: Omit<Phase, 'state'>[]) => setPhases(list.map((p) => ({ ...p, state: 'waiting' })));
  const setPhase = (id: string, state: PhaseState, detail?: string) =>
    setPhases((prev) => prev.map((p) => (p.id === id ? { ...p, state, detail } : p)));
  // Runs one phase: running -> done (with the result line) or error (and rethrows to stop the flow).
  const phase = async <T,>(id: string, work: () => Promise<T>, done: (r: T) => string | undefined) => {
    setPhase(id, 'running');
    try {
      const r = await work();
      setPhase(id, 'done', done(r));
      return r;
    } catch (e) {
      setPhase(id, 'error', e instanceof Error ? e.message : String(e));
      throw e;
    }
  };

  const saveLinkage = async (d: Draft, isActive: boolean): Promise<string> => {
    if (!selectedContentTypeId) throw new Error('No content type selected.');
    const fields = linkageFields(selectedContentTypeId, d, isActive);
    if (existing) {
      // Keep app-written bookkeeping (schemaId, pointId, status, lastSyncedAt...) intact.
      const latest = await cma.entry.get({ entryId: existing.entry.sys.id });
      const saved = await cma.entry.update({ entryId: latest.sys.id }, { ...latest, fields: { ...latest.fields, ...fields } });
      await cma.entry.publish({ entryId: saved.sys.id }, saved);
      return saved.sys.id;
    }
    const created = await cma.entry.create({ contentTypeId: LINKAGE_CONTENT_TYPE }, { fields });
    await cma.entry.publish({ entryId: created.sys.id }, created);
    return created.sys.id;
  };

  const backfillSummary = (res: any) => {
    const parts: string[] = [];
    if (res.manual) parts.push(`Manual: ${res.manualRecords} record(s), ${res.manual.upserted} decision(s) upserted, ${res.manual.retired} retired`);
    if (res.recommendations) parts.push(`Recommendations: ${res.recRecords} record(s), ${res.recommendations.pushed} ingest row(s) pushed`);
    return parts.length ? `${parts.join('; ')}.` : 'Nothing to sync.';
  };

  // Backfill is paged (the Worker's subrequest cap): Manual first, then Recommendations a page at a
  // time. Keep calling with the returned cursor and add the rounds up.
  const backfillUntilDone = async (linkageEntryId: string) => {
    const total = { manualRecords: 0, recRecords: 0, manual: undefined as any, recommendations: undefined as any };
    let cursor: string | undefined;
    for (let round = 1; round <= MAX_BACKFILL_ROUNDS; round++) {
      const res: any = await callAppAction(cma, ids!, 'backfillContentType', { linkageEntryId, cursor });
      if (res.round === 'manual') total.manualRecords += res.totalEntries ?? 0;
      else total.recRecords += res.totalEntries ?? 0;
      if (res.manual) total.manual = res.manual;
      if (res.recommendations) {
        total.recommendations = {
          pushed: (total.recommendations?.pushed ?? 0) + res.recommendations.pushed,
          deleted: (total.recommendations?.deleted ?? 0) + res.recommendations.deleted,
        };
      }
      if (res.more) setPhase('sync', 'running', `${total.manualRecords + total.recRecords} record(s) so far…`);
      if (!res.more) return total;
      cursor = res.cursor;
    }
    throw new Error(`Backfill still going after ${MAX_BACKFILL_ROUNDS} rounds; run Sync again to continue.`);
  };
  const runBackfill = (linkageEntryId: string) => phase('sync', () => backfillUntilDone(linkageEntryId), backfillSummary);

  // Provision stops at its time budget (`more`) so it never hits the Function timeout; keep calling
  // until it's through. A timeout that still slips through is treated the same: every step is
  // idempotent, so the next round resumes. Capped so a step that can never finish doesn't loop.
  // Each round also stops at a request budget (the Worker's subrequest cap) and returns the step
  // it reached as `resumeFrom`; the status walk is paged the same way.
  const provisionUntilDone = async (linkageEntryId: string, operation: 'status' | 'provision' = 'provision') => {
    let res: any = null;
    let resumeFrom: string | undefined;
    for (let round = 1; round <= MAX_PROVISION_ROUNDS; round++) {
      setPipelineRound(round);
      try {
        res = await callAppAction(cma, ids!, 'provisionRecommendations', { linkageEntryId, operation, resumeFrom });
        resumeFrom = res.resumeFrom;
      } catch (e) {
        if (!/\(timeout\)/i.test(e instanceof Error ? e.message : String(e)) || round === MAX_PROVISION_ROUNDS) throw e;
        continue;
      }
      setPipelineSteps(res.steps);
      if (res.web) setWeb(res.web);
      if (!res.more) return res;
    }
    return res;
  };
  const pipelineSummary = (res: any) =>
    res?.ready
      ? 'Ready.'
      : res?.more
      ? `Still going after ${MAX_PROVISION_ROUNDS} rounds. Click "Finish setup" to continue.`
      : 'Some steps are waiting on Salesforce. Click "Finish setup" in a minute; rows are pushed anyway.';

  const handleSaveAndSync = async () => {
    if (!draft || validation || !ids) return;
    setBusy(true);
    setActionError(null);
    startPhases([
      { id: 'save', label: 'Save sync configuration' },
      { id: 'schema', label: `Content schema ${draft.schemaName}` },
      ...(draft.syncRecommendations ? [{ id: 'pipeline', label: 'Recommendations pipeline' }] : []),
      { id: 'sync', label: 'Sync published entries' },
    ]);
    setPipelineSteps(null);
    try {
      const linkageEntryId = await phase('save', () => saveLinkage(draft, true), () => undefined);
      await phase(
        'schema',
        () => callAppAction(cma, ids, 'createContentSchema', { linkageEntryId }),
        (schema) =>
          schema.created
            ? `Created with ${schema.added.length} attribute(s).`
            : `${schema.added.length} attribute(s) added${
                schema.retained.length ? `; kept ${schema.retained.join(', ')} (Salesforce won't remove attributes)` : ''
              }.`
      );
      if (draft.syncRecommendations) await phase('pipeline', () => provisionUntilDone(linkageEntryId), pipelineSummary);
      await runBackfill(linkageEntryId);
      await loadAll();
    } catch {
      // The failed phase shows the error.
      await loadAll();
    } finally {
      setBusy(false);
    }
  };

  const handleResync = async () => {
    if (!existing || !ids) return;
    setBusy(true);
    setActionError(null);
    startPhases([{ id: 'sync', label: 'Sync published entries' }]);
    try {
      await runBackfill(existing.entry.sys.id);
      await loadAll();
    } catch {
      // Shown on the phase.
    } finally {
      setBusy(false);
    }
  };

  const handleUnlink = async () => {
    if (!existing || !draft) return;
    setBusy(true);
    setActionError(null);
    startPhases([{ id: 'stop', label: 'Stop sync' }]);
    try {
      await phase(
        'stop',
        () => saveLinkage(draft, false),
        () => 'Content already in Salesforce is left as-is (decisions stay Live, ingest rows stay in the DLO).'
      );
      await loadAll();
    } catch {
      // Shown on the phase.
    } finally {
      setBusy(false);
    }
  };

  const runPipeline = async (operation: 'status' | 'provision') => {
    if (!existing || !ids) return;
    setBusy(true);
    setActionError(null);
    try {
      if (operation === 'provision') {
        startPhases([{ id: 'pipeline', label: 'Recommendations pipeline' }]);
        await phase('pipeline', () => provisionUntilDone(existing.entry.sys.id), pipelineSummary);
      } else {
        await provisionUntilDone(existing.entry.sys.id, 'status');
      }
    } catch (e) {
      if (operation === 'status') setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // Read-only, so it leaves `busy` alone; the panel shows its own spinner.
  const runTest = async (locale: string, individualId: string): Promise<TestResult | null> => {
    if (!existing || !ids) return null;
    setActionError(null);
    try {
      const res = await callAppAction(cma, ids, 'provisionRecommendations', {
        linkageEntryId: existing.entry.sys.id,
        operation: 'test',
        locale: sfLocale(locale),
        ...(individualId.trim() ? { individualId: individualId.trim() } : {}),
      });
      return res.test as TestResult;
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
      return null;
    }
  };

  const handleDownloadYaml = () => {
    if (!selectedContentType || !draft) return;
    const fields = deriveSyncFields(selectedContentType as unknown as ContentTypeLike, draft.fieldIds);
    const names = recommendationNames(selectedContentType.sys.id, { ingestObjectName: draft.ingestObjectName, nameKey: draft.nameKey });
    download(
      `${draft.ingestObjectName}.yaml`,
      buildIngestOpenApiYaml({ root: names.root.objectName, localization: names.localization.objectName }, fields)
    );
  };

  // Site snippets for what is saved and active. Same field lists the schemas are built from.
  const embeds = useMemo(() => {
    if (!selectedContentType || !draft || !existingActive || !existing) return null;
    const ctId = selectedContentType.sys.id;
    const fields = deriveSyncFields(selectedContentType as unknown as ContentTypeLike, existing.linkage.fieldIds);
    const zoneSelector = draft.zoneSelector.trim() || undefined;
    const defaultSfLocale = sfLocale(defaultLocale);
    const out: { id: EmbedMode; label: string; browser: string; server: string }[] = [];
    if (existing.linkage.syncManual) {
      out.push({
        id: 'manual',
        label: 'Manual content',
        ...buildRecommendationsEmbed({
          mode: 'manual',
          contentTypeId: ctId,
          pointName: existing.linkage.pointName,
          defaultLocale: defaultSfLocale,
          fieldNames: [...MANUAL_FIXED_ATTRIBUTES.map((a) => a.name), ...fields.map((f) => f.attributeName)],
          zoneSelector,
        }),
      });
    }
    if (existing.linkage.syncRecommendations) {
      out.push({
        id: 'recommendations',
        label: 'Recommendations',
        ...buildRecommendationsEmbed({
          contentTypeId: ctId,
          pointName: recommendationNames(ctId, existing.linkage).pointName,
          defaultLocale: defaultSfLocale,
          fieldNames: ingestFieldSpecs(fields, 'root').map((f) => dmoFieldName(f.name)),
          zoneSelector,
        }),
      });
    }
    return out;
  }, [selectedContentType, draft, existing, existingActive, defaultLocale]);

  const embedTab = embeds?.some((e) => e.id === snippetTab) ? snippetTab : embeds?.[0]?.id;

  if (loading) {
    return (
      <Box padding="spacingXl">
        <Spinner size="large" />
      </Box>
    );
  }

  return (
    <Box padding="spacingXl" style={{ paddingBottom: 88 }}>
      <Box marginBottom="spacingM">
        <Heading marginBottom="spacingXs">Salesforce Personalization Sync</Heading>
        <Paragraph fontColor="gray600" marginBottom="none">
          Pick a content type, choose how it reaches Salesforce, and save. After that, every publish, unpublish or delete syncs on its own.
        </Paragraph>
      </Box>

      {error && (
        <Box marginBottom="spacingM">
          <Note variant="negative">{error}</Note>
        </Box>
      )}

      <Grid columns="minmax(260px, 1fr) 2fr" columnGap="spacingL">
        <Box>
          <Flex gap="spacingXs" marginBottom="spacingXs">
            <TextInput placeholder="Search content types..." value={search} onChange={(e) => setSearch(e.target.value)} />
            <Select value={syncFilter} onChange={(e) => setSyncFilter(e.target.value as typeof syncFilter)}>
              <Select.Option value="all">All</Select.Option>
              <Select.Option value="synced">Synced</Select.Option>
              <Select.Option value="unsynced">Not synced</Select.Option>
            </Select>
          </Flex>
          <Box style={{ maxHeight: 'calc(100vh - 260px)', overflow: 'auto', border: '1px solid #e5ebed', borderRadius: 6 }}>
            <Table>
              <Table.Body>
                {filteredContentTypes.map((ct) => {
                  const l = linkageByContentType.get(ct.sys.id)?.linkage;
                  const isSelected = selectedContentTypeId === ct.sys.id;
                  return (
                    <Table.Row
                      key={ct.sys.id}
                      onClick={() => !busy && selectContentType(isSelected ? null : ct)}
                      style={{ cursor: 'pointer', background: isSelected ? '#e8f5ff' : undefined }}
                    >
                      <Table.Cell>
                        <Flex justifyContent="space-between" alignItems="center" gap="spacingXs">
                          <Text fontWeight={l?.isActive ? 'fontWeightDemiBold' : undefined}>{ct.name}</Text>
                          <Flex gap="spacing2Xs">
                            {l?.isActive && l.syncManual && <Badge variant="positive">Manual</Badge>}
                            {l?.isActive && l.syncRecommendations && <Badge variant="positive">Recs</Badge>}
                            {l?.isActive && l.status === 'error' && <Badge variant="negative">Error</Badge>}
                          </Flex>
                        </Flex>
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </Box>
          <Box marginTop="spacingM">
            <Accordion>
              <Accordion.Item title="Website tracking (all content types)">
                <TrackingPanel
                  cma={cma}
                  spaceId={sdk.ids.space}
                  environmentId={sdk.ids.environment}
                  defaultLocale={defaultLocale}
                  activeLinkages={activeLinkages}
                  web={web}
                />
              </Accordion.Item>
            </Accordion>
          </Box>
        </Box>

        <Box>
          {!selectedContentType || !draft ? (
            <Note variant="neutral">Select a content type to set up its sync.</Note>
          ) : (
            <>
              <Flex justifyContent="space-between" alignItems="baseline" marginBottom="spacingS">
                <Heading as="h2" marginBottom="none">
                  {selectedContentType.name}
                </Heading>
                <Text fontColor="gray600">
                  {!existingActive
                    ? 'Not synced'
                    : existing?.linkage.lastSyncedAt
                    ? `Last synced ${new Date(existing.linkage.lastSyncedAt).toLocaleString()}`
                    : 'Not synced yet'}
                </Text>
              </Flex>

              {existingActive && existing?.linkage.status === 'error' && existing.linkage.lastError && (
                <Box marginBottom="spacingS">
                  <Note variant="negative" title="Last sync failed">
                    {existing.linkage.lastError}
                  </Note>
                </Box>
              )}

              <Card marginBottom="spacingM">
                <Heading as="h3">Send to Salesforce as</Heading>
                <Grid columns="1fr 1fr" columnGap="spacingM">
                  <Box padding="spacingS" style={{ border: '1px solid #e5ebed', borderRadius: 6 }}>
                    <Checkbox
                      id="mode-manual"
                      isChecked={draft.syncManual}
                      isDisabled={busy}
                      onChange={() => patch({ syncManual: !draft.syncManual })}
                      helpText="Each entry becomes a decision on a Personalization Point; you set the targeting in Salesforce. Live as soon as you publish."
                    >
                      Manual content
                    </Checkbox>
                  </Box>
                  <Box padding="spacingS" style={{ border: '1px solid #e5ebed', borderRadius: 6 }}>
                    <Checkbox
                      id="mode-recs"
                      isChecked={draft.syncRecommendations}
                      isDisabled={busy}
                      onChange={() => patch({ syncRecommendations: !draft.syncRecommendations })}
                      helpText="Entries become a Data Cloud catalog that a Recommender ranks. Setup (DMOs, Calculated Insight, Data Graph, Recommender, Point) is automatic."
                    >
                      Recommendations
                    </Checkbox>
                    {draft.syncRecommendations && (
                      <Flex gap="spacingM" marginTop="spacingS" style={{ paddingLeft: 28 }}>
                        <Radio
                          id="rank-newest"
                          name="ranking"
                          value="newest"
                          isChecked={draft.rankingStrategy === 'newest'}
                          isDisabled={busy}
                          onChange={() => patch({ rankingStrategy: 'newest' })}
                        >
                          Newest first
                        </Radio>
                        <Tooltip content="Ranks by website views and clicks. Needs the Web connector name in the app configuration and the tracking script on the site.">
                          <Radio
                            id="rank-engaged"
                            name="ranking"
                            value="mostEngaged"
                            isChecked={draft.rankingStrategy === 'mostEngaged'}
                            isDisabled={busy}
                            onChange={() => patch({ rankingStrategy: 'mostEngaged' })}
                          >
                            Most engaged
                          </Radio>
                        </Tooltip>
                      </Flex>
                    )}
                  </Box>
                </Grid>

                {draft.syncManual && (
                  <Box marginTop="spacingM">
                    <Text fontWeight="fontWeightMedium">Manual records</Text>
                    <Text as="p" fontColor="gray600" fontSize="fontSizeS" marginBottom="spacingXs">
                      {autoPickNote ?? 'Each picked record becomes a targeted decision on the Point.'}
                    </Text>
                    <RecordPicker
                      contentType={selectedContentType}
                      defaultLocale={defaultLocale}
                      selectedIds={draft.manualEntryIds}
                      onChange={(manualEntryIds) => patch({ manualEntryIds })}
                      isDisabled={busy}
                    />
                    <Box marginTop="spacingS">
                      <LocalePicker
                        label="Manual locales"
                        locales={spaceLocales}
                        defaultLocale={defaultLocale}
                        selected={draft.localeCodes}
                        onChange={(localeCodes) => patch({ localeCodes })}
                        isDisabled={busy}
                      />
                    </Box>
                    <Text as="p" fontColor="gray600" fontSize="fontSizeS" marginTop="spacing2Xs">
                      {draft.manualEntryIds.length} record(s) × {draft.localeCodes.length} locale(s) = {manualDecisionCount} of{' '}
                      {MAX_POINT_DECISIONS} decisions
                      {existing?.linkage.pointId ? ', plus any retired (Draft) decisions already on the Point' : ''}. More than that? Use
                      Recommendations.
                    </Text>
                  </Box>
                )}

                {draft.syncRecommendations && (
                  <Box marginTop="spacingM">
                    <Flex gap="spacingL" alignItems="center">
                      <Text fontWeight="fontWeightMedium">Recommendations records</Text>
                      <Radio
                        id="scope-all"
                        name="record-scope"
                        value="all"
                        isChecked={draft.recordScope === 'all'}
                        isDisabled={busy}
                        onChange={() => patch({ recordScope: 'all' })}
                      >
                        All published
                      </Radio>
                      <Radio
                        id="scope-selected"
                        name="record-scope"
                        value="selected"
                        isChecked={draft.recordScope === 'selected'}
                        isDisabled={busy}
                        onChange={() => patch({ recordScope: 'selected' })}
                      >
                        Only selected
                      </Radio>
                    </Flex>
                    {draft.recordScope === 'selected' && (
                      <Box marginTop="spacingS">
                        <RecordPicker
                          contentType={selectedContentType}
                          defaultLocale={defaultLocale}
                          selectedIds={draft.selectedEntryIds}
                          onChange={(selectedEntryIds) => patch({ selectedEntryIds })}
                          isDisabled={busy}
                        />
                      </Box>
                    )}
                    <Box marginTop="spacingS">
                      <LocalePicker
                        label="Localizations"
                        allowAll
                        locales={spaceLocales.filter((l) => l.code !== defaultLocale)}
                        defaultLocale={defaultLocale}
                        selected={draft.localizationLocaleCodes}
                        onChange={(localizationLocaleCodes) => patch({ localizationLocaleCodes })}
                        // The default locale always gets its row, so [default] means "no other localizations".
                        noneValue={[defaultLocale]}
                        isDisabled={busy}
                      />
                    </Box>
                    <Text as="p" fontColor="gray600" fontSize="fontSizeS" marginTop="spacing2Xs">
                      Every record is sent in {sdk.locales.names[defaultLocale] ?? defaultLocale} (the root row), plus a localization row for
                      each locale ticked here that has its own translation.
                    </Text>
                  </Box>
                )}

                <Box marginTop="spacingM">
                  <Accordion>
                    <Accordion.Item title={`Fields: ${draft.fieldIds.length} of ${eligibleFields.length} selected`}>
                      <Flex gap="spacingXs" marginBottom="spacingXs">
                        <Button
                          size="small"
                          variant="transparent"
                          isDisabled={busy}
                          onClick={() => patch({ fieldIds: eligibleFields.map((f) => f.id) })}
                        >
                          Select all
                        </Button>
                        <Button size="small" variant="transparent" isDisabled={busy} onClick={() => patch({ fieldIds: [] })}>
                          Clear
                        </Button>
                      </Flex>
                      <Grid columns="1fr 1fr" rowGap="spacing2Xs" columnGap="spacingM">
                        {eligibleFields.map((f) => {
                          const checked = draft.fieldIds.includes(f.id);
                          return (
                            <Checkbox
                              key={f.id}
                              id={`field-${f.id}`}
                              isChecked={checked}
                              isDisabled={busy}
                              onChange={() =>
                                patch({ fieldIds: checked ? draft.fieldIds.filter((x) => x !== f.id) : [...draft.fieldIds, f.id] })
                              }
                            >
                              {f.name} <Text fontColor="gray500">{fieldKind(f)}</Text>
                            </Checkbox>
                          );
                        })}
                      </Grid>
                      {ineligibleFields.length > 0 && (
                        <Text fontColor="gray600" as="p" marginTop="spacingXs">
                          Not syncable: {ineligibleFields.map((f) => f.name).join(', ')} (references, objects, locations).
                        </Text>
                      )}
                      {droppedFieldIds.length > 0 && draft.syncManual && (
                        <Box marginTop="spacingS">
                          <Note variant="warning">
                            Unchecked fields ({droppedFieldIds.join(', ')}) stay on the existing content schema, because Salesforce can't
                            remove attributes a Point uses. They just stop receiving values.
                          </Note>
                        </Box>
                      )}
                    </Accordion.Item>

                    <Accordion.Item title="Advanced: Salesforce names, tracking zone">
                      <Grid columns="1fr 1fr" columnGap="spacingM">
                        <FormControl>
                          <FormControl.Label>Content schema</FormControl.Label>
                          <TextInput
                            value={draft.schemaName}
                            isDisabled={busy || !!existing?.linkage.schemaId}
                            onChange={(e) => patch({ schemaName: e.target.value })}
                          />
                          {existing?.linkage.schemaId && <FormControl.HelpText>Fixed once the schema exists.</FormControl.HelpText>}
                        </FormControl>
                        {draft.syncManual && (
                          <FormControl>
                            <FormControl.Label>Personalization Point (manual)</FormControl.Label>
                            <TextInput
                              value={draft.pointName}
                              isDisabled={busy || !!existing?.linkage.pointId}
                              onChange={(e) => patch({ pointName: e.target.value })}
                            />
                          </FormControl>
                        )}
                        {draft.syncRecommendations && (
                          <>
                            <FormControl>
                              <FormControl.Label>Ingestion object prefix</FormControl.Label>
                              <TextInput
                                value={draft.ingestObjectName}
                                isDisabled={busy}
                                onChange={(e) => patch({ ingestObjectName: e.target.value })}
                              />
                              <FormControl.HelpText>
                                {draft.ingestObjectName}Root and {draft.ingestObjectName}Localization.{' '}
                                <TextLink as="button" onClick={handleDownloadYaml}>
                                  Download YAML
                                </TextLink>
                              </FormControl.HelpText>
                            </FormControl>
                            <FormControl>
                              <FormControl.Label>Item Data Graph</FormControl.Label>
                              <TextInput
                                value={draft.dataGraphName}
                                placeholder="Default"
                                isDisabled={busy}
                                onChange={(e) => patch({ dataGraphName: e.target.value })}
                              />
                            </FormControl>
                            <FormControl>
                              <FormControl.Label>Recommender</FormControl.Label>
                              <TextInput
                                value={draft.recommenderName}
                                placeholder="Default"
                                isDisabled={busy}
                                onChange={(e) => patch({ recommenderName: e.target.value })}
                              />
                            </FormControl>
                          </>
                        )}
                        <FormControl>
                          <FormControl.Label>Tracking zone name</FormControl.Label>
                          <TextInput
                            value={draft.zoneName}
                            placeholder="home_hero"
                            isDisabled={busy}
                            onChange={(e) => patch({ zoneName: e.target.value })}
                          />
                        </FormControl>
                        <FormControl>
                          <FormControl.Label>Zone CSS selector</FormControl.Label>
                          <TextInput
                            value={draft.zoneSelector}
                            placeholder="#home-hero-zone"
                            isDisabled={busy}
                            onChange={(e) => patch({ zoneSelector: e.target.value })}
                          />
                          <FormControl.HelpText>Also where the site snippet renders.</FormControl.HelpText>
                        </FormControl>
                      </Grid>
                    </Accordion.Item>
                  </Accordion>
                </Box>
              </Card>

              {existingActive && existing?.linkage.syncRecommendations && (
                <Card marginBottom="spacingM">
                  <PipelinePanel
                    steps={pipelineSteps}
                    busy={busy}
                    onCheck={() => runPipeline('status')}
                    onProvision={() => runPipeline('provision')}
                  />
                </Card>
              )}

              {existingActive && existing && (existing.linkage.syncRecommendations || existing.linkage.syncManual) && (
                <Card marginBottom="spacingM">
                  <TestPanel
                    key={selectedContentTypeId}
                    locales={spaceLocales}
                    defaultLocale={defaultLocale}
                    busy={busy}
                    onTest={runTest}
                  />
                </Card>
              )}

              {embeds && embeds.length > 0 && embedTab && (
                <Card marginBottom="spacingM">
                  <Heading as="h3">Add it to your site</Heading>
                  <Paragraph fontColor="gray600">
                    Paste where the content should appear. The page must already run <code>SalesforceInteractions.init</code> (normally
                    in the sitemap); the snippet renders into {draft.zoneSelector.trim() || 'the element it adds'} and tags each item for
                    tracking.
                  </Paragraph>
                  <Tabs currentTab={embedTab} onTabChange={(id) => setSnippetTab(id as EmbedMode)}>
                    {embeds.length > 1 && (
                      <Tabs.List>
                        {embeds.map((e) => (
                          <Tabs.Tab key={e.id} panelId={e.id}>
                            {e.label}
                          </Tabs.Tab>
                        ))}
                      </Tabs.List>
                    )}
                    {embeds.map((e) => (
                      <Tabs.Panel key={e.id} id={e.id}>
                        <Box marginTop="spacingS">
                          <CodeBlock label="Browser (Salesforce Interactions SDK)" code={e.browser} />
                          <CodeBlock label="Server-side request" code={e.server} />
                        </Box>
                      </Tabs.Panel>
                    ))}
                  </Tabs>
                </Card>
              )}

              {phases.length > 0 && (
                <Box marginBottom="spacingS">
                  <InstallProgress phases={phases} pipelineSteps={pipelineSteps} pipelineRound={pipelineRound} />
                </Box>
              )}
              {actionError && (
                <Box marginBottom="spacingS">
                  <Note variant="negative">{actionError}</Note>
                </Box>
              )}
            </>
          )}
        </Box>
      </Grid>

      {selectedContentType && draft && (
        <Flex
          gap="spacingS"
          alignItems="center"
          style={{
            position: 'fixed',
            bottom: 0,
            left: 0,
            right: 0,
            background: '#fff',
            borderTop: '1px solid #e5ebed',
            padding: '16px 32px',
            zIndex: 10,
          }}
        >
          <Tooltip content={validation ?? 'Save, set up Salesforce, and sync every in-scope record.'}>
            <Button variant="primary" isDisabled={!!validation || busy || !ids} isLoading={busy} onClick={handleSaveAndSync}>
              {existingActive ? 'Save & sync' : 'Start sync'}
            </Button>
          </Tooltip>
          <Tooltip content="Re-send every in-scope published record with the saved settings.">
            <Button variant="secondary" isDisabled={!existingActive || busy} onClick={handleResync}>
              Re-sync now
            </Button>
          </Tooltip>
          <Tooltip content="Stop syncing this content type. Content already in Salesforce is left in place.">
            <Button variant="negative" isDisabled={!existingActive || busy} onClick={handleUnlink}>
              Stop sync
            </Button>
          </Tooltip>
          {validation && <Text fontColor="gray600">{validation}</Text>}
        </Flex>
      )}
    </Box>
  );
};

const CodeBlock = ({ label, code }: { label: string; code: string }) => (
  <Box marginBottom="spacingS">
    <Flex justifyContent="space-between" alignItems="center" marginBottom="spacing2Xs">
      <Text fontWeight="fontWeightMedium">{label}</Text>
      <CopyButton value={code} />
    </Flex>
    <Box as="pre" style={{ background: '#f7f9fa', padding: 8, fontSize: 12, overflow: 'auto', maxHeight: 260, margin: 0 }}>
      {code}
    </Box>
  </Box>
);

export default Page;
