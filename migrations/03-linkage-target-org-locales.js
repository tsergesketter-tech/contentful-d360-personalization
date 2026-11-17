/**
 * Adds per-linkage org targeting and Manual-decision locale scoping to an existing
 * personalizationSyncLinkage content type (new spaces get both from 01).
 *
 *   npx contentful space migration --space-id $CF_SPACE_ID --environment-id master \
 *       migrations/03-linkage-target-org-locales.js
 */
module.exports = function (migration) {
  const linkage = migration.editContentType('personalizationSyncLinkage');
  linkage.createField('targetOrg').name('Target org (SF_ADDITIONAL_ORGS key)').type('Symbol').localized(false);
  linkage.createField('localeCodes').name('Decision locales').type('Array').items({ type: 'Symbol' }).localized(false);
  linkage.changeFieldControl('targetOrg', 'builtin', 'singleLine', {
    helpText: "Blank = the app installation's org; otherwise a key of the SF_ADDITIONAL_ORGS install param.",
  });
};
