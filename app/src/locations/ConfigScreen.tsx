import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfigAppSDK } from '@contentful/app-sdk';
import { useCMA, useSDK } from '@contentful/react-apps-toolkit';
import { Box, Flex, Form, FormControl, Heading, Note, Paragraph, TextInput } from '@contentful/f36-components';
import ConnectionTest from '../components/ConnectionTest';

// Read by ../../functions/lib/sfAuth.ts (readSfParams) — keep field ids in lockstep with it.
// The Functions read Contentful config through context.cma, so no space id / CDA token is needed.
export interface AppInstallationParameters {
  SF_INSTANCE_URL?: string;
  SF_CLIENT_ID?: string;
  SF_CLIENT_SECRET?: string;
  D360_INGEST_SOURCE_NAME?: string;
  D360_INGEST_CONNECTION_ID?: string;
  D360_DATASPACE?: string;
  PROFILE_DATA_GRAPH_NAME?: string;
  D360_WEB_CONNECTOR_NAME?: string;
}

const DEFAULTS: AppInstallationParameters = {
  D360_INGEST_SOURCE_NAME: 'Contentful',
  D360_DATASPACE: 'default',
  PROFILE_DATA_GRAPH_NAME: 'Real_Time_Individuals',
};

const SECRET_HELP = "Secret — can't be displayed once saved. Leave blank to keep the currently saved value.";

const ConfigScreen = () => {
  const [parameters, setParameters] = useState<AppInstallationParameters>(DEFAULTS);
  // What's on the installation now (secrets blank); the connection test runs against this.
  const [saved, setSaved] = useState<AppInstallationParameters>(DEFAULTS);
  const [installed, setInstalled] = useState(false);
  const sdk = useSDK<ConfigAppSDK>();
  const cma = useCMA();

  const onConfigure = useCallback(async () => {
    const currentState = await sdk.app.getCurrentState();
    // Secret-type params are write-only — getParameters() never returns their real value, so the
    // form renders them blank even when saved. Omit blanks so an untouched Secret keeps its value.
    // One installation = one Salesforce org: drop the retired per-sync org list if an old install still has it.
    const toSubmit = Object.fromEntries(
      Object.entries(parameters).filter(([key, value]) => key !== 'SF_ADDITIONAL_ORGS' && value !== '' && value !== undefined),
    );
    return {
      parameters: toSubmit,
      targetState: currentState,
    };
  }, [parameters, sdk]);

  useEffect(() => {
    sdk.app.onConfigure(() => onConfigure());
  }, [sdk, onConfigure]);

  // After a successful save the form is the saved state again (typed secrets are now stored).
  const paramsRef = useRef(parameters);
  paramsRef.current = parameters;
  useEffect(() => {
    sdk.app.onConfigurationCompleted((err) => {
      if (err) return;
      setInstalled(true);
      setSaved(paramsRef.current);
    });
  }, [sdk]);

  useEffect(() => {
    (async () => {
      const currentParameters = await sdk.app.getParameters<AppInstallationParameters>();
      if (currentParameters) {
        setParameters({ ...DEFAULTS, ...currentParameters });
        setSaved({ ...DEFAULTS, ...currentParameters });
      }
      setInstalled(await sdk.app.isInstalled());
      sdk.app.setReady();
    })();
  }, [sdk]);

  const set = (id: keyof AppInstallationParameters) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setParameters((p) => ({ ...p, [id]: e.target.value }));

  return (
    <Box padding="spacingXl" style={{ maxWidth: 640, margin: '0 auto' }}>
      <Heading>Salesforce Personalization Sync — Configuration</Heading>
      <Paragraph>
        Connection details the sync Functions use when a linked content type is published, unpublished or deleted, and when provisioning
        schemas and pipelines from this app's page. Values here are private to this app installation.
      </Paragraph>

      <Form>
        <Heading as="h3">Salesforce org</Heading>
        <FormControl isRequired>
          <FormControl.Label>Salesforce instance URL</FormControl.Label>
          <TextInput
            value={parameters.SF_INSTANCE_URL ?? ''}
            onChange={set('SF_INSTANCE_URL')}
            placeholder="https://YOUR_DOMAIN.my.salesforce.com"
          />
          <FormControl.HelpText>
            The core org's My Domain URL. Its host (and the Data Cloud tenant host) must also be in the app manifest's allowNetworks.
          </FormControl.HelpText>
        </FormControl>

        <FormControl isRequired>
          <FormControl.Label>Connected App client ID</FormControl.Label>
          <TextInput type="password" value={parameters.SF_CLIENT_ID ?? ''} onChange={set('SF_CLIENT_ID')} />
          <FormControl.HelpText>{SECRET_HELP}</FormControl.HelpText>
        </FormControl>

        <FormControl isRequired>
          <FormControl.Label>Connected App client secret</FormControl.Label>
          <TextInput type="password" value={parameters.SF_CLIENT_SECRET ?? ''} onChange={set('SF_CLIENT_SECRET')} />
          <FormControl.HelpText>
            {SECRET_HELP} The Connected App needs the client-credentials flow, Data Cloud scopes, and a run-as user with the Personalization
            permission set license.
          </FormControl.HelpText>
        </FormControl>

        <Heading as="h3">Data Cloud</Heading>
        <FormControl isRequired>
          <FormControl.Label>Ingestion API connector name</FormControl.Label>
          <TextInput value={parameters.D360_INGEST_SOURCE_NAME ?? ''} onChange={set('D360_INGEST_SOURCE_NAME')} />
          <FormControl.HelpText>
            The connector's label (not its developer name) — it's the {'{name}'} segment of /api/v1/ingest/sources/{'{name}'}/{'{object}'}.
            One connector, one schema per content type. Recommendations Provision creates it if no connector has this label.
          </FormControl.HelpText>
        </FormControl>

        <FormControl>
          <FormControl.Label>Ingestion API connection id</FormControl.Label>
          <TextInput value={parameters.D360_INGEST_CONNECTION_ID ?? ''} onChange={set('D360_INGEST_CONNECTION_ID')} placeholder="1WM..." />
          <FormControl.HelpText>Used to check which schemas are registered on the connector.</FormControl.HelpText>
        </FormControl>

        <FormControl>
          <FormControl.Label>Data space</FormControl.Label>
          <TextInput value={parameters.D360_DATASPACE ?? ''} onChange={set('D360_DATASPACE')} />
        </FormControl>

        <FormControl>
          <FormControl.Label>Profile Data Graph</FormControl.Label>
          <TextInput value={parameters.PROFILE_DATA_GRAPH_NAME ?? ''} onChange={set('PROFILE_DATA_GRAPH_NAME')} />
          <FormControl.HelpText>
            Used for new Personalization Points. A Point and its Recommender must share the same profile Data Graph.
          </FormControl.HelpText>
        </FormControl>

        <FormControl>
          <FormControl.Label>Website (Web connector) name</FormControl.Label>
          <TextInput
            value={parameters.D360_WEB_CONNECTOR_NAME ?? ''}
            onChange={set('D360_WEB_CONNECTOR_NAME')}
            placeholder="ContentfulWeb"
          />
          <FormControl.HelpText>
            For Most engaged ranking: the label of the site's Data Cloud Web connector (one site per connector). Use an existing connector's
            label to reuse it — provisioning only adds the catalog event fields it needs — or a new name to have it created.
          </FormControl.HelpText>
        </FormControl>
      </Form>

      <ConnectionTest
        cma={cma}
        ids={installed && sdk.ids.app ? { spaceId: sdk.ids.space, environmentId: sdk.ids.environment, appDefinitionId: sdk.ids.app } : null}
        unsaved={JSON.stringify(parameters) !== JSON.stringify(saved)}
      />

      <Flex marginTop="spacingM">
        <Note variant="primary">
          Save with the button in the top bar. Contentful calls back into this screen to persist these values on the app installation.
        </Note>
      </Flex>
    </Box>
  );
};

export default ConfigScreen;
