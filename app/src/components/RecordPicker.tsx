import { useCallback, useEffect, useState } from 'react';
import { useCMA } from '@contentful/react-apps-toolkit';
import { Badge, Box, Button, Checkbox, Flex, Spinner, Table, Text, TextInput } from '@contentful/f36-components';
import type { ContentTypeProps, EntryProps } from 'contentful-management';

const PAGE_SIZE = 100;

type Props = {
  contentType: ContentTypeProps;
  defaultLocale: string;
  selectedIds: string[];
  onChange: (ids: string[]) => void;
  isDisabled?: boolean;
};

function entryStatus(e: EntryProps): { label: string; variant: 'positive' | 'warning' | 'primary' } {
  if (e.sys.publishedVersion == null) return { label: 'Draft', variant: 'warning' };
  // version is bumped once by the publish itself, so published + untouched = publishedVersion + 1
  if (e.sys.version > e.sys.publishedVersion + 1) return { label: 'Changed', variant: 'primary' };
  return { label: 'Published', variant: 'positive' };
}

// Entry picker for the "selected records" scope. Only published entries actually sync; drafts
// are listed so they can be pre-selected and will sync on their first publish.
const RecordPicker = ({ contentType, defaultLocale, selectedIds, onChange, isDisabled }: Props) => {
  const cma = useCMA();
  const [entries, setEntries] = useState<EntryProps[]>([]);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (skip: number, q: string) => {
      setLoading(true);
      setError(null);
      try {
        const res = await cma.entry.getMany({
          query: {
            content_type: contentType.sys.id,
            limit: PAGE_SIZE,
            skip,
            order: '-sys.updatedAt',
            'sys.archivedAt[exists]': false,
            ...(q ? { query: q } : {}),
          },
        });
        setEntries((prev) => (skip === 0 ? res.items : [...prev, ...res.items]));
        setTotal(res.total);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Failed to load entries.');
      } finally {
        setLoading(false);
      }
    },
    [cma, contentType.sys.id]
  );

  useEffect(() => {
    const t = setTimeout(() => load(0, search.trim()), 250);
    return () => clearTimeout(t);
  }, [load, search]);

  const selected = new Set(selectedIds);
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange([...next]);
  };
  const allVisibleSelected = entries.length > 0 && entries.every((e) => selected.has(e.sys.id));
  const toggleVisible = () => {
    const next = new Set(selected);
    for (const e of entries) {
      if (allVisibleSelected) next.delete(e.sys.id);
      else next.add(e.sys.id);
    }
    onChange([...next]);
  };

  const titleOf = (e: EntryProps) => {
    const v = contentType.displayField ? e.fields?.[contentType.displayField] : undefined;
    return String(v?.[defaultLocale] ?? Object.values(v ?? {})[0] ?? 'Untitled');
  };

  return (
    <Box>
      <Flex gap="spacingXs" alignItems="center" marginBottom="spacingXs">
        <TextInput placeholder="Search entries..." value={search} onChange={(e) => setSearch(e.target.value)} />
        <Text fontColor="gray600" style={{ whiteSpace: 'nowrap' }}>
          {selected.size} selected
        </Text>
      </Flex>
      {error && <Text fontColor="red600">{error}</Text>}
      <Box style={{ maxHeight: 320, overflowY: 'auto' }}>
        <Table>
          <Table.Head>
            <Table.Row>
              <Table.Cell>
                <Checkbox
                  id="record-select-visible"
                  isChecked={allVisibleSelected}
                  isDisabled={isDisabled || entries.length === 0}
                  onChange={toggleVisible}
                  aria-label="Select all visible"
                />
              </Table.Cell>
              <Table.Cell>Entry</Table.Cell>
              <Table.Cell>Status</Table.Cell>
            </Table.Row>
          </Table.Head>
          <Table.Body>
            {entries.map((e) => {
              const status = entryStatus(e);
              return (
                <Table.Row key={e.sys.id}>
                  <Table.Cell>
                    <Checkbox
                      id={`record-${e.sys.id}`}
                      isChecked={selected.has(e.sys.id)}
                      isDisabled={isDisabled}
                      onChange={() => toggle(e.sys.id)}
                      aria-label={`Select ${titleOf(e)}`}
                    />
                  </Table.Cell>
                  <Table.Cell>
                    {titleOf(e)} <Text fontColor="gray600">{e.sys.id}</Text>
                  </Table.Cell>
                  <Table.Cell>
                    <Badge variant={status.variant}>{status.label}</Badge>
                  </Table.Cell>
                </Table.Row>
              );
            })}
          </Table.Body>
        </Table>
      </Box>
      <Flex gap="spacingS" alignItems="center" marginTop="spacingXs">
        {loading && <Spinner size="small" />}
        {!loading && entries.length < total && (
          <Button size="small" variant="transparent" onClick={() => load(entries.length, search.trim())}>
            Load more ({total - entries.length} remaining)
          </Button>
        )}
      </Flex>
    </Box>
  );
};

export default RecordPicker;
