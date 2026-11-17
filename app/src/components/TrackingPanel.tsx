import { useCallback, useEffect, useState } from 'react';
import { Badge, Box, Button, Flex, FormControl, Note, Paragraph, Text, TextInput } from '@contentful/f36-components';
import type { EntryProps } from 'contentful-management';
import {
  buildTrackingConfig,
  buildTrackingScript,
  TRACKING_CONFIG_ENTRY_ID,
  TRACKING_CONTENT_TYPE,
  type TrackingConfig,
} from '../../functions/lib/tracking';
import type { Linkage } from '../../functions/lib/linkage';

type Props = {
  cma: any;
  spaceId: string;
  environmentId: string;
  defaultLocale: string;
  activeLinkages: Linkage[];
  // From the last most-engaged pipeline check; null until one has run this session.
  web: WebInfo | null;
};

export type WebInfo = { connectorLabel: string; beaconUrl: string | null; catalogSchemaReady: boolean };

// Website engagement tracking: a standalone script added once after the site's web connector
// beacon (no sitemap edit); the per-content-type config is published here as a Contentful entry
// it fetches. Publishing waits until the connector's catalog schema carries every field the
// script sends — Data Cloud drops fields it doesn't know.
const TrackingPanel = ({ cma, spaceId, environmentId, defaultLocale, activeLinkages, web }: Props) => {
  const [published, setPublished] = useState<TrackingConfig | null>(null);
  const [cdaToken, setCdaToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ variant: 'positive' | 'negative'; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const entry: EntryProps = await cma.entry.get({ entryId: TRACKING_CONFIG_ENTRY_ID });
      setPublished(entry.sys.publishedVersion ? (entry.fields.config?.[defaultLocale] as TrackingConfig) : null);
    } catch {
      setPublished(null);
    }
  }, [cma, defaultLocale]);

  useEffect(() => {
    load();
  }, [load]);

  const snippet = buildTrackingScript({ spaceId, environmentId, cdaToken: cdaToken.trim() || undefined });
  const schemaReady = !!web?.catalogSchemaReady;

  const handleCopy = async () => {
    await navigator.clipboard.writeText(snippet);
    setMessage({ variant: 'positive', text: "Script copied — add it once, after the web connector's beacon." });
  };

  const handlePublish = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const config = buildTrackingConfig(activeLinkages, published?.version ?? 0);
      const fields = {
        title: { [defaultLocale]: 'Salesforce Personalization tracking config' },
        config: { [defaultLocale]: config },
      };
      let entry: EntryProps;
      try {
        const latest: EntryProps = await cma.entry.get({ entryId: TRACKING_CONFIG_ENTRY_ID });
        entry = await cma.entry.update({ entryId: latest.sys.id }, { ...latest, fields });
      } catch (e: any) {
        if (!/not ?found|404/i.test(String(e?.message ?? e?.status))) throw e;
        entry = await cma.entry.createWithId({ contentTypeId: TRACKING_CONTENT_TYPE, entryId: TRACKING_CONFIG_ENTRY_ID }, { fields });
      }
      await cma.entry.publish({ entryId: entry.sys.id }, entry);
      setPublished(config);
      setMessage({ variant: 'positive', text: `Published tracking config v${config.version} (${config.items.length} content type(s)).` });
    } catch (e: any) {
      const text = String(e?.message ?? e);
      setMessage({
        variant: 'negative',
        text: /unknownContentType|personalizationTrackingConfig|content_type/i.test(text)
          ? 'The personalizationTrackingConfig content type is missing — run migrations/02-personalization-tracking-config.js first.'
          : text,
      });
    } finally {
      setBusy(false);
    }
  };

  // Stale when the published config doesn't match what the active linkages would generate now.
  const stale = !published || JSON.stringify(published.items) !== JSON.stringify(buildTrackingConfig(activeLinkages).items);

  return (
    <Box>
      <Flex justifyContent="flex-end" alignItems="center">
        {published ? (
          <Badge variant={stale ? 'warning' : 'positive'}>
            {stale ? `v${published.version} — out of date` : `v${published.version} published`}
          </Badge>
        ) : (
          <Badge variant="secondary">Not published</Badge>
        )}
      </Flex>
      <Paragraph fontColor="gray600">
        Sends view and click catalog events for synced content through the site's Salesforce Interactions SDK. Add the script once, after
        the web connector's beacon — the sitemap isn't touched. After that, adding a content type or zone only needs Publish tracking
        config. The site still owns consent: nothing is sent until the site calls <code>SalesforceInteractions.init</code> with an opt-in
        consent (normally in its sitemap).
      </Paragraph>
      {web ? (
        <Box marginBottom="spacingS">
          <Text fontColor="gray600">Web connector {web.connectorLabel} beacon:</Text>
          <Box as="pre" style={{ background: '#f7f9fa', padding: 8, fontSize: 12, overflow: 'auto' }}>
            {web.beaconUrl ? `<script src="${web.beaconUrl}"></script>` : 'Beacon not available yet'}
          </Box>
        </Box>
      ) : (
        <Note variant="neutral">
          Check or provision a Most engaged content type's pipeline to set up the web connector's catalog event schema. Publishing waits for
          it.
        </Note>
      )}
      <FormControl>
        <FormControl.Label>Content Delivery API token (optional)</FormControl.Label>
        <TextInput
          type="password"
          value={cdaToken}
          placeholder="Fills the token into the loader; not saved"
          onChange={(e) => setCdaToken(e.target.value)}
        />
      </FormControl>
      <Box as="pre" style={{ maxHeight: 180, overflow: 'auto', background: '#f7f9fa', padding: 8, fontSize: 12, whiteSpace: 'pre' }}>
        {snippet}
      </Box>
      <Flex gap="spacingXs" marginTop="spacingS" alignItems="center">
        <Button size="small" variant="secondary" onClick={handleCopy}>
          Copy tracking script
        </Button>
        <Button size="small" variant="primary" isLoading={busy} isDisabled={busy || !schemaReady} onClick={handlePublish}>
          Publish tracking config
        </Button>
        <Text fontColor="gray600">Entry {TRACKING_CONFIG_ENTRY_ID}</Text>
      </Flex>
      {message && (
        <Box marginTop="spacingS">
          <Note variant={message.variant}>{message.text}</Note>
        </Box>
      )}
    </Box>
  );
};

export default TrackingPanel;
