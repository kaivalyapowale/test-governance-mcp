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
  { name: 'list', description: 'list SoD policies', minMode: 'read-only' },
  { name: 'get', description: 'get SoD policy details', minMode: 'read-only' },
  { name: 'detect', description: 'detect SoD violations', minMode: 'read-only' },
  { name: 'create', description: 'create SoD policy (requires confirmation)', minMode: 'governance-admin' },
  { name: 'update', description: 'update SoD policy (requires confirmation)', minMode: 'governance-admin' },
];

const PARAM_ACTIONS: ParamActionMap = {
  policyId: ['get', 'update'],
  search: ['list'],
  scope: ['detect'],
  userId: ['detect'],
  name: ['create', 'update'],
  description: ['create', 'update'],
  rules: ['create', 'update'],
  confirmationToken: ['create', 'update'],
  limit: ['list'],
  cursor: ['list'],
};

const fullInputSchema = z.object({
  action: z.enum(['list', 'get', 'detect', 'create', 'update']),
  policyId: z.string().optional().describe('SoD policy ID. Required for get/update.'),
  search: z.string().optional().describe('Search term (action=list).'),
  scope: z.enum(['user', 'org']).optional().describe('Detection scope (action=detect).'),
  userId: z.string().optional().describe('User ID for user-scoped detection.'),
  name: z.string().optional().describe('Policy name. Required for create.'),
  description: z.string().optional().describe('Policy description.'),
  rules: z.string().optional().describe('JSON string of SoD rules.'),
  confirmationToken: z.string().optional().describe('Confirmation token for create/update.'),
  limit: z.number().min(1).max(200).optional().default(20),
  cursor: z.string().optional(),
});

export function getSodTools(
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
    name: 'iga_sod',
    description: 'Manage OIG Separation of Duties policies. Actions: ' + buildActionDescription(allowed),
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = fullInputSchema.parse(params);
        switch (input.action) {
          case 'list': {
            const resp = await client.get<any[]>('/governance/api/v1/sod/policies', {
              search: input.search, limit: input.limit, after: input.cursor,
            });
            return paginatedResponse(resp.data, undefined, resp.nextCursor, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'get': {
            if (!input.policyId) return errorResponse(new Error('policyId required for get'));
            const resp = await client.get<any>(`/governance/api/v1/sod/policies/${input.policyId}`);
            return successResponse(resp.data, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'detect': {
            const body: any = { scope: input.scope ?? 'org' };
            if (input.userId) body.userId = input.userId;
            const resp = await client.post<any>('/governance/api/v1/sod/violations/detect', body);
            return successResponse(resp.data, { rateLimitInfo: resp.rateLimitInfo });
          }
          case 'create': {
            if (deploymentMode !== 'governance-admin' && deploymentMode !== 'full-admin')
              throw new DeploymentModeError('iga_sod/create', deploymentMode, 'governance-admin');
            if (!input.name) return errorResponse(new Error('name required'));
            const body: any = { name: input.name };
            if (input.description) body.description = input.description;
            if (input.rules) body.rules = JSON.parse(input.rules);
            const confirmParams = { name: input.name };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_sod/create', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'CREATE_SOD_POLICY', ...body }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_sod/create', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.post<any>('/governance/api/v1/sod/policies', body);
            auditLogger.logMutation('iga_sod/create', 'create', 'sod_policies', resp.data?.id, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
            return successResponse(resp.data, { rateLimitInfo: resp.rateLimitInfo });
          }
          case 'update': {
            if (deploymentMode !== 'governance-admin' && deploymentMode !== 'full-admin')
              throw new DeploymentModeError('iga_sod/update', deploymentMode, 'governance-admin');
            if (!input.policyId) return errorResponse(new Error('policyId required'));
            const body: any = {};
            if (input.name) body.name = input.name;
            if (input.description) body.description = input.description;
            if (input.rules) body.rules = JSON.parse(input.rules);
            const confirmParams = { policyId: input.policyId };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_sod/update', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'UPDATE_SOD_POLICY', policyId: input.policyId, ...body }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_sod/update', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.put<any>(`/governance/api/v1/sod/policies/${input.policyId}`, body);
            auditLogger.logMutation('iga_sod/update', 'update', 'sod_policies', input.policyId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
            return successResponse(resp.data, { rateLimitInfo: resp.rateLimitInfo });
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
