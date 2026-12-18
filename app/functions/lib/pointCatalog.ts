/**
 * Catalog of Personalization Points for the "Personalization Point" entry-field picker.
 *
 * Connect REST can't list Points (GET 405), so this reads the backing sObject with SOQL. Only
 * Points authored in the Personalization app (`Source = 'PersonalizationApp'`) are offered: the
 * org also holds Flow Builder and Block Builder Points, which aren't something a content slot
 * should bind to. Verified against the Palonia org 2026-12-17: `Name` is the label,
 * `DeveloperName` the API name (what Connect REST and the Web SDK key on), `Status` is `Active`.
 */
import { CONNECT_API_VERSION, sfFetch, type SfSession } from './sfAuth';

export type PointOption = {
  /** API name. This is what the field stores. */
  name: string;
  label: string;
  status: string;
  /** Content schema the Point serves, when it has one. */
  schemaName: string | null;
};

const SOURCE = 'PersonalizationApp';
// Each page is one request against the Function's ~20 cap; 2000 rows per page is the SOQL default.
const MAX_PAGES = 5;

const QUERY = `SELECT DeveloperName, Name, Status, PersonalizationSchema.DeveloperName FROM PersonalizationPoint WHERE Source = '${SOURCE}' ORDER BY Name`;

export function toPointOption(record: any): PointOption | null {
  const name = record?.DeveloperName;
  if (typeof name !== 'string' || !name) return null;
  return {
    name,
    label: record.Name || name,
    status: record.Status ?? '',
    schemaName: record.PersonalizationSchema?.DeveloperName ?? null,
  };
}

export async function listPoints(session: SfSession): Promise<{ points: PointOption[]; truncated: boolean }> {
  const points: PointOption[] = [];
  let url: string | null = `${session.instanceUrl}/services/data/${CONNECT_API_VERSION}/query?q=${encodeURIComponent(QUERY)}`;
  for (let page = 0; url && page < MAX_PAGES; page++) {
    const res: any = await sfFetch(session, url);
    for (const r of res?.records ?? []) {
      const p = toPointOption(r);
      if (p) points.push(p);
    }
    url = res?.nextRecordsUrl ? `${session.instanceUrl}${res.nextRecordsUrl}` : null;
  }
  return { points, truncated: url !== null };
}
