import { describe, expect, it } from 'vitest';
import { hintFor } from './connectionCheck';

describe('hintFor', () => {
  it('maps Salesforce token errors to a next step', () => {
    const t = (body: string) => hintFor(`Token request to x.my.salesforce.com failed (400): ${body}`);
    expect(t('{"error":"invalid_client_id","error_description":"client identifier invalid"}')).toMatch(/Consumer Key/);
    expect(t('{"error":"invalid_client","error_description":"invalid client credentials"}')).toMatch(/client secret/);
    expect(t('{"error":"unsupported_grant_type","error_description":"request not supported on this domain"}')).toMatch(/My Domain/);
    expect(t('{"error":"invalid_grant","error_description":"no client credentials user enabled"}')).toMatch(/run-as user/);
    expect(hintFor('fetch failed')).toMatch(/allowNetworks/);
    expect(hintFor('something new')).toBeUndefined();
  });
});

