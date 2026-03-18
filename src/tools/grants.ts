import { z } from 'zod';
import type { OktaApiClient } from '../api/client.js';
import type { ToolRegistration } from '../util/types.js';
import type { AuditLogger } from '../util/audit.js';
import type { DeploymentMode } from '../config.js';
import type { StateRepository } from '../state/repository.js';
import { DeploymentModeError } from '../util/errors.js';
import { successResponse, paginatedResponse, confirmationResponse, errorResponse } from '../util/response.js';
import { generateToken, validateToken, extractTokenSig } from '../util/confirmation.js';
import { type ActionDef, type ParamActionMap, filterActions, actionNames, buildActionDescription, filterParams, narrowSchema } from '../util/action-filter.js';

const ALL_ACTIONS: readonly ActionDef[] = [
  { name: 'list', description: 'list grants for an application', minMode: 'read-only' },
  { name: 'get', description: 'get full details of a single grant', minMode: 'read-only' },
  { name: 'revoke', description: 'revoke a grant (destructive, requires confirmation)', minMode: 'full-admin' },
];

const PARAM_ACTIONS: ParamActionMap = {
  appId: ['list'],
  grantId: ['get', 'revoke'],
  entitlementId: ['list'],
  userId: ['list'],
  reason: ['revoke'],
  confirmationToken: ['revoke'],
  limit: ['list'],
  cursor: ['list'],
};

const fullInputSchema = z.object({
  action: z.enum(['list', 'get', 'revoke']),
  appId: z.string().optional().describe('Application instance ID. Required for action=list.'),
  grantId: z.string().optional().describe('Grant ID. Required for action=get and action=revoke.'),
  entitlementId: z.string().optional().describe('Filter grants by entitlement ID (action=list).'),
  userId: z.string().optional().describe('Filter grants by user ID (action=list).'),
  reason: z.string().optional().describe('Reason for revocation. Required for action=revoke.'),
  confirmationToken: z.string().optional().describe('Confirmation token for action=revoke.'),
  limit: z.number().min(1).max(200).optional().default(20),
  cursor: z.string().optional(),
});

export function getGrantTools(
  client: OktaApiClient,
  confirmationSecret: string,
  auditLogger: AuditLogger,
  deploymentMode: DeploymentMode,
  stateRepo?: StateRepository,
): ToolRegistration[] {
  const allowed = filterActions(ALL_ACTIONS, deploymentMode);
  const keepParams = filterParams(PARAM_ACTIONS, allowed);
  const inputSchema = narrowSchema(fullInputSchema, keepParams).extend({
    action: z.enum(actionNames(allowed)).describe(buildActionDescription(allowed)),
  });

  return [{
    name: 'iga_grants',
    description: 'Manage OIG grants. Actions: ' + buildActionDescription(allowed),
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = fullInputSchema.parse(params);
        switch (input.action) {
          case 'list': {
            if (!input.appId) return errorResponse(new Error('appId required for list'));
            const resp = await client.get<any[]>(`/governance/api/v1/apps/${input.appId}/grants`, {
              limit: input.limit, after: input.cursor, entitlementId: input.entitlementId, userId: input.userId,
            });
            return paginatedResponse(resp.data, undefined, resp.nextCursor, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'get': {
            if (!input.grantId) return errorResponse(new Error('grantId required for get'));
            const resp = await client.get<any>(`/governance/api/v1/grants/${input.grantId}`);
            return successResponse(resp.data, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'revoke': {
            if (deploymentMode !== 'full-admin')
              throw new DeploymentModeError('iga_grants/revoke', deploymentMode, 'full-admin');
            if (!input.grantId) return errorResponse(new Error('grantId required'));
            if (!input.reason) return errorResponse(new Error('reason required'));
            const confirmParams = { grantId: input.grantId, reason: input.reason };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_grants/revoke', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'REVOKE_GRANT', grantId: input.grantId, reason: input.reason }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_grants/revoke', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.delete(`/governance/api/v1/grants/${input.grantId}`);
            auditLogger.logMutation('iga_grants/revoke', 'revoke', 'grants', input.grantId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
            return successResponse({ success: true, grantId: input.grantId, oktaRequestId: resp.oktaRequestId });
          }
          default:
            return errorResponse(new Error(`Unknown action: ${(input as any).action}`));
        }
      } catch (err) {
        return errorResponse(err);
      }
    },
  }];
}
