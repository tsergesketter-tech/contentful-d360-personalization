import { useState } from 'react';
import type { CMAClient } from '@contentful/app-sdk';
import { Badge, Box, Button, Flex, Heading, Note, Paragraph, Spinner, Text } from '@contentful/f36-components';
import tokens from '@contentful/f36-tokens';
import { callAppAction, type AppActionIds } from '../lib/appActions';
import type { Check, OrgCheck } from '../../functions/lib/connectionCheck';

type Props = {
  cma: CMAClient;
  // null until the app is installed: App Actions only run against an installation.
  ids: AppActionIds | null;
  // The form differs from what's saved; the test runs against the saved values.
  unsaved: boolean;
};

type Result = { allPassed: boolean; orgs: OrgCheck[]; elapsedMs: number };

const COLORS: Record<Check['state'], string> = {
  pass: tokens.green500,
  fail: tokens.red500,
  warn: tokens.orange500,
  skip: tokens.gray400,
};
const GLYPH: Record<Check['state'], string> = { pass: '✓', fail: '✕', warn: '!', skip: '–' };

const Dot = ({ state }: { state: Check['state'] }) => (
  <span
    aria-label={state}
    style={{
      flexShrink: 0,
      width: 18,
      height: 18,
      marginTop: 1,
      borderRadius: '50%',
      background: COLORS[state],
      color: tokens.colorWhite,
      fontSize: 11,
      fontWeight: 700,
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
    }}
  >
    {GLYPH[state]}
  </span>
);

const ConnectionTest = ({ cma, ids, unsaved }: Props) => {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    if (!ids) return;
    setRunning(true);
    setError(null);
    try {
      setResult(await callAppAction(cma, ids, 'testConnection', {}));
    } catch (e) {
      setResult(null);
      setError((e as Error).message);
    } finally {
      setRunning(false);
    }
  };

  return (
    <Box marginTop="spacingL" style={{ border: `1px solid ${tokens.gray200}`, borderRadius: tokens.borderRadiusMedium, padding: tokens.spacingM }}>
      <Flex justifyContent="space-between" alignItems="center" gap="spacingS">
        <Box>
          <Heading as="h3" marginBottom="none">
            Test connection
          </Heading>
          <Paragraph fontColor="gray600" marginTop="spacingXs" marginBottom="none">
            Requests a Salesforce token with the saved client credentials, exchanges it for a Data Cloud token, and checks the names above
            exist.
          </Paragraph>
        </Box>
        <Button variant="secondary" isLoading={running} isDisabled={!ids || running} onClick={run}>
          Test connection
        </Button>
      </Flex>

      {!ids && (
        <Note variant="neutral" style={{ marginTop: tokens.spacingS }}>
          Install the app first (top-bar button), then test. The test runs in the app's Functions, which need an installation.
        </Note>
      )}
      {ids && unsaved && (
        <Note variant="warning" style={{ marginTop: tokens.spacingS }}>
          You have unsaved changes. The test uses the saved configuration, so save first to test what's in the form.
        </Note>
      )}
      {error && (
        <Note variant="negative" style={{ marginTop: tokens.spacingS }}>
          {error}
        </Note>
      )}
      {running && !result && (
        <Flex gap="spacingXs" alignItems="center" marginTop="spacingS">
          <Spinner size="small" />
          <Text fontColor="gray600">Talking to Salesforce…</Text>
        </Flex>
      )}

      {result && (
        <Box marginTop="spacingM" style={{ opacity: running ? 0.5 : 1 }}>
          <Note variant={result.allPassed ? 'positive' : 'negative'}>
            {result.allPassed ? 'Connected.' : 'Connection failed. See the first ✕ below.'} Took {(result.elapsedMs / 1000).toFixed(1)} s.
          </Note>
          {result.orgs.map((o) => (
            <Box key={o.org} marginTop="spacingM">
              <Flex gap="spacingXs" alignItems="center" marginBottom="spacingXs">
                <Text fontWeight="fontWeightDemiBold">{o.org}</Text>
                {o.instanceUrl && <Text fontColor="gray500">{o.instanceUrl}</Text>}
                <Badge variant={o.ok ? 'positive' : 'negative'}>{o.ok ? 'OK' : 'Failed'}</Badge>
              </Flex>
              {o.checks.map((c) => (
                <Flex key={c.id} gap="spacingS" alignItems="flex-start" marginBottom="spacingXs">
                  <Dot state={c.state} />
                  <Box style={{ flex: 1, minWidth: 0 }}>
                    <Text fontWeight="fontWeightMedium">{c.label}</Text>
                    {c.ms !== undefined && <Text fontColor="gray500"> · {c.ms} ms</Text>}
                    {c.detail && (
                      <Text as="p" fontColor={c.state === 'fail' ? 'red600' : 'gray600'} fontSize="fontSizeS" style={{ wordBreak: 'break-word' }}>
                        {c.detail}
                      </Text>
                    )}
                    {c.hint && (
                      <Text as="p" fontColor="gray800" fontSize="fontSizeS">
                        → {c.hint}
                      </Text>
                    )}
                  </Box>
                </Flex>
              ))}
            </Box>
          ))}
        </Box>
      )}
    </Box>
  );
};

export default ConnectionTest;
