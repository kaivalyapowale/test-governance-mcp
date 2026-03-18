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
  { name: 'list', description: 'list governance policies', minMode: 'read-only' },
  { name: 'get', description: 'get policy details', minMode: 'read-only' },
  { name: 'create', description: 'create a policy (requires confirmation)', minMode: 'governance-admin' },
  { name: 'update', description: 'update a policy (requires confirmation)', minMode: 'governance-admin' },
];

const PARAM_ACTIONS: ParamActionMap = {
  policyId: ['get', 'update'],
  search: ['list'],
  filter: ['list'],
  name: ['create', 'update'],
  description: ['create', 'update'],
  policyType: ['create'],
  conditions: ['create', 'update'],
  confirmationToken: ['create', 'update'],
  limit: ['list'],
  cursor: ['list'],
};

const fullInputSchema = z.object({
  action: z.enum(['list', 'get', 'create', 'update']),
  policyId: z.string().optional().describe('Policy ID. Required for get/update.'),
  search: z.string().optional().describe('Search term (action=list).'),
  filter: z.string().optional().describe('Filter expression (action=list).'),
  name: z.string().optional().describe('Policy name. Required for create.'),
  description: z.string().optional().describe('Policy description.'),
  policyType: z.string().optional().describe('Policy type (action=create).'),
  conditions: z.string().optional().describe('JSON string of policy conditions.'),
  confirmationToken: z.string().optional().describe('Confirmation token for create/update.'),
  limit: z.number().min(1).max(200).optional().default(20),
  cursor: z.string().optional(),
});

export function getPolicyTools(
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
    name: 'iga_policies',
    description: 'Manage OIG policies. Actions: ' + buildActionDescription(allowed),
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = fullInputSchema.parse(params);
        switch (input.action) {
          case 'list': {
            const resp = await client.get<any[]>('/governance/api/v1/policies', {
              search: input.search, filter: input.filter, limit: input.limit, after: input.cursor,
            });
            return paginatedResponse(resp.data, undefined, resp.nextCursor, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'get': {
            if (!input.policyId) return errorResponse(new Error('policyId required for get'));
            const resp = await client.get<any>(`/governance/api/v1/policies/${input.policyId}`);
            return successResponse(resp.data, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'create': {
            if (deploymentMode !== 'governance-admin' && deploymentMode !== 'full-admin')
              throw new DeploymentModeError('iga_policies/create', deploymentMode, 'governance-admin');
            if (!input.name) return errorResponse(new Error('name required'));
            const body: any = { name: input.name };
            if (input.description) body.description = input.description;
            if (input.policyType) body.policyType = input.policyType;
            if (input.conditions) body.conditions = JSON.parse(input.conditions);
            const confirmParams = { name: input.name };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_policies/create', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'CREATE_POLICY', ...body }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_policies/create', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.post<any>('/governance/api/v1/policies', body);
            auditLogger.logMutation('iga_policies/create', 'create', 'policies', resp.data?.id, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
            return successResponse(resp.data, { rateLimitInfo: resp.rateLimitInfo });
          }
          case 'update': {
            if (deploymentMode !== 'governance-admin' && deploymentMode !== 'full-admin')
              throw new DeploymentModeError('iga_policies/update', deploymentMode, 'governance-admin');
            if (!input.policyId) return errorResponse(new Error('policyId required'));
            const body: any = {};
            if (input.name) body.name = input.name;
            if (input.description) body.description = input.description;
            if (input.conditions) body.conditions = JSON.parse(input.conditions);
            const confirmParams = { policyId: input.policyId };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_policies/update', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'UPDATE_POLICY', policyId: input.policyId, ...body }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_policies/update', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.put<any>(`/governance/api/v1/policies/${input.policyId}`, body);
            auditLogger.logMutation('iga_policies/update', 'update', 'policies', input.policyId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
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
