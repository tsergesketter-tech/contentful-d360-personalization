/**
 * Sync registry model for the Contentful -> Salesforce Personalization app: one entry per synced
 * content type. Written by the `app/src/locations/Page.tsx` admin page and read at runtime by
 * `app/functions/d360PersonalizationSync.ts` to route publishes — no hardcoded constants.
 *
 * Run with the Contentful CLI:
 *   npx contentful space migration --space-id $CF_SPACE_ID --environment-id master \
 *       migrations/01-personalization-sync-linkage.js
 */
module.exports = function (migration) {
  const linkage = migration
    .createContentType('personalizationSyncLinkage')
    .name('Personalization Sync Linkage')
    .description(
      'Routes one Contentful content type into Salesforce Personalization: always a content schema, plus Manual content decisions and/or a Recommendations pipeline.'
    )
    .displayField('contentTypeId');

  linkage
    .createField('contentTypeId')
    .name('Content type id')
    .type('Symbol')
    .required(true)
    .localized(false)
    .validations([{ unique: true }]);

  linkage
    .createField('syncManual')
    .name('Sync for Manual content')
    .type('Boolean')
    .required(true)
    .localized(false)
    .defaultValue({ 'en-US': true });

  linkage
    .createField('syncRecommendations')
    .name('Sync for Recommendations')
    .type('Boolean')
    .required(true)
    .localized(false)
    .defaultValue({ 'en-US': false });

  linkage
    .createField('fieldIds')
    .name('Synced field ids')
    .type('Array')
    .items({ type: 'Symbol' })
    .localized(false);

  linkage
    .createField('recordScope')
    .name('Record scope')
    .type('Symbol')
    .required(true)
    .localized(false)
    .validations([{ in: ['all', 'selected'] }])
    .defaultValue({ 'en-US': 'all' });

  linkage
    .createField('selectedEntryIds')
    .name('Selected entry ids')
    .type('Array')
    .items({ type: 'Symbol' })
    .localized(false);

  linkage.createField('schemaName').name('Content schema API name').type('Symbol').localized(false);
  linkage.createField('schemaId').name('Content schema id').type('Symbol').localized(false);
  linkage.createField('pointName').name('Personalization Point API name').type('Symbol').localized(false);
  linkage.createField('pointId').name('Personalization Point id').type('Symbol').localized(false);
  linkage.createField('ingestObjectName').name('Ingestion API schema (object) name').type('Symbol').localized(false);
  linkage
    .createField('rankingStrategy')
    .name('Recommendation ranking')
    .type('Symbol')
    .localized(false)
    .validations([{ in: ['newest', 'mostEngaged'] }])
    .defaultValue({ 'en-US': 'newest' });
  linkage.createField('localeCodes').name('Manual decision locales (blank = default locale)').type('Array').items({ type: 'Symbol' }).localized(false);
  linkage
    .createField('localizationLocaleCodes')
    .name('Recommendations localization locales (blank = all)')
    .type('Array')
    .items({ type: 'Symbol' })
    .localized(false);
  linkage.createField('manualEntryIds').name('Manual records').type('Array').items({ type: 'Symbol' }).localized(false);
  // Space key in the Salesforce names this linkage creates (two spaces can share one org).
  linkage.createField('nameKey').name('Salesforce name key (space)').type('Symbol').localized(false);
  linkage.createField('zoneName').name('Website content zone name').type('Symbol').localized(false);
  linkage.createField('zoneSelector').name('Website content zone CSS selector').type('Symbol').localized(false);
  linkage.createField('dloName').name('DLO developer name').type('Symbol').localized(false);
  linkage.createField('dmoName').name('DMO developer name').type('Symbol').localized(false);
  linkage.createField('dataGraphName').name('Item Data Graph name').type('Symbol').localized(false);
  linkage.createField('recommenderName').name('Recommender name').type('Symbol').localized(false);

  linkage
    .createField('isActive')
    .name('Active')
    .type('Boolean')
    .required(true)
    .localized(false)
    .defaultValue({ 'en-US': true });

  linkage
    .createField('status')
    .name('Status')
    .type('Symbol')
    .localized(false)
    .validations([{ in: ['pending', 'ready', 'error'] }])
    .defaultValue({ 'en-US': 'pending' });

  linkage.createField('lastError').name('Last error').type('Text').localized(false);
  linkage.createField('lastSyncedAt').name('Last synced at').type('Date').localized(false);

  linkage.changeFieldControl('contentTypeId', 'builtin', 'singleLine', {
    helpText: 'Exact content type API id, e.g. travelOffer.',
  });
  linkage.changeFieldControl('recordScope', 'builtin', 'radio', {
    helpText: 'Recommendations: "all" syncs every published entry; "selected" syncs only the entry ids listed below. Manual uses Manual records.',
  });
  linkage.changeFieldControl('lastError', 'builtin', 'multipleLine');
};
