import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { upsertPointDecisions } from './personalization';

const session = { instanceUrl: 'https://sf.example', accessToken: 't' };
const params: any = { dataSpace: 'default', profileDataGraphName: 'Real_Time_Individuals' };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const point = (decisions: unknown[]) => ({
  id: 'P1',
  name: 'Pt',
  label: 'Pt',
  dataSpaceName: 'default',
  schemaName: 'S',
  source: 'PersonalizationApp',
  decisions,
});
const decision = (name: string, title = name) => ({ name, label: name, attributeValues: [{ attributeName: 'Title', value: title }] });
const upsert = (upserts: any[]) =>
  upsertPointDecisions(session, params, { pointName: 'Pt', pointLabel: 'Pt', schemaName: 'S', upserts, retireNames: [] });
// Run with fake timers so retry/verify waits don't slow the suite.
const settle = async <T>(p: Promise<T>) => {
  const out = p.then((v) => ({ v }), (e) => ({ e }));
  await vi.runAllTimersAsync();
  const r: any = await out;
  if ('e' in r) throw r.e;
  return r.v as T;
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('upsertPointDecisions', () => {
  it('re-reads and retries while another update holds the Point, keeping its decisions', async () => {
    const puts: any[] = [];
    let stored: any[] = [];
    let gets = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: any) => {
        if (url.includes('/query?')) return json(200, { records: [{ Id: 'P1' }] });
        if (init.method === 'GET') {
          // The other update lands between our first read and our (rejected) PUT.
          if (gets++ === 1) stored = [decision('E_other_en_US')];
          return json(200, point(stored));
        }
        puts.push(JSON.parse(init.body));
        if (puts.length === 1)
          return json(400, [{ errorCode: 'INVALID_API_INPUT', message: 'You cannot update records for the PersonalizationPoint object.' }]);
        stored = puts.at(-1).decisions;
        return json(200, {});
      })
    );
    const res = await settle(upsert([decision('E_mine_en_US')]));
    expect(res.upserted).toBe(1);
    expect(puts[1].decisions.map((d: any) => d.name).sort()).toEqual(['E_mine_en_US', 'E_other_en_US']);
  });

  it('redoes an update that a concurrent PUT silently reverted', async () => {
    let stored: any[] = [decision('E_mine_en_US', 'old'), decision('E_other_en_US', 'old')];
    let puts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: any) => {
        if (url.includes('/query?')) return json(200, { records: [{ Id: 'P1' }] });
        if (init.method === 'GET') return json(200, point(stored));
        stored = JSON.parse(init.body).decisions;
        // Right after our first PUT, a writer that read before it puts the old E_mine back.
        if (++puts === 1) stored = [decision('E_mine_en_US', 'old'), decision('E_other_en_US', 'theirs')];
        return json(200, {});
      })
    );
    await settle(upsert([decision('E_mine_en_US', 'new')]));
    expect(puts).toBe(2);
    expect(stored).toEqual([
      expect.objectContaining({ name: 'E_mine_en_US', attributeValues: [{ attributeName: 'Title', value: 'new' }] }),
      expect.objectContaining({ name: 'E_other_en_US', attributeValues: [{ attributeName: 'Title', value: 'theirs' }] }),
    ]);
  });

  it('skips the read-back when the PUT changed nothing', async () => {
    const stored = [{ ...decision('E_mine_en_US'), state: 'Live' }];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: any) => {
        if (url.includes('/query?')) return json(200, { records: [{ Id: 'P1' }] });
        return json(200, init.method === 'GET' ? point(stored) : {});
      })
    );
    await settle(upsert([decision('E_mine_en_US')]));
    expect((fetch as any).mock.calls.filter((c: any[]) => c[1]?.method === 'GET' && !c[0].includes('/query?'))).toHaveLength(1);
  });

  it("accepts values Salesforce reads back HTML-escaped (&#39;) as written", async () => {
    let stored: any[] = [];
    let puts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: any) => {
        if (url.includes('/query?')) return json(200, { records: [{ Id: 'P1' }] });
        if (init.method === 'GET') return json(200, point(stored));
        puts++;
        stored = JSON.parse(init.body).decisions.map((d: any) => ({
          ...d,
          attributeValues: d.attributeValues.map((v: any) => ({ ...v, value: v.value.replace(/'/g, '&#39;') })),
        }));
        return json(200, {});
      })
    );
    await settle(upsert([decision('E_mine_fr_CA', "Dates d'exclusion")]));
    expect(puts).toBe(1);
  });

  it('never sends UI-authored criteria back (the API rejects them)', async () => {
    const criteria = { type: 'LogicalComparison', operator: 'and', filters: [] };
    const puts: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: any) => {
        if (url.includes('/query?')) return json(200, { records: [{ Id: 'P1' }] });
        if (init.method === 'GET') return json(200, point([{ ...decision('E_mine_en_US', 'old'), criteria }]));
        puts.push(JSON.parse(init.body));
        return json(200, {});
      })
    );
    await settle(upsert([decision('E_mine_en_US', 'new')]).catch(() => undefined));
    expect(puts[0].decisions[0]).not.toHaveProperty('criteria');
  });

  it('does not retry other errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: any) => {
        if (url.includes('/query?')) return json(200, { records: [{ Id: 'P1' }] });
        if (init.method === 'GET') return json(200, point([]));
        return json(400, [{ errorCode: 'INVALID_API_INPUT', message: 'bad attribute' }]);
      })
    );
    await expect(settle(upsert([decision('E_a_en_US')]))).rejects.toThrow(/bad attribute/);
    expect((fetch as any).mock.calls.filter((c: any[]) => c[1]?.method === 'PUT')).toHaveLength(1);
  });

  it('refuses to create a Point with more decisions than Salesforce allows', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(200, { records: [] }))
    );
    const many = Array.from({ length: 32 }, (_, i) => decision(`E_${i}_en_US`));
    await expect(settle(upsert(many))).rejects.toThrow(/32 decisions.*allows 25/);
    expect((fetch as any).mock.calls.filter((c: any[]) => c[1]?.method === 'POST')).toHaveLength(0);
  });

  it('refuses an update that would push the Point past the limit, counting existing decisions', async () => {
    const existing = Array.from({ length: 24 }, (_, i) => decision(`E_old${i}_en_US`));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (url.includes('/query?') ? json(200, { records: [{ Id: 'P1' }] }) : json(200, point(existing))))
    );
    await expect(settle(upsert([decision('E_new1_en_US'), decision('E_new2_en_US')]))).rejects.toThrow(/26 decisions/);
    expect((fetch as any).mock.calls.filter((c: any[]) => c[1]?.method === 'PUT')).toHaveLength(0);
  });
});
