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
  { name: 'list', description: 'list entitlements for an app', minMode: 'read-only' },
  { name: 'get', description: 'get entitlement details', minMode: 'read-only' },
  { name: 'search', description: 'search entitlements by natural language', minMode: 'read-only' },
  { name: 'set_owner', description: 'set entitlement owner (requires confirmation)', minMode: 'governance-admin' },
];

const PARAM_ACTIONS: ParamActionMap = {
  appId: ['list', 'search'],
  entitlementId: ['get', 'set_owner'],
  search: ['list'],
  type: ['list'],
  query: ['search'],
  ownerId: ['set_owner'],
  confirmationToken: ['set_owner'],
  limit: ['list'],
  cursor: ['list'],
};

const fullInputSchema = z.object({
  action: z.enum(['list', 'get', 'search', 'set_owner']),
  appId: z.string().optional().describe('App ID. Required for list, optional for search.'),
  entitlementId: z.string().optional().describe('Entitlement ID. Required for get/set_owner.'),
  search: z.string().optional().describe('Search term for entitlements (action=list).'),
  type: z.enum(['GROUP', 'ROLE', 'PERMISSION']).optional().describe('Filter by entitlement type (action=list).'),
  query: z.string().optional().describe('Natural language search query (action=search).'),
  ownerId: z.string().optional().describe('Owner user ID (action=set_owner).'),
  confirmationToken: z.string().optional().describe('Confirmation token for set_owner.'),
  limit: z.number().min(1).max(200).optional().default(20),
  cursor: z.string().optional(),
});

export function getEntitlementTools(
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
    name: 'iga_entitlements',
    description: 'Manage OIG entitlements. Actions: ' + buildActionDescription(allowed),
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = fullInputSchema.parse(params);
        switch (input.action) {
          case 'list': {
            if (!input.appId) return errorResponse(new Error('appId required for list'));
            const resp = await client.get<any[]>(`/governance/api/v1/apps/${input.appId}/entitlements`, {
              search: input.search, type: input.type, limit: input.limit, after: input.cursor,
            });
            return paginatedResponse(resp.data, undefined, resp.nextCursor, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'get': {
            if (!input.entitlementId) return errorResponse(new Error('entitlementId required for get'));
            const resp = await client.get<any>(`/governance/api/v1/entitlements/${input.entitlementId}`);
            return successResponse(resp.data, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'search': {
            if (!input.query) return errorResponse(new Error('query required for search'));
            const body: any = { query: input.query };
            if (input.appId) body.appId = input.appId;
            const resp = await client.post<any[]>('/governance/api/v1/entitlements/search', body);
            return successResponse(resp.data, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'set_owner': {
            if (deploymentMode !== 'governance-admin' && deploymentMode !== 'full-admin')
              throw new DeploymentModeError('iga_entitlements/set_owner', deploymentMode, 'governance-admin');
            if (!input.entitlementId || !input.ownerId) return errorResponse(new Error('entitlementId and ownerId required'));
            const confirmParams = { entitlementId: input.entitlementId, ownerId: input.ownerId };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_entitlements/set_owner', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'SET_OWNER', ...confirmParams }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_entitlements/set_owner', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.put<any>(`/governance/api/v1/entitlements/${input.entitlementId}/owner`, { ownerId: input.ownerId });
            auditLogger.logMutation('iga_entitlements/set_owner', 'set_owner', 'entitlements', input.entitlementId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
            return successResponse({ success: true, ...confirmParams, oktaRequestId: resp.oktaRequestId });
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
