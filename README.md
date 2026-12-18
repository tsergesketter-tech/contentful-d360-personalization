# contentful-d360-personalization

Contentful app that syncs content types into **Salesforce Personalization** (Data 360).

For each synced content type, an editor picks:

1. **Sync modes**, one or both checkboxes:
   - **Manual content.** Each picked record, in each picked locale, becomes a decision on a Personalization Point. The decision's `attributeValues` are filled from the entry's fields, and targeting is done in Salesforce. A Point holds 25 decisions, so Manual is for a hand-picked set: the Page pre-picks the most recently updated published records that fit (25 ÷ locales).
   - **Recommendations.** Each record is streamed through the shared Ingestion API connector as one **root** row (default-locale values) plus one **localization** row per locale that has its own translation. Each table goes DLO → DMO; the two DMOs are related on `EntryId` and joined in the item Data Graph, where one Recommender ranks the items. One Point serves every locale: Salesforce Personalization's localization setup swaps in the translated fields from the request's locale.
2. **Fields.** The selected fields become the content schema's attributes and the Ingestion API schema's fields. A content schema is always created, whichever modes are chosen.
3. **Records.** Manual always uses its picked records. Recommendations uses either all published entries or a hand-picked selection.
4. **Locales.** Manual locales (default: the space's default locale). Recommendations localizations (default: all); the default locale's rows are always sent.

One app installation talks to one Salesforce org. Every Salesforce object a new sync creates carries a key from the space id (`PaloniaHotelDealJu3cf3_Point`), so two spaces can sync the same content type into one org without sharing objects. Syncs created before the key existed keep their unkeyed names. Contentful environments of the same space share the key, so don't point a sandbox environment's installation at a production org.

After that, every publish, unpublish, or delete in Contentful syncs automatically.

## How changes flow out of Contentful

```
Entry.publish / unpublish / delete
        │  (AppEventSubscription → Contentful Function, no public endpoint)
        ▼
d360PersonalizationSync
  ├─ look up the active personalizationSyncLinkage for the entry's content type (via context.cma)
  ├─ skip if the entry is outside both modes' record scopes
  └─ lib/sync.ts
       ├─ Manual content:  GET Point → merge decisions by name → PUT full set
       │                   publish → Live (fields overwritten, targeting preserved)
       │                   unpublish/delete → Draft (decisions can't be deleted)
       └─ Recommendations: core token → CDP token exchange →
                           POST   …/{connector}/{object}Root           one row per entry
                           POST   …/{connector}/{object}Localization   one row per translated locale
                           DELETE …?ids=…                              on unpublish/delete, and for
                                                                       locales whose translation was removed
```

The same engine backs the **backfill** App Action. The Page runs a backfill when a content type is first linked, when its field or record selection changes, and when you click "Re-sync Now". Backfill reads entries as published (`/public/entries`), so unpublished edits never reach Salesforce; asset files are still read in their current version. It runs in rounds, because a Function invocation may make only about 20 requests: one round for the Manual records, then one round per page of Recommendations records, sized to the number of localized locales. The Page keeps calling with the returned `cursor` until it's done.

### Field and key conventions

Every synced content type shares one Ingestion API connection, labelled `Contentful` (orgfarm id `1WMSB000001OuN34AK`). Provision creates it if no connection has that label (`POST /ssot/connections?connectorType=IngestApi`; the platform adds a suffix to the developer name). Each content type is two schema objects on that connection, `{contentTypeId}Root` and `{contentTypeId}Localization` (for example `paloniaTravelOfferRoot`). Schema objects are written with `PUT /ssot/connections/{id}/schema`, which sends the full set (`POST` returns 405), so always read, merge and write back.

| Contentful            | Content schema attribute | Ingest field                                                                                                                | DLO column      | DMO field     |
| --------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------- | --------------- | ------------- |
| `offerKey`            | `OfferKey`               | `OfferKey_c`                                                                                                                | `OfferKey_c__c` | `OfferKey__c` |
| (fixed, root)         | —                        | `EntryId_c` (primary key), `PublishedAt_c`, `CreatedAt_c`                                                                   |                 |               |
| (fixed, localization) | —                        | `LocalizationId_c` = `{entryId}_{en_US}` (primary key), `EntryId_c`, `locale_c` (Salesforce-style `en_US`), `PublishedAt_c` |                 | `locale__c`   |

- The root carries every selected field; the localization table carries only the **localized** ones. Within a localization row, an untranslated field carries Contentful's fallback value (Salesforce leaves a blank field blank; it only falls back to the root when the whole row is missing).
- A locale gets a localization row only if the entry has its own value in at least one localized field. The sync's **Recommendations localizations** setting (blank = all) limits which locales get a localization row; the default locale's rows are always sent. Rows for a locale you deselect are deleted on the next sync.

- Decision names are `E_{entryId}_{locale}`, made API-name safe.
- Asset links are resolved to `https:` file URLs; a list of asset links is written as comma-joined URLs.
- Rich Text is flattened to plain text.
- Symbol arrays are joined with commas.
- Entry references, Object, and Location fields are not mapped yet.

### Latency (measured in orgfarm)

| Hop                                      | Time                                                      |
| ---------------------------------------- | --------------------------------------------------------- |
| Point PUT (Manual content)               | immediate                                                 |
| Ingestion push → DLO/DMO                 | about 2–4 min                                             |
| Calculated Insight run (on demand)       | about 4–5 min                                             |
| Data Graph refresh                       | about 1.5–4 min                                           |
| Recommender picks up the refreshed graph | about 25 min more                                         |
| Publish → recommendable, total           | about 35 min (measured with the CI and graph run by hand) |

Measured 2026-10-06 on the earlier one-table pipeline. A three-field entry was served too, so sparse items aren't excluded; the remaining wait is the Recommender's own lag. Unpublished items drop out on the same cycle.

The app never refreshes the item Data Graph. Provision creates it as a **streaming** graph (`fullRefreshConfig: { schedule: { timeGranularity: "Streaming", frequency: 1 } }`; a top-level `timeGranularity` is rejected as an unrecognized field), so new DMO rows flow through on their own. Streaming Data Graphs are GA as of release 262 with no extra license, but they consume Streaming Data Pipeline credits. A graph created before this change stays on its old schedule; switch it to Streaming in the Data Graph editor.

## Website engagement tracking and "most engaged" ranking

Engagement goes through the site's Salesforce Interactions (Data Cloud Web) SDK, on the site's own **Web connector** (one site per connector; its label is the "Website (Web connector) name" in the app configuration). The site's sitemap is never edited.

| Piece                           | Where it lives                                                                                                                             | Changes when                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| **Beacon**                      | The connector's SDK script, `<script src="…/c360a.min.js">`. The Page shows its URL after a most-engaged pipeline check.                   | Never; the site already has it if the connector is in use.     |
| **Tracking script**             | Added once, after the beacon. On the Page, use "Copy tracking script".                                                                     | Never, in normal use.                                          |
| **Tracking config**             | Published entry `sfpTrackingConfig` (content type `personalizationTrackingConfig`). The script fetches it from the CDA.                    | A content type or zone changes. Use "Publish tracking config". |
| **Item identity on the markup** | `data-sfp-item-type`, `data-sfp-item-id="{{ EntryId }}"`, plus `data-sfp-point` / `data-sfp-position` (the generated embed sets all four). | Once per template.                                             |

The script sends standard catalog interactions, which the SDK turns into eventType `catalog`:

- `View Catalog Object`: once per tagged element per page, when it is 50% visible;
- `View Catalog Object Detail`: when a tagged element is clicked.

Each carries `catalogObject { type: <PascalCase content type>, id: <entry id>, attributes: { zone, point, position, locale } }`; the SDK flattens attributes to `attributeZone` and so on.

**Fields not on the connector's `catalog` event schema are dropped.** `CATALOG_EVENT_FIELDS` in `lib/tracking.ts` is the one list the script and the schema provisioning share, and "Publish tracking config" stays disabled until a pipeline check reports the schema in place. Add a field to that list (and provision) before the script sends it.

**Ranking.** Recommendations linkages carry `rankingStrategy`:

- `newest`: CI `{Type}Root_Newest__cio` (latest CreatedAt) → Data Graph `{Type}_Catalog` → Recommender `{Type}_Newest`.
- `mostEngaged`: provisioning first sets up the connector side, shared by every content type on that site:
  1. finds the Web connector by label, or creates it;
  2. adds `catalog` and any missing fields to its event schema. This is additive only, and the step fails if the existing definition requires fields the script doesn't send;
  3. creates the connector's data stream, or adds `catalog` to the existing one (`addEvents`), or syncs new fields onto it (`syncSchema`);
  4. creates the engagement DMO `{Connector}Engagement__dlm` and its mapping;
  5. relates `CatalogObjectId` to the root's `EntryId`.

  Then CI `{Type}Root_MostEngaged__cio` (root LEFT JOIN engagement, catalog events per item, 0 when none) → Data Graph `{Type}_Engaged` → Recommender `{Type}_MostEngaged`. The Point's single decision is repointed at the strategy's Recommender, so switching strategy leaves the other strategy's objects untouched.

So the site can echo what it rendered, every ManualContent schema and decision also carries the fixed attributes `EntryId` and `ItemType`.

**The site owns SDK init and consent.** The script never calls `SalesforceInteractions.init`. Until the site does, normally in its sitemap, with an opt-in consent (`SalesforceInteractions.init({ consents: [{ provider, purpose: 'Tracking', status: 'Opt In' }] })`), the SDK loads but sends nothing. Proven 2026-10-12 in headless Chrome against `ContentfulWeb`: with no init, the beacon and config loaded and no events went out. With init, impressions for each tagged item and a `View Catalog Object Detail` on click went out, with `attributePoint` / `attributePosition` / `attributeLocale` flattened by the SDK, and they landed in the engagement DMO.

## Placing personalized content on a page

The app adds a **Personalization Point** appearance for Short text fields. It lists the Points authored in the Salesforce Personalization app in the installation's org (Flow and Block Builder Points are left out) and stores the chosen Point's API name, for example `Banner_Demo`, as a plain string. Because it's a plain string, you can query `fields.point=Banner_Demo` to find every entry that uses a Point.

Recommended model: a small **`personalizedSlot`** content type with
- `point`: Short text, appearance **Personalization Point**
- `fallback`: reference to the content to show when the Point returns nothing (make it required)
- optionally `slotKey`: Short text, a placement hint for the front end

and a `Page.sections` reference array that mixes slots with ordinary components. A slot's position in that array is its position on the page, so authors reorder slots by dragging them.

To enable it: add the **Entry field** location with field type Short text to the app definition (`npm run add-locations`, or the app definition page), upload the bundle, and run `upsert-actions`. Then run `migrations/05-personalized-slot.js`, which creates `personalizedSlot`. `APP_DEFINITION_ID=…` binds its `point` field to the picker, and `SLOT_PAGE_FIELD=page.blocks` adds the slot to that field's allowed types, keeping the existing ones:

```
APP_DEFINITION_ID=6ww7tmyOmTg4xhhB9j7Kd4 SLOT_PAGE_FIELD=page.blocks \
  npx contentful-migration --space-id $CF_SPACE_ID --environment-id master migrations/05-personalized-slot.js
```

Decisions this app syncs carry the Contentful entry id (Manual: attribute `EntryId`; Recommendations: each item's `EntryId__c`), so a front end can map what the Point serves back to entries and render them with its own components. The Palonia site does this in `POST /api/slot/decision`. The app only picks the Point. The front end still requests the decision from Salesforce at render time (Web SDK or decision API) using the stored name.

## Layout

```
app/
  contentful-app-manifest.json     functions + App Actions (+ allowNetworks)
  src/locations/Page.tsx           admin UI: content type → modes → fields → records → names → pipeline
  src/locations/ConfigScreen.tsx   Salesforce/Data Cloud installation parameters
  src/locations/PointField.tsx     entry-field widget: pick a Personalization Point
  src/components/RecordPicker.tsx  entry picker for the "selected records" scope
  src/components/PipelinePanel.tsx Recommendations pipeline checklist
  src/components/TrackingPanel.tsx tracking script, connector beacon, publish tracking config
  functions/
    d360PersonalizationSync.ts     App Event handler (publish/unpublish/delete)
    createContentSchema.ts         App Action: create/grow the ManualContent schema
    backfillContentType.ts         App Action: sync every in-scope published entry
    provisionRecommendations.ts    App Action: status | provision
    listPersonalizationPoints.ts   App Action: Points for the entry-field picker
    lib/                           fieldMapping, linkage, tracking, embed, sync engine, Salesforce clients
migrations/01-personalization-sync-linkage.js
migrations/02-personalization-tracking-config.js
migrations/03, 04                   upgrades for spaces created before locale scoping / app-level org
migrations/05-personalized-slot.js the personalizedSlot page component
scripts/                           local dev runners: run-pipeline, push-entries, decide
```

## Setup

1. Run the migrations:
   ```
   npx contentful space migration --space-id $CF_SPACE_ID --environment-id master migrations/01-personalization-sync-linkage.js
   npx contentful space migration --space-id $CF_SPACE_ID --environment-id master migrations/02-personalization-tracking-config.js
   ```
   Spaces created before the per-mode locale settings (their linkage type has a `targetOrg` field) also need `migrations/04-linkage-drop-target-org.js`.
2. In `app/`, run `npm install`, then `npm run create-app-definition`. Add the Page, App Configuration, and **Entry field** locations. The Entry field location's field type is **Short text** (Symbol).
   - Declare the installation parameters `SF_CLIENT_ID` and `SF_CLIENT_SECRET` as **Secret**. The other parameters are listed in `ConfigScreen.tsx`.
   - One installation talks to one Salesforce org. To sync a space to a different org, change that space's installation config.
   - Every parameter must be declared on the app definition, `D360_WEB_CONNECTOR_NAME` included. An undeclared one fails the install save with 422 `The property "…" is not expected`.
3. Fix the hosts in `allowNetworks` to match your target org. The manifest currently lists the orgfarm core host and its Data Cloud tenant host.
4. Run `npm run build && npm run upload-ci`, then `npm run upsert-actions -- --organization-id … --definition-id … --token …`.
   - `upsert-actions` can still stop at an interactive prompt. If it hangs, create each manifest action with `POST /organizations/{org}/app_definitions/{def}/actions`, putting the manifest `id` in the body. The Page calls actions by these ids. Action names are capped at 40 characters.
5. Create the App Event subscription. It is topic-scoped, so every entry in the space is delivered and the linkage does the routing. `contentful-management` 10.x has no `appEventSubscription`, so use the REST endpoint:
   ```
   PUT https://api.contentful.com/organizations/{org}/app_definitions/{def}/event_subscription
   {
     "topics": ["Entry.publish", "Entry.unpublish", "Entry.delete"],
     "functions": { "handler": { "sys": { "type": "Link", "linkType": "Function", "id": "d360PersonalizationSync" } } }
   }
   ```
6. Install the app and fill in the configuration screen.
7. For each Recommendations content type, after Provision:
   - **Personalization Setup → Advanced Setup → Localization**: point it at `{Type}Localization__dlm`, locale field `locale__c`. It only takes effect on a fresh recommender index / retrain.
   - Most engaged: put the CI `{Type}Root_MostEngaged__cio` on a schedule that fits how fresh the ranking must be. Engagement only moves the ranking when the CI runs.
   - Requests must send the locale in Salesforce style: `context.locale: "de_DE"` server-side; in the browser, the site's SDK request supplies it.

## Status / open items

**Proven live** (orgfarm, 2026-10-02):

- schema create and grow;
- Point create and PUT-merge, with Draft for retiring decisions;
- Ingestion API push and delete;
- DLO → DMO mapping;
- Data Graph refresh and read-back.

**Recommendations pipeline is fully automated** (first proven 2026-10-04 with one table and per-locale Recommenders/Points; rebuilt 2026-10-08 as root + localization, see below). `provisionRecommendations.ts` builds every step on the shared `Contentful` connection, with no UI steps. A real entry pushed with the app's row builder landed in the DLO, DMO and CI. Run it locally with `scripts/run-pipeline.ts`, `scripts/push-entries.ts` and `scripts/decide.ts`; the build commands are in each file's header.

- **DLO first.** The data stream's auto-create-DLO path always fails, so the DLO is created and then the stream is attached to it.
- **Ingest schema fields are permanent.** Once a field is registered it can't be retyped or removed, even on an object nothing uses. An object dropped from the `PUT` set comes back on the next one. The pipeline therefore keeps the registered types and only appends new fields.
- **Labels.** Data Cloud rejects punctuation in labels (for example `Headline (H1)`), so labels are sanitized (`dcLabel`).
- **Timing.** A freshly created Recommender isn't ACTIVE for a minute or so, and a Point can't be created before it is. That step reports `pending`; run Provision again.
- **Deployed as a hosted app** (proven 2026-10-05) in the Manta space. Each of these runs on Contentful-hosted Functions, using credentials from the installation parameters:
  - `provisionRecommendations` status: 17/17 steps done (~11s);
  - `backfillContentType`: 4 rows (~6s);
  - a real `Entry.publish`: `d360PersonalizationSync` logged `pushed: 4`.

  2026-10-06: `Entry.unpublish` and `Entry.delete` each logged `deleted: 4`. Manual content also works hosted:
  - `createContentSchema` created `PaloniaTravelOfferContent` with 17 attributes;
  - backfill created `PaloniaTravelOffer_Point` with Live decisions;
  - publishing a test entry set its decisions Live, and unpublishing set them Draft without touching the other decisions;
  - the decisions API returns the full attribute set.

  The admin Page UI itself hasn't been checked in a browser yet.

- **Manual content: one decision per record per selected locale** (`E_{entryId}_{locale}`), by design. The sync's **Manual locales** default to the space's default locale. A Point holds 25 decisions, so records × locales must stay within 25; the Page blocks a save that would exceed it. Past that, use Recommendations: model the localized variants in the item Data Graph and let one Recommender serve them. Add locale targeting criteria to each manual decision in Salesforce; manual decisions aren't covered by Personalization's localization setup. Deselecting a locale retires its decisions, but retired (Draft) decisions still count toward the 25, since the API can't delete them.
- **Embed code.** The Page generates it from the content schema's field list (`lib/embed.ts`). The server-side `POST {tenant}/personalization/decisions` request is proven. TODO(verify): the browser `SalesforceInteractions.Personalization.fetch` path.

**Other open items:**

- **Root + localization tables** (proven 2026-10-08, hosted). Provision built all 17 steps, including the DMO relationship, CI, Data Graph `PaloniaTravelOffer_Catalog`, one Recommender `PaloniaTravelOffer_Newest` and one Point `PaloniaTravelOffer_Recommendations`. Backfill landed one root row and three localization rows (`en_US`, `fr_CA`, `es_MX`; the entry has no `de-DE` translation).
  - DMO relationship create (`POST /ssot/data-model-objects/{source}/relationships`) takes `{relationships:[{sourceObjectName, sourceFieldName, targetObjectName, targetFieldName, cardinality:'ManyToOne', relationshipOwner:'DataCloud'}]}`, not the GET shape. Without `relationshipOwner` it returns a 500. It activates asynchronously; until then the Data Graph create fails with "Participating DMOs are not related", reported as `pending`.
  - TODO(verify): the decisions API with `context.locale` once localization is configured in Setup, and the browser `contextualAttributes.locale` placement.
  - A streaming Data Graph accepts this shape at create time but never fills the related CI (2026-10-26, salesforce-wkl086 `PaloniaTravelOffer_Catalog`). Records carry the localizations within minutes but no `{Type}Root_Newest__cio`, even after the CI ran and the rows were re-pushed, so the Recommender returns nothing. The same graph on a 30-minute schedule (orgfarm) includes the CI.
- **Date-only Contentful fields.** `Date` fields holding date-only values (`2026-01-05`) work against a `Date` ingest field. New schemas derive `DateTime`, which is still unverified for date-only values.
- **Web engagement path** (proven via API 2026-10-09 on orgfarm, `ContentfulWeb` and a throwaway `ContentfulProbeSite` connector). SDK-format events posted to the connector landed in the DLO about 5–7 minutes later, with the `catalog_attribute*` columns filled and pageView rows separated by `eventType`.
  - Gotchas:
    - `syncSchema` adds fields to an already-streamed event as **unprefixed** DLO columns (`attributeZone__c`, not `catalog_attributeZone__c`); `webDloColumn` resolves either form.
    - A relationship can't be created until the new DMO's mapping is ACTIVE, which is reported as `pending`.
    - Deleting a CI right after its Data Graph returns "dependencies" for about 4 minutes.
  - Proven 2026-10-12: the decision repoint (PUT on a Recommendations Point, on a test Point) and the SDK's flattening of `attributes` from a real browser.
  - TODO(verify): one engagement DMO related to several content types' roots.
- **Decision `criteria`.** Untested whether it round-trips on PUT; the code passes it through.
- **Concurrent publishes** (fixed and proven 2026-10-12, hosted). Simultaneous publishes for one Point failed with 400 "You cannot update records for the PersonalizationPoint object" or 500 "unable to obtain exclusive access to this record". Separately, the Function's CMA client hit Contentful 429s when two apps reacted to the same burst. Now:
  - `updatePoint` re-reads, merges and retries the Point PUT, so no decisions are lost;
  - `envOf` wraps `context.cma` to retry 429s. In hosted Functions it's an RPC stub, so the wrapper calls `cma.<namespace>.<method>` by name, and the error arrives as a plain `Error('RateLimitExceeded: …')`;
  - Manual and Recommendations sync independently, so one failing doesn't block the other.

  Two rounds of three simultaneous publishes all synced, and all 12 decisions stayed Live.
- **Deselected records keep their ingest rows.** When a record is dropped from a "selected" scope, its Point decision is retired, but its ingest rows stay in the DLO, because the Ingestion API has no list call to diff against.
