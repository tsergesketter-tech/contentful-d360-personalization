/**
 * App Action (Custom): the config screen's "Test connection". Runs the Salesforce + Data Cloud
 * auth handshake with the *saved* installation parameters (secrets never leave the installation)
 * for the installation's org (one installation = one org).
 */
import type { AppActionRequest, FunctionEventContext, FunctionEventHandler, FunctionTypeEnum } from '@contentful/node-apps-toolkit';
import { checkOrg, type OrgCheck } from './lib/connectionCheck';
import { readSfParams } from './lib/sfAuth';

export const handler: FunctionEventHandler<FunctionTypeEnum.AppActionCall> = async (
  _event: AppActionRequest,
  context: FunctionEventContext
) => {
  const started = Date.now();
  const orgs: OrgCheck[] = [await checkOrg('Installation org', readSfParams(context))];

  // ok:true even when a check fails: the client renders the per-check results either way.
  return { ok: true, allPassed: orgs.every((o) => o.ok), orgs, elapsedMs: Date.now() - started };
};
