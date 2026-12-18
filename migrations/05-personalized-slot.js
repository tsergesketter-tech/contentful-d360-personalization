/**
 * `personalizedSlot`: a page component that marks where personalized content goes. The `point`
 * field holds a Salesforce Personalization Point's API name (picked with this app's
 * "Personalization Point" entry-field widget); `fallback` is what renders when the Point serves
 * nothing. Put slots in a page's ordered block/section list; a slot's position there is its
 * position on the page.
 *
 *   npx contentful-migration --space-id $CF_SPACE_ID --environment-id master \
 *       migrations/05-personalized-slot.js
 *
 * Optional environment variables:
 *   APP_DEFINITION_ID   bind `point` to the app's entry-field widget. The app definition must
 *                       already have the Entry field location (field type Symbol).
 *   SLOT_PAGE_FIELD     `contentTypeId.fieldId` of a page's reference-array field (for example
 *                       `page.blocks`) whose linkContentType allow-list should accept slots.
 *                       Existing allowed types are kept.
 */
module.exports = async function (migration, { makeRequest }) {
  const slot = migration
    .createContentType('personalizedSlot')
    .name('Personalized Slot')
    .description('A place on a page for content picked per visitor by a Salesforce Personalization Point. Shows the fallback when the Point serves nothing.')
    .displayField('internalName');

  slot.createField('internalName').name('Internal name').type('Symbol').required(true).localized(false);

  slot
    .createField('point')
    .name('Personalization Point')
    .type('Symbol')
    .required(true)
    .localized(false)
    .validations([{ regexp: { pattern: '^[A-Za-z][A-Za-z0-9_]*$' }, message: 'A Personalization Point API name.' }]);

  slot
    .createField('fallback')
    .name('Fallback content')
    .type('Link')
    .linkType('Entry')
    .required(true)
    .localized(false);

  slot.createField('slotKey').name('Slot key').type('Symbol').required(false).localized(false);

  slot.changeFieldControl('internalName', 'builtin', 'singleLine');
  slot.changeFieldControl('fallback', 'builtin', 'entryLinkEditor', { helpText: 'Shown until the decision arrives, and when the Point serves nothing.' });
  slot.changeFieldControl('slotKey', 'builtin', 'singleLine', { helpText: 'Optional placement hint for the front end, e.g. "home-mid".' });
  if (process.env.APP_DEFINITION_ID) {
    slot.changeFieldControl('point', 'app', process.env.APP_DEFINITION_ID, { helpText: 'Points authored in the Salesforce Personalization app.' });
  }

  const target = process.env.SLOT_PAGE_FIELD;
  if (target) {
    const [contentTypeId, fieldId] = target.split('.');
    const ct = await makeRequest({ method: 'GET', url: `/content_types/${contentTypeId}` });
    const field = ct.fields.find((f) => f.id === fieldId);
    if (!field || field.type !== 'Array' || field.items?.type !== 'Link') {
      throw new Error(`SLOT_PAGE_FIELD ${target} is not a reference-array field`);
    }
    const validations = field.items.validations ?? [];
    const allow = validations.find((v) => v.linkContentType);
    // No allow-list means every type is already accepted.
    if (allow && !allow.linkContentType.includes('personalizedSlot')) {
      const items = {
        ...field.items,
        validations: validations.map((v) => (v === allow ? { ...v, linkContentType: [...v.linkContentType, 'personalizedSlot'] } : v)),
      };
      migration.editContentType(contentTypeId).editField(fieldId).items(items);
    }
  }
};
