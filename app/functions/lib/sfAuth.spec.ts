import { describe, expect, it } from 'vitest';
import { missingSfParams, readSfParams } from './sfAuth';

const ctx = (params: Record<string, string>) => ({ appInstallationParameters: params }) as any;
const install = { SF_INSTANCE_URL: 'https://install.my.salesforce.com/', SF_CLIENT_ID: 'id', SF_CLIENT_SECRET: 'secret', D360_DATASPACE: 'ds1' };

describe('readSfParams', () => {
  it('uses the installation org when no target org is given', () => {
    const sf = readSfParams(ctx(install));
    expect(sf.instanceUrl).toBe('https://install.my.salesforce.com');
    expect(sf.dataSpace).toBe('ds1');
    expect(missingSfParams(sf)).toBeNull();
  });

  it('ignores a leftover SF_ADDITIONAL_ORGS param: the installation has one org', () => {
    const orgs = { site: { instanceUrl: 'https://site.my.salesforce.com', clientId: 'c2', clientSecret: 's2' } };
    expect(readSfParams(ctx({ ...install, SF_ADDITIONAL_ORGS: JSON.stringify(orgs) })).instanceUrl).toBe('https://install.my.salesforce.com');
  });

  it('reports missing installation credentials', () => {
    expect(missingSfParams(readSfParams(ctx({})))).toMatch(/not configured on this app installation/);
  });
});
