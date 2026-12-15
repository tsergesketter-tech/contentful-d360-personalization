import { describe, expect, it } from 'vitest';
import {
  defaultNames,
  inManualScope,
  inRecommendationsScope,
  isInScope,
  manualLocaleCodes,
  recommendationNames,
  spaceNameKey,
  type Linkage,
} from './linkage';

describe('manualLocaleCodes', () => {
  it('defaults Manual to the default locale only', () => {
    expect(manualLocaleCodes({ localeCodes: [] }, 'en-US')).toEqual(['en-US']);
  });
  it('uses the selected locales as given', () => {
    expect(manualLocaleCodes({ localeCodes: ['de-DE', 'fr-FR'] }, 'en-US')).toEqual(['de-DE', 'fr-FR']);
  });
});

const base = { syncManual: true, syncRecommendations: true, recordScope: 'all', selectedEntryIds: [] } as unknown as Linkage;

describe('space-keyed Salesforce names', () => {
  it('derives a short key from the space id', () => {
    expect(spaceNameKey('ju3cf3ro9zjp')).toBe('Ju3cf3');
  });
  it('keys new names by space and keeps legacy names without a key', () => {
    expect(defaultNames('paloniaHotelDeal', 'Ju3cf3')).toEqual({
      schemaName: 'PaloniaHotelDealJu3cf3Content',
      pointName: 'PaloniaHotelDealJu3cf3_Point',
      ingestObjectName: 'paloniaHotelDealJu3cf3',
    });
    expect(defaultNames('paloniaHotelDeal').pointName).toBe('PaloniaHotelDeal_Point');
    const r = recommendationNames('paloniaHotelDeal', { nameKey: 'Ju3cf3' });
    expect([r.root.objectName, r.root.dmoName, r.pointName, r.recommenderName]).toEqual([
      'paloniaHotelDealJu3cf3Root',
      'PaloniaHotelDealJu3cf3Root__dlm',
      'PaloniaHotelDealJu3cf3_Recommendations',
      'PaloniaHotelDealJu3cf3_Newest',
    ]);
  });
});

describe('per-mode record scope', () => {
  it('Manual uses its picked records; Recommendations the record scope', () => {
    const l = { ...base, manualEntryIds: ['a'] };
    expect(inManualScope(l, 'a')).toBe(true);
    expect(inManualScope(l, 'b')).toBe(false);
    expect(inRecommendationsScope(l, 'b')).toBe(true);
    expect(isInScope({ ...l, syncRecommendations: false }, 'b')).toBe(false);
  });
  it('older linkages without manualEntryIds fall back to the record scope for Manual', () => {
    const l = { ...base, recordScope: 'selected', selectedEntryIds: ['x'] } as Linkage;
    expect(inManualScope(l, 'x')).toBe(true);
    expect(inManualScope(l, 'y')).toBe(false);
  });
});
