/**
 * Legacy upgrade (superseded by 04): added per-linkage org targeting and Manual locale scoping.
 * Safe to run on any space: it only adds fields that aren't there, and adds nothing once 04 has
 * run. New spaces don't need it.
 *
 *   npx contentful space migration --space-id $CF_SPACE_ID --environment-id master \
 *       migrations/03-linkage-target-org-locales.js
 */
module.exports = async function (migration, { makeRequest }) {
  const ct = await makeRequest({ method: 'GET', url: '/content_types/personalizationSyncLinkage' });
  const has = new Set(ct.fields.map((f) => f.id));
  if (has.has('nameKey')) return; // already on the 04 shape
  const linkage = migration.editContentType('personalizationSyncLinkage');
  if (!has.has('targetOrg')) linkage.createField('targetOrg').name('Target org (retired)').type('Symbol').localized(false);
  if (!has.has('localeCodes')) linkage.createField('localeCodes').name('Decision locales').type('Array').items({ type: 'Symbol' }).localized(false);
};
