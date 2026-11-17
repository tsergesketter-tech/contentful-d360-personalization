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

  it('reads a target org from SF_ADDITIONAL_ORGS with defaults, not installation values', () => {
    const orgs = { site: { instanceUrl: 'https://site.my.salesforce.com/', clientId: 'c2', clientSecret: 's2', profileDataGraphName: 'Web_DG' } };
    const sf = readSfParams(ctx({ ...install, SF_ADDITIONAL_ORGS: JSON.stringify(orgs) }), 'site');
    expect(sf).toMatchObject({ instanceUrl: 'https://site.my.salesforce.com', clientId: 'c2', dataSpace: 'default', profileDataGraphName: 'Web_DG', targetOrg: 'site' });
    expect(missingSfParams(sf)).toBeNull();
  });

  it('reports an unknown or unparsable target org instead of falling back', () => {
    expect(missingSfParams(readSfParams(ctx(install), 'site'))).toMatch(/"site" is not configured in SF_ADDITIONAL_ORGS/);
    expect(missingSfParams(readSfParams(ctx({ ...install, SF_ADDITIONAL_ORGS: '{bad' }), 'site'))).toMatch(/"site"/);
  });
});
