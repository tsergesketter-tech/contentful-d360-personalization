import { describe, expect, it } from 'vitest';
import { buildRecommendationsEmbed } from './embed';
import { dcLabel } from './fieldMapping';

const input = {
  contentTypeId: 'paloniaTravelOffer',
  pointName: 'PaloniaTravelOffer_Recommendations',
  defaultLocale: 'en_US',
  fieldNames: ['EntryId__c', 'Headline__c', 'HeroImage__c', 'CtaLabel__c', 'CtaUrl__c', 'Destination__c'],
  tenantUrl: 'abc.c360a.salesforce.com',
};

describe('embed', () => {
  it('renders returned items with their DMO field names and tracking attributes', () => {
    const { browser } = buildRecommendationsEmbed(input);
    expect(browser).toContain(`data-sfp-item-type="' + esc('PaloniaTravelOffer') + '" data-sfp-item-id="' + esc(item.EntryId__c) + '"`);
    expect(browser).toContain(`'<h3>' + esc(item.Headline__c) + '</h3>'`);
    expect(browser).toContain(`esc(item.HeroImage__c)`);
    expect(browser).toContain(`esc(item.CtaUrl__c) + '">' + esc(item.CtaLabel__c)`);
    expect(browser).toContain(`item.Destination__c`);
    expect(browser).toContain("fetch(['PaloniaTravelOffer_Recommendations'])");
    // Field values are always escaped before they reach innerHTML.
    expect(browser).not.toMatch(/\+ item\./);
    // Scoped, so a manual and a recommendations snippet can share a page.
    expect(browser).toContain('(function () {');
    expect(browser).toContain('})();');
  });

  it('creates the element it renders into, for any zone selector form', () => {
    const byId = buildRecommendationsEmbed({ ...input, zoneSelector: '#home-recs' }).browser;
    expect(byId).toContain('<div id="home-recs"></div>');
    expect(byId).toContain("document.querySelector('#home-recs')");
    const byClass = buildRecommendationsEmbed({ ...input, zoneSelector: '.hero-banner' }).browser;
    expect(byClass).toContain('<div class="hero-banner"></div>');
    expect(byClass).toContain("document.querySelector('.hero-banner')");
    const none = buildRecommendationsEmbed(input).browser;
    expect(none).toContain('<div id="paloniaTravelOffer-personalization"></div>');
    expect(none).toContain("document.querySelector('#paloniaTravelOffer-personalization')");
  });

  it('renders a manual content decision from its attributes', () => {
    const { browser, server } = buildRecommendationsEmbed({
      ...input,
      mode: 'manual',
      pointName: 'Homepage_Hero_Destination',
      fieldNames: ['EntryId', 'ItemType', 'Title', 'HeroImage', 'CtaLabel', 'CtaHref', 'Subtitle'],
    });
    expect(browser).toContain('p.attributes.EntryId ? [p.attributes] : []');
    expect(browser).toContain(`esc(item.ItemType) + '" data-sfp-item-id="' + esc(item.EntryId)`);
    expect(browser).toContain(`'<h3>' + esc(item.Title) + '</h3>'`);
    expect(browser).toContain(`esc(item.CtaHref) + '">' + esc(item.CtaLabel)`);
    expect(browser).not.toContain('item.ItemType ?');
    expect(server).toContain('personalizations[0].attributes');
    expect(server).not.toContain('"locale"');
  });

  it('builds the proven server-side decisions request', () => {
    const { server } = buildRecommendationsEmbed(input);
    expect(server).toContain("'https://abc.c360a.salesforce.com/personalization/decisions'");
    expect(server).toContain('"personalizationPoints":[{"name":"PaloniaTravelOffer_Recommendations"}]');
    expect(server).toContain('"locale":"en_US"');
  });

  it('strips punctuation Data Cloud rejects from labels', () => {
    expect(dcLabel('Headline (H1)', 'Headline')).toBe('Headline H1');
    expect(dcLabel('Terms & Conditions', 'TermsAndConditions')).toBe('Terms and Conditions');
    expect(dcLabel('—', 'Fallback')).toBe('Fallback');
  });
});
