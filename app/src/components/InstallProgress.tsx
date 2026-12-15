import { Badge, Box, Flex, Spinner, Text } from '@contentful/f36-components';
import tokens from '@contentful/f36-tokens';
import type { PipelineStep } from './PipelinePanel';

export type PhaseState = 'waiting' | 'running' | 'done' | 'error' | 'skipped';
export type Phase = { id: string; label: string; state: PhaseState; detail?: string };

type Props = {
  phases: Phase[];
  // The Recommendations pipeline as the latest Provision round saw it; drawn under the "pipeline" phase.
  pipelineSteps?: PipelineStep[] | null;
  pipelineRound?: number;
};

// Pipeline step ids (see provisionRecommendations.ts) grouped into the stages an admin recognises.
const STAGES: { label: string; match: (id: string) => boolean }[] = [
  { label: 'Connection', match: (id) => id === 'connection' },
  { label: 'Root table', match: (id) => id.endsWith(':root') },
  { label: 'Localization table', match: (id) => id.endsWith(':localization') || id === 'relationship' },
  { label: 'Engagement tracking', match: (id) => id === 'webConnector' || id === 'catalogSchema' || id.startsWith('engagement') },
  { label: 'Ranking + Data Graph', match: (id) => id === 'ci' || id === 'dataGraph' },
  { label: 'Recommender + Point', match: (id) => id === 'recommender' || id === 'schema' || id === 'point' },
];

const isDone = (s: PipelineStep) => s.state === 'done' || s.state === 'created';

const marker = (state: PhaseState) => {
  if (state === 'running') return <Spinner size="small" />;
  const style = { width: 20, height: 20, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 600 } as const;
  if (state === 'done') return <span style={{ ...style, background: tokens.green500, color: tokens.colorWhite }}>✓</span>;
  if (state === 'error') return <span style={{ ...style, background: tokens.red500, color: tokens.colorWhite }}>!</span>;
  return <span style={{ ...style, border: `2px solid ${tokens.gray300}` }} />;
};

const PipelineDetail = ({ steps, round, running }: { steps: PipelineStep[]; round?: number; running: boolean }) => {
  const done = steps.filter(isDone).length;
  const pct = steps.length ? Math.round((done / steps.length) * 100) : 0;
  const current = steps.find((s) => !isDone(s));
  const failed = steps.find((s) => s.state === 'error');
  return (
    <Box marginTop="spacingXs">
      <Flex alignItems="center" gap="spacingS">
        <div style={{ flex: 1, height: 6, borderRadius: 3, background: tokens.gray200, overflow: 'hidden' }}>
          <div
            style={{
              width: `${pct}%`,
              height: '100%',
              background: failed ? tokens.red500 : tokens.blue500,
              transition: 'width 400ms ease',
            }}
          />
        </div>
        <Text fontColor="gray600" fontSize="fontSizeS">
          {done} of {steps.length} steps{round && round > 1 ? ` · round ${round}` : ''}
        </Text>
      </Flex>
      <Flex gap="spacing2Xs" flexWrap="wrap" marginTop="spacingXs">
        {STAGES.map((stage) => {
          const own = steps.filter((s) => stage.match(s.id));
          if (!own.length) return null;
          const n = own.filter(isDone).length;
          const variant = own.some((s) => s.state === 'error')
            ? 'negative'
            : n === own.length
            ? 'positive'
            : own.includes(current!)
            ? 'primary'
            : 'secondary';
          return (
            <Badge key={stage.label} variant={variant}>
              {stage.label} {n}/{own.length}
            </Badge>
          );
        })}
      </Flex>
      {current && (running || current.state === 'error' || current.state === 'pending') && (
        <Text as="p" fontColor={current.state === 'error' ? 'red600' : 'gray600'} fontSize="fontSizeS" marginTop="spacingXs">
          {current.state === 'error' ? 'Stopped at' : running ? 'Working on' : 'Waiting on'}: {current.label}
          {current.detail ? ` — ${current.detail}` : ''}
        </Text>
      )}
    </Box>
  );
};

// Vertical stepper for Save & sync: one row per phase, the pipeline phase with its own progress bar.
const InstallProgress = ({ phases, pipelineSteps, pipelineRound }: Props) => (
  <Box style={{ border: `1px solid ${tokens.gray200}`, borderRadius: tokens.borderRadiusMedium, padding: tokens.spacingM }}>
    {phases.map((p, i) => (
      <Flex key={p.id} gap="spacingS" alignItems="flex-start" style={{ position: 'relative', paddingBottom: i < phases.length - 1 ? tokens.spacingM : 0 }}>
        {i < phases.length - 1 && (
          <div style={{ position: 'absolute', left: 9, top: 24, bottom: 4, width: 2, background: p.state === 'done' ? tokens.green500 : tokens.gray200 }} />
        )}
        <Box style={{ flexShrink: 0, width: 20, display: 'flex', justifyContent: 'center' }}>{marker(p.state)}</Box>
        <Box style={{ flex: 1, minWidth: 0 }}>
          <Text fontWeight={p.state === 'running' ? 'fontWeightDemiBold' : 'fontWeightMedium'} fontColor={p.state === 'waiting' || p.state === 'skipped' ? 'gray500' : 'gray900'}>
            {p.label}
            {p.state === 'skipped' ? ' (skipped)' : ''}
          </Text>
          {p.detail && (
            <Text as="p" fontColor={p.state === 'error' ? 'red600' : 'gray600'} fontSize="fontSizeS">
              {p.detail}
            </Text>
          )}
          {p.id === 'pipeline' && pipelineSteps && pipelineSteps.length > 0 && p.state !== 'waiting' && (
            <PipelineDetail steps={pipelineSteps} round={pipelineRound} running={p.state === 'running'} />
          )}
        </Box>
      </Flex>
    ))}
  </Box>
);

export default InstallProgress;
