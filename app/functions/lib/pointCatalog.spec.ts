import { afterEach, describe, expect, it, vi } from 'vitest';
import { listPoints, toPointOption } from './pointCatalog';

describe('toPointOption', () => {
  it('maps a SOQL record', () => {
    expect(
      toPointOption({ DeveloperName: 'Banner_Demo', Name: 'Banner Demo', Status: 'Active', PersonalizationSchema: { DeveloperName: 'static_banner' } })
    ).toEqual({ name: 'Banner_Demo', label: 'Banner Demo', status: 'Active', schemaName: 'static_banner' });
  });
  it('tolerates a missing schema and label, and drops records without a name', () => {
    expect(toPointOption({ DeveloperName: 'P', Name: '', Status: 'Active', PersonalizationSchema: null })).toEqual({
      name: 'P',
      label: 'P',
      status: 'Active',
      schemaName: null,
    });
    expect(toPointOption({ Name: 'x' })).toBeNull();
  });
});

describe('listPoints', () => {
  afterEach(() => vi.unstubAllGlobals());
  const json = (body: unknown) => ({ ok: true, text: async () => JSON.stringify(body) });

  it('follows nextRecordsUrl and only queries PersonalizationApp Points', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ records: [{ DeveloperName: 'A', Name: 'A', Status: 'Active' }], nextRecordsUrl: '/services/data/v66.0/query/01g-2000' }))
      .mockResolvedValueOnce(json({ records: [{ DeveloperName: 'B', Name: 'B', Status: 'Active' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const session = { instanceUrl: 'https://x.my.salesforce.com', accessToken: 't' };
    const { points, truncated } = await listPoints(session);
    expect(points.map((p) => p.name)).toEqual(['A', 'B']);
    expect(truncated).toBe(false);
    expect(decodeURIComponent(fetchMock.mock.calls[0][0])).toContain("Source = 'PersonalizationApp'");
    expect(fetchMock.mock.calls[1][0]).toBe('https://x.my.salesforce.com/services/data/v66.0/query/01g-2000');
  });
});
