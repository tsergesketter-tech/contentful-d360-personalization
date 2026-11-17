import { useCallback, useEffect, useMemo, useState } from 'react';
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
  parseLinkage,
  recommendationNames,
  type Linkage,
  type RankingStrategy,
  type RecordScope,
} from '../../functions/lib/linkage';
import { callAppAction, type AppActionIds } from '../lib/appActions';
import RecordPicker from '../components/RecordPicker';
import PipelinePanel, { type PipelineStep } from '../components/PipelinePanel';
import TrackingPanel, { type WebInfo } from '../components/TrackingPanel';
import { MANUAL_FIXED_ATTRIBUTES, TRACKING_CONTENT_TYPE } from '../../functions/lib/tracking';
import { buildRecommendationsEmbed, type EmbedMode } from '../../functions/lib/embed';

// The content types backing this app's own config are never sync targets.
const ADMIN_CONTENT_TYPES = new Set([LINKAGE_CONTENT_TYPE, TRACKING_CONTENT_TYPE]);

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
  targetOrg: string;
  localeCodes: string[];
  zoneName: string;
  zoneSelector: string;
  dataGraphName: string;
  recommenderName: string;
};

function draftFrom(contentType: ContentTypeProps, linkage?: Linkage): Draft {
  const eligible = (contentType.fields as ContentTypeField[]).filter(isEligibleField).map((f) => f.id);
  const names = defaultNames(contentType.sys.id);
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
    targetOrg: linkage?.targetOrg ?? '',
    localeCodes: linkage?.localeCodes ?? [],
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
    // Cleared values must be written as blank, not skipped, or the old value would survive the merge.
    targetOrg: v(d.targetOrg.trim() || undefined),
    localeCodes: v(d.localeCodes),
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

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [contentTypes, setContentTypes] = useState<ContentTypeProps[]>([]);
  const [linkageEntries, setLinkageEntries] = useState<EntryProps[]>([]);
  const [search, setSearch] = useState('');
  const [syncFilter, setSyncFilter] = useState<'all' | 'synced' | 'unsynced'>('all');

  const [selectedContentTypeId, setSelectedContentTypeId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string[]>([]);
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
    setDraft(ct ? draftFrom(ct, linkageByContentType.get(ct.sys.id)?.linkage) : null);
    setProgress([]);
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

  const validation = useMemo(() => {
    if (!draft) return null;
    if (!draft.syncManual && !draft.syncRecommendations) return 'Choose at least one sync mode.';
    if (!draft.fieldIds.length) return 'Select at least one field.';
    if (draft.recordScope === 'selected' && !draft.selectedEntryIds.length) return 'Select at least one record, or sync all records.';
    if (!API_NAME.test(draft.schemaName)) return 'Content schema name must be an API name (letters, digits, underscores).';
    if (draft.syncManual && !API_NAME.test(draft.pointName)) return 'Personalization Point name must be an API name.';
    if (draft.syncRecommendations && !/^[A-Za-z][A-Za-z0-9_]*$/.test(draft.ingestObjectName)) {
      return 'Ingestion schema object name must be an API name.';
    }
    if (!!draft.zoneName.trim() !== !!draft.zoneSelector.trim()) return 'Set both the zone name and CSS selector, or neither.';
    return null;
  }, [draft]);

  const patch = (p: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...p } : d));
  const log = (line: string) => setProgress((prev) => [...prev, line]);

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

  const runBackfill = async (linkageEntryId: string) => {
    if (!ids) return;
    log('Syncing published records...');
    const res = await callAppAction(cma, ids, 'backfillContentType', { linkageEntryId });
    const parts = [`${res.totalEntries ?? 0} entr${res.totalEntries === 1 ? 'y' : 'ies'} in scope`];
    if (res.manual) parts.push(`${res.manual.upserted} decision(s) upserted, ${res.manual.retired} retired`);
    if (res.recommendations) parts.push(`${res.recommendations.pushed} ingest row(s) pushed`);
    log(`Synced: ${parts.join('; ')}.`);
  };

  const handleSaveAndSync = async () => {
    if (!draft || validation || !ids) return;
    setBusy(true);
    setActionError(null);
    setProgress([]);
    try {
      log('Saving sync configuration...');
      const linkageEntryId = await saveLinkage(draft, true);

      log(`Creating/updating content schema ${draft.schemaName}...`);
      const schema = await callAppAction(cma, ids, 'createContentSchema', { linkageEntryId });
      log(
        schema.created
          ? `Created content schema ${draft.schemaName} with ${schema.added.length} attribute(s).`
          : `Content schema ${draft.schemaName}: ${schema.added.length} attribute(s) added${
              schema.retained.length ? `; kept ${schema.retained.join(', ')} (Salesforce won't remove attributes)` : ''
            }.`
      );

      if (draft.syncRecommendations) {
        // Provision is idempotent: creates only what's missing, so it doubles as the status check.
        log('Setting up Recommendations (ingest schema, DLO/DMO, Calculated Insight, Data Graph, Recommender, Point)...');
        const pipeline = await callAppAction(cma, ids, 'provisionRecommendations', { linkageEntryId, operation: 'provision' });
        setPipelineSteps(pipeline.steps);
        if (pipeline.web) setWeb(pipeline.web);
        log(
          pipeline.ready
            ? 'Recommendations pipeline is ready.'
            : 'Some Recommendations steps are waiting on Salesforce. Click "Finish setup" in a minute; rows are pushed anyway.'
        );
      }

      await runBackfill(linkageEntryId);
      await loadAll();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
      await loadAll();
    } finally {
      setBusy(false);
    }
  };

  const handleResync = async () => {
    if (!existing || !ids) return;
    setBusy(true);
    setActionError(null);
    setProgress([]);
    try {
      await runBackfill(existing.entry.sys.id);
      await loadAll();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleUnlink = async () => {
    if (!existing || !draft) return;
    setBusy(true);
    setActionError(null);
    try {
      await saveLinkage(draft, false);
      setProgress(['Sync stopped. Content already in Salesforce is left as-is (decisions stay Live, ingest rows stay in the DLO).']);
      await loadAll();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const runPipeline = async (operation: 'status' | 'provision') => {
    if (!existing || !ids) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await callAppAction(cma, ids, 'provisionRecommendations', { linkageEntryId: existing.entry.sys.id, operation });
      setPipelineSteps(res.steps);
      if (res.web) setWeb(res.web);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadYaml = () => {
    if (!selectedContentType || !draft) return;
    const fields = deriveSyncFields(selectedContentType as unknown as ContentTypeLike, draft.fieldIds);
    const names = recommendationNames(selectedContentType.sys.id, { ingestObjectName: draft.ingestObjectName });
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

                <Box marginTop="spacingM">
                  <Flex gap="spacingL" alignItems="center">
                    <Text fontWeight="fontWeightMedium">Records</Text>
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
                </Box>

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

                    <Accordion.Item title="Advanced: Salesforce names, locales, tracking zone">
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
                        <FormControl>
                          <FormControl.Label>Target org</FormControl.Label>
                          <TextInput
                            value={draft.targetOrg}
                            placeholder="This installation's org"
                            isDisabled={busy}
                            onChange={(e) => patch({ targetOrg: e.target.value })}
                          />
                          <FormControl.HelpText>A key from the app's Additional orgs setting.</FormControl.HelpText>
                        </FormControl>
                        {draft.syncManual && (
                          <>
                            <FormControl>
                              <FormControl.Label>Personalization Point (manual)</FormControl.Label>
                              <TextInput
                                value={draft.pointName}
                                isDisabled={busy || !!existing?.linkage.pointId}
                                onChange={(e) => patch({ pointName: e.target.value })}
                              />
                            </FormControl>
                            <FormControl>
                              <FormControl.Label>Decision locales</FormControl.Label>
                              <TextInput
                                value={draft.localeCodes.join(', ')}
                                placeholder="All locales"
                                isDisabled={busy}
                                onChange={(e) =>
                                  patch({ localeCodes: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })
                                }
                              />
                            </FormControl>
                          </>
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

              {(progress.length > 0 || busy) && (
                <Box marginBottom="spacingS">
                  {progress.map((line, i) => (
                    <Flex key={i} gap="spacingXs" alignItems="center">
                      {busy && i === progress.length - 1 && <Spinner size="small" />}
                      <Text>{line}</Text>
                    </Flex>
                  ))}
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
