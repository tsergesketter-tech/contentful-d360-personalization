import { useEffect, useMemo, useState } from 'react';
import { Button, Flex, Note, Select, Text } from '@contentful/f36-components';
import type { FieldAppSDK } from '@contentful/app-sdk';
import { useSDK } from '@contentful/react-apps-toolkit';
import { callAppAction } from '../lib/appActions';

/**
 * Entry-field widget for a Symbol field: pick a Personalization Point from the connected org.
 * Stores the Point's API name (DeveloperName) as a plain string, so entries can be filtered by it
 * (`fields.point=…`) and the front end keys the Web SDK / decision request on it directly.
 */

type PointOption = { name: string; label: string; status: string; schemaName: string | null };

// Many slots on one page would each fetch the same list; share it for a short while per tab.
const CACHE_KEY = 'd360-point-options';
const CACHE_TTL_MS = 60_000;
let inflight: Promise<PointOption[]> | null = null;

async function loadPoints(sdk: FieldAppSDK, force: boolean): Promise<PointOption[]> {
  if (!force) {
    try {
      const cached = JSON.parse(sessionStorage.getItem(CACHE_KEY) ?? 'null');
      if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.points;
    } catch {
      // unreadable cache: fall through to a fetch
    }
  }
  inflight ??= (async () => {
    try {
      const ids = { spaceId: sdk.ids.space, environmentId: sdk.ids.environment, appDefinitionId: sdk.ids.app! };
      const res = await callAppAction(sdk.cma, ids, 'listPersonalizationPoints', {});
      const points: PointOption[] = res.points ?? [];
      try {
        sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), points }));
      } catch {
        // storage unavailable: skip caching
      }
      return points;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

export default function PointField() {
  const sdk = useSDK<FieldAppSDK>();
  const [value, setValue] = useState<string | undefined>(sdk.field.getValue());
  const [points, setPoints] = useState<PointOption[] | null>(null);
  const [disabled, setDisabled] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => sdk.window.startAutoResizer() as unknown as void, [sdk]);
  useEffect(() => sdk.field.onValueChanged((v) => setValue(v)), [sdk]);
  useEffect(() => sdk.field.onIsDisabledChanged(setDisabled), [sdk]);

  const refresh = (force: boolean) => {
    setError(null);
    loadPoints(sdk, force).then(setPoints, (e) => setError(e.message || String(e)));
  };
  useEffect(() => refresh(false), []); // eslint-disable-line react-hooks/exhaustive-deps

  const selected = useMemo(() => points?.find((p) => p.name === value), [points, value]);
  const change = (next: string) => (next ? sdk.field.setValue(next) : sdk.field.removeValue());

  return (
    <Flex flexDirection="column" gap="spacingXs">
      <Flex gap="spacingXs" alignItems="center">
        <Select
          value={value ?? ''}
          isDisabled={!points || disabled}
          onChange={(e) => change(e.target.value)}
          aria-label="Personalization Point"
        >
          <Select.Option value="">{points ? 'Select a Personalization Point…' : 'Loading Points…'}</Select.Option>
          {/* a stored Point that's no longer in the list stays selectable so it isn't silently dropped */}
          {value && points && !selected && <Select.Option value={value}>{value}</Select.Option>}
          {points?.map((p) => (
            <Select.Option key={p.name} value={p.name}>
              {p.label}
              {p.status && p.status !== 'Active' ? ` (${p.status})` : ''}
            </Select.Option>
          ))}
        </Select>
        <Button size="small" variant="transparent" onClick={() => refresh(true)} isDisabled={!points && !error}>
          Refresh
        </Button>
      </Flex>
      {selected && (
        <Text fontColor="gray600" fontSize="fontSizeS">
          {selected.name}
          {selected.schemaName ? ` · serves ${selected.schemaName}` : ''}
        </Text>
      )}
      {value && points && !selected && (
        <Note variant="warning">
          “{value}” isn't an available Point in the connected Salesforce org. It may have been deleted or renamed, or this isn't the org it was picked from.
        </Note>
      )}
      {selected && selected.status !== 'Active' && (
        <Note variant="warning">This Point is {selected.status}, so it won't serve content.</Note>
      )}
      {error && <Note variant="negative">Couldn't load Points: {error}</Note>}
    </Flex>
  );
}
