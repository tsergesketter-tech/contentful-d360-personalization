import { describe, expect, it } from 'vitest';
import { decisionItems } from './testDecision';

describe('decisionItems', () => {
  const points = [
    { pointName: 'Deal_Recommendations', mode: 'recommendations' as const },
    { pointName: 'Deal_Point', mode: 'manual' as const },
  ];

  it('reads ranked items for recommendations and the chosen decision for manual', () => {
    const res = {
      personalizations: [
        { personalizationPointName: 'Deal_Recommendations', data: [{ Headline__c: 'A' }, { Headline__c: 'B' }] },
        { personalizationPointName: 'Deal_Point', attributes: { Headline: 'M', EntryId: 'e1' } },
      ],
    };
    expect(decisionItems(res, points)).toEqual([
      { pointName: 'Deal_Recommendations', mode: 'recommendations', found: true, items: [{ Headline__c: 'A' }, { Headline__c: 'B' }] },
      { pointName: 'Deal_Point', mode: 'manual', found: true, items: [{ Headline: 'M', EntryId: 'e1' }] },
    ]);
  });

  it('reports Points missing from the response, and empty manual attributes as no items', () => {
    const res = { personalizations: [{ personalizationPointName: 'Deal_Point', attributes: {} }] };
    expect(decisionItems(res, points)).toEqual([
      { pointName: 'Deal_Recommendations', mode: 'recommendations', found: false, items: [] },
      { pointName: 'Deal_Point', mode: 'manual', found: true, items: [] },
    ]);
    expect(decisionItems(null, points).every((p) => !p.found)).toBe(true);
  });
});
