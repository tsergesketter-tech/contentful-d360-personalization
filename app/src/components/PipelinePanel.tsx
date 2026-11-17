import { Badge, Box, Button, Flex, Heading, List, Paragraph, Text } from '@contentful/f36-components';

export type PipelineStep = { id: string; label: string; state: 'done' | 'missing' | 'pending' | 'created' | 'error'; detail?: string };

const BADGE: Record<PipelineStep['state'], 'positive' | 'warning' | 'negative' | 'secondary' | 'primary'> = {
  done: 'positive',
  created: 'positive',
  missing: 'warning',
  pending: 'primary',
  error: 'negative',
};

type Props = {
  steps: PipelineStep[] | null;
  busy: boolean;
  onCheck: () => void;
  onProvision: () => void;
};

// Recommendations pipeline checklist: per table (root, localization) ingest schema -> DLO -> data
// stream -> DMO + mapping; then relationship -> ranking CI -> item Data Graph -> Recommender ->
// content schema -> Point. Save provisions it; "pending" means a step is waiting on Salesforce
// (CI / recommender activation), so Finish setup runs Provision again.
const PipelinePanel = ({ steps, busy, onCheck, onProvision }: Props) => {
  const outstanding = steps?.filter((s) => s.state !== 'done' && s.state !== 'created') ?? [];
  const summary = !steps
    ? 'Not checked this session'
    : outstanding.length
    ? `${outstanding.length} of ${steps.length} steps outstanding`
    : `All ${steps.length} steps ready`;
  return (
    <Box>
      <Flex justifyContent="space-between" alignItems="center">
        <Heading as="h3" marginBottom="none">
          Recommendations pipeline
        </Heading>
        <Badge variant={!steps ? 'secondary' : outstanding.length ? 'warning' : 'positive'}>{summary}</Badge>
      </Flex>
      <Paragraph fontColor="gray600" marginTop="spacingXs">
        New and changed entries reach the DMOs in about 2–4 minutes; the Recommender picks them up on its own cycle (about 25 minutes).
      </Paragraph>
      {steps && (
        <List style={{ listStyle: 'none', paddingLeft: 0 }}>
          {(outstanding.length ? outstanding : steps).map((s) => (
            <List.Item key={s.id}>
              <Flex gap="spacingXs" alignItems="center" marginBottom="spacing2Xs">
                <Badge variant={BADGE[s.state]}>{s.state}</Badge>
                <Text>{s.label}</Text>
              </Flex>
              {s.detail && (
                <Text fontColor="gray600" as="p" marginBottom="spacingXs">
                  {s.detail}
                </Text>
              )}
            </List.Item>
          ))}
        </List>
      )}
      <Flex gap="spacingXs" marginTop="spacingS">
        <Button size="small" variant="secondary" isDisabled={busy} onClick={onCheck}>
          Check status
        </Button>
        {outstanding.length > 0 && (
          <Button size="small" variant="primary" isDisabled={busy} onClick={onProvision}>
            Finish setup
          </Button>
        )}
      </Flex>
    </Box>
  );
};

export default PipelinePanel;
