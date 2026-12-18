/**
 * App Action (Custom): lists the Personalization Points an editor can bind a "Personalization
 * Point" entry field to. Read-only; runs with the installation's saved credentials, so the
 * client secret never reaches the browser.
 */
import type { AppActionRequest, FunctionEventContext, FunctionEventHandler, FunctionTypeEnum } from '@contentful/node-apps-toolkit';
import { listPoints } from './lib/pointCatalog';
import { getCoreSession, missingSfParams, readSfParams } from './lib/sfAuth';

export const handler: FunctionEventHandler<FunctionTypeEnum.AppActionCall> = async (
  _event: AppActionRequest,
  context: FunctionEventContext
) => {
  const params = readSfParams(context);
  const missing = missingSfParams(params);
  if (missing) return { ok: false, error: missing };
  try {
    const session = await getCoreSession(params);
    const { points, truncated } = await listPoints(session);
    return { ok: true, points, truncated };
  } catch (e) {
    return { ok: false, error: (e as Error).message || String(e) };
  }
};
