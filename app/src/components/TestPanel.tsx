import { useState } from 'react';
import { Badge, Box, Button, Flex, FormControl, Grid, Heading, Note, Paragraph, Select, Table, Text, TextInput } from '@contentful/f36-components';
import type { TestResult } from '../../functions/lib/testDecision';

type Props = {
  // Contentful locale codes; the request sends them Salesforce style (de-DE -> de_DE).
  locales: { code: string; name: string }[];
  defaultLocale: string;
  busy: boolean;
  onTest: (locale: string, individualId: string) => Promise<TestResult | null>;
};

// Ids and timestamps the Point returns alongside the content; kept out of the table, shown in raw JSON.
const HIDDEN = /^(EntryId|ItemType|LocalizationId|PublishedAt|CreatedAt|locale|Id|ssot__Id)(__c)?$/i;
const MAX_COLUMNS = 4;

const IMAGE_URL = /^https?:\/\/\S+\.(png|jpe?g|webp|gif|avif)(\?\S*)?$/i;
const isEmpty = (v: unknown) => v == null || v === '';

// Image first, then headline-like fields, then the rest in response order; skip columns empty everywhere.
const columnsOf = (items: Record<string, unknown>[]) => {
  const keys = [...new Set(items.flatMap((i) => Object.keys(i)))].filter(
    (k) => !HIDDEN.test(k) && items.some((i) => !isEmpty(i[k]))
  );
  const rank = (k: string) =>
    items.some((i) => typeof i[k] === 'string' && IMAGE_URL.test(i[k] as string)) ? 0 : /headline|title|name/i.test(k) ? 1 : 2;
  return keys
    .map((k, i) => ({ k, i }))
    .sort((a, b) => rank(a.k) - rank(b.k) || a.i - b.i)
    .map(({ k }) => k)
    .slice(0, MAX_COLUMNS);
};

const cell = (v: unknown) => {
  if (isEmpty(v)) return <Text fontColor="gray500">—</Text>;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  if (IMAGE_URL.test(s))
    return <img src={s} alt="" style={{ height: 40, borderRadius: 4, objectFit: 'cover' }} />;
  return <Text>{s.length > 90 ? `${s.slice(0, 90)}…` : s}</Text>;
};

// Requests the content type's Point(s) the way the site's server does and shows what comes back.
const TestPanel = ({ locales, defaultLocale, busy, onTest }: Props) => {
  const [locale, setLocale] = useState(defaultLocale);
  const [individualId, setIndividualId] = useState('');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<TestResult | null>(null);

  const run = async () => {
    setRunning(true);
    try {
      setResult(await onTest(locale, individualId));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Box>
      <Heading as="h3" marginBottom="none">
        Test decision
      </Heading>
      <Paragraph fontColor="gray600" marginTop="spacingXs">
        Requests this content type's Point from Salesforce the way your site's server would, and shows what it returns.
      </Paragraph>
      <Grid columns="1fr 2fr auto" columnGap="spacingS" alignItems="end">
        <FormControl marginBottom="none">
          <FormControl.Label>Locale</FormControl.Label>
          <Select value={locale} onChange={(e) => setLocale(e.target.value)}>
            {locales.map((l) => (
              <Select.Option key={l.code} value={l.code}>
                {l.name} ({l.code})
              </Select.Option>
            ))}
          </Select>
        </FormControl>
        <FormControl marginBottom="none">
          <FormControl.Label>Individual ID</FormControl.Label>
          <TextInput value={individualId} placeholder="Blank = a brand-new visitor" onChange={(e) => setIndividualId(e.target.value)} />
        </FormControl>
        <Button variant="primary" isLoading={running} isDisabled={busy || running} onClick={run}>
          Test
        </Button>
      </Grid>

      {result && (
        <Box marginTop="spacingM">
          <Text fontColor="gray600">
            Sent context {JSON.stringify(result.context)}. Salesforce answered in {result.elapsedMs} ms.
          </Text>
          {result.points.map((p) => {
            const cols = columnsOf(p.items);
            return (
              <Box key={p.pointName} marginTop="spacingS">
                <Flex gap="spacingXs" alignItems="center" marginBottom="spacingXs">
                  <Text fontWeight="fontWeightDemiBold">{p.pointName}</Text>
                  <Badge variant="secondary">{p.mode === 'manual' ? 'Manual content' : 'Recommendations'}</Badge>
                  <Badge variant={p.items.length ? 'positive' : 'warning'}>
                    {p.items.length} item{p.items.length === 1 ? '' : 's'}
                  </Badge>
                </Flex>
                {!p.found ? (
                  <Note variant="warning">Salesforce didn't return this Point. Check that it exists and is Active.</Note>
                ) : !p.items.length ? (
                  <Note variant="warning">
                    {p.mode === 'manual'
                      ? 'No decision matched. Check that a decision is Live and its targeting fits this visitor.'
                      : 'No items. New entries reach the Recommender on its own cycle (about 25 minutes), and the item Data Graph must include the ranking Calculated Insight.'}
                  </Note>
                ) : (
                  <Table>
                    <Table.Head>
                      <Table.Row>
                        <Table.Cell>#</Table.Cell>
                        {cols.map((c) => (
                          <Table.Cell key={c}>{c}</Table.Cell>
                        ))}
                      </Table.Row>
                    </Table.Head>
                    <Table.Body>
                      {p.items.map((item, i) => (
                        <Table.Row key={i}>
                          <Table.Cell>{i + 1}</Table.Cell>
                          {cols.map((c) => (
                            <Table.Cell key={c}>{cell(item[c])}</Table.Cell>
                          ))}
                        </Table.Row>
                      ))}
                    </Table.Body>
                  </Table>
                )}
                {p.items.length > 0 && (
                  <details style={{ marginTop: 8 }}>
                    <summary style={{ cursor: 'pointer' }}>
                      <Text fontColor="gray600">Raw response</Text>
                    </summary>
                    <pre style={{ fontSize: 12, maxHeight: 300, overflow: 'auto' }}>{JSON.stringify(p.items, null, 2)}</pre>
                  </details>
                )}
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
};

export default TestPanel;
