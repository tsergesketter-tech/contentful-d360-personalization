/**
 * "Test" from the admin Page: request the linkage's Point(s) at runtime the way a site's server
 * does (POST {tenant}/personalization/decisions), so an admin can see what the site would get.
 *   Recommendations: personalizations[].data[]  = ranked items (DMO fields, e.g. Headline__c)
 *   Manual content:  personalizations[].attributes = the one decision chosen
 */
import { getCdpSession, sfFetch, type SfSession } from './sfAuth';

export type TestPoint = { pointName: string; mode: 'recommendations' | 'manual' };
export type TestContext = { locale?: string; individualId?: string };

export type PointResult = {
  pointName: string;
  mode: TestPoint['mode'];
  found: boolean;
  items: Record<string, unknown>[];
};

export type TestResult = { context: TestContext; elapsedMs: number; points: PointResult[] };

// Pure: pull each requested Point's items out of a decisions response.
export function decisionItems(res: any, points: TestPoint[]): PointResult[] {
  const list: any[] = Array.isArray(res?.personalizations) ? res.personalizations : [];
  return points.map(({ pointName, mode }) => {
    const p = list.find((x) => x?.personalizationPointName === pointName);
    const items =
      mode === 'manual'
        ? p?.attributes && Object.keys(p.attributes).length
          ? [p.attributes]
          : []
        : Array.isArray(p?.data)
        ? p.data
        : [];
    return { pointName, mode, found: !!p, items };
  });
}

// The decisions API requires profileId or individualId (400 otherwise). An id Salesforce has never
// seen is served like a brand-new anonymous visitor (proven 2026-12-11, wkl086).
export const newVisitorId = () => `contentful-test-${Math.random().toString(16).slice(2, 10)}`;

export async function testDecisions(core: SfSession, points: TestPoint[], context: TestContext): Promise<TestResult> {
  const ctx: TestContext = {
    individualId: context.individualId?.trim() || newVisitorId(),
    ...(context.locale ? { locale: context.locale } : {}),
  };
  const cdp = await getCdpSession(core);
  const started = Date.now();
  const res = await sfFetch(cdp, `${cdp.tenantUrl}/personalization/decisions`, {
    method: 'POST',
    body: { personalizationPoints: points.map((p) => ({ name: p.pointName })), context: ctx },
  });
  return { context: ctx, elapsedMs: Date.now() - started, points: decisionItems(res, points) };
}
