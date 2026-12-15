import { Checkbox, Flex, Text } from '@contentful/f36-components';

type Props = {
  label: string;
  locales: { code: string; name: string }[];
  defaultLocale: string;
  selected: string[];
  onChange: (codes: string[]) => void;
  /**
   * Offer an "All" box: an empty selection then means every locale, and unticking everything
   * emits `noneValue` instead. Without it, at least one box stays ticked.
   */
  allowAll?: boolean;
  noneValue?: string[];
  isDisabled?: boolean;
};

export default function LocalePicker({ label, locales, defaultLocale, selected, onChange, allowAll, noneValue = [], isDisabled }: Props) {
  const codes = locales.map((l) => l.code);
  // Codes for locales that no longer exist (or aren't offered here) don't count as ticked.
  const ticked = selected.filter((c) => codes.includes(c));
  const all = !!allowAll && selected.length === 0;
  const toggle = (code: string, on: boolean) => {
    // Unticking from "all" starts from the full list, so the other locales stay selected.
    const base = all ? codes : ticked;
    const next = codes.filter((c) => (on ? [...base, code] : base.filter((x) => x !== code)).includes(c));
    if (!allowAll) return onChange(next);
    // Ticking every locale is "all", and stays that way as locales are added.
    onChange(next.length === codes.length ? [] : next.length ? next : noneValue);
  };
  return (
    <Flex gap="spacingL" alignItems="center" flexWrap="wrap">
      <Text fontWeight="fontWeightMedium">{label}</Text>
      {allowAll && (
        <Checkbox id={`${label}-all`} isChecked={all} isDisabled={isDisabled || all} onChange={() => onChange([])}>
          All
        </Checkbox>
      )}
      {locales.map((l) => (
        <Checkbox
          key={l.code}
          id={`${label}-${l.code}`}
          isChecked={all || ticked.includes(l.code)}
          // Without "All", the last ticked box stays ticked: nothing to sync isn't a choice.
          isDisabled={isDisabled || (!allowAll && ticked.length === 1 && ticked[0] === l.code)}
          onChange={(e) => toggle(l.code, e.target.checked)}
        >
          {l.name}
          {l.code === defaultLocale ? ' (default)' : ''}
        </Checkbox>
      ))}
      {allowAll && !locales.length && <Text fontColor="gray600">No other locales in this space.</Text>}
    </Flex>
  );
}
