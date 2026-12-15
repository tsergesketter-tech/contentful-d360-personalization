/**
 * Brings an existing personalizationSyncLinkage type to the current shape (new spaces get it from 01):
 *   - drops targetOrg: one app installation = one Salesforce org
 *   - localeCodes is the Manual decision locales (blank = the default locale only)
 *   - adds localizationLocaleCodes: the Recommendations localization locales (blank = all)
 *   - adds manualEntryIds: the records Manual makes decisions for (recordScope is Recommendations-only)
 *   - adds nameKey: the space key in the Salesforce names a new linkage creates
 * Idempotent: each change is skipped when it's already there.
 *
 *   npx contentful space migration --space-id $CF_SPACE_ID --environment-id master \
 *       migrations/04-linkage-drop-target-org.js
 */
module.exports = async function (migration, { makeRequest }) {
  const ct = await makeRequest({ method: 'GET', url: '/content_types/personalizationSyncLinkage' });
  const has = new Set(ct.fields.map((f) => f.id));
  const linkage = migration.editContentType('personalizationSyncLinkage');
  if (has.has('targetOrg')) linkage.deleteField('targetOrg');
  const symbols = (id, name) => linkage.createField(id).name(name).type('Array').items({ type: 'Symbol' }).localized(false);
  if (has.has('localeCodes')) linkage.editField('localeCodes').name('Manual decision locales (blank = default locale)');
  else symbols('localeCodes', 'Manual decision locales (blank = default locale)');
  if (!has.has('localizationLocaleCodes')) symbols('localizationLocaleCodes', 'Recommendations localization locales (blank = all)');
  if (!has.has('manualEntryIds')) symbols('manualEntryIds', 'Manual records');
  if (!has.has('nameKey')) linkage.createField('nameKey').name('Salesforce name key (space)').type('Symbol').localized(false);
};
