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
  { name: 'list', description: 'list entitlement bundles', minMode: 'read-only' },
  { name: 'get', description: 'get bundle details', minMode: 'read-only' },
  { name: 'create', description: 'create a new bundle (requires confirmation)', minMode: 'governance-admin' },
  { name: 'update', description: 'update a bundle (requires confirmation)', minMode: 'governance-admin' },
];

const PARAM_ACTIONS: ParamActionMap = {
  bundleId: ['get', 'update'],
  search: ['list'],
  status: ['list'],
  name: ['create', 'update'],
  description: ['create', 'update'],
  entitlements: ['create', 'update'],
  confirmationToken: ['create', 'update'],
  limit: ['list'],
  cursor: ['list'],
};

const fullInputSchema = z.object({
  action: z.enum(['list', 'get', 'create', 'update']),
  bundleId: z.string().optional().describe('Bundle ID. Required for get/update.'),
  search: z.string().optional().describe('Search term (action=list).'),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional().describe('Filter by status (action=list).'),
  name: z.string().optional().describe('Bundle name. Required for create.'),
  description: z.string().optional().describe('Bundle description.'),
  entitlements: z.string().optional().describe('JSON string of entitlement ID array.'),
  confirmationToken: z.string().optional().describe('Confirmation token for create/update.'),
  limit: z.number().min(1).max(200).optional().default(20),
  cursor: z.string().optional(),
});

export function getBundleTools(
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
    name: 'iga_bundles',
    description: 'Manage OIG entitlement bundles. Actions: ' + buildActionDescription(allowed),
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = fullInputSchema.parse(params);
        switch (input.action) {
          case 'list': {
            const resp = await client.get<any[]>('/governance/api/v1/entitlement-bundles', {
              search: input.search, status: input.status, limit: input.limit, after: input.cursor,
            });
            return paginatedResponse(resp.data, undefined, resp.nextCursor, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'get': {
            if (!input.bundleId) return errorResponse(new Error('bundleId required for get'));
            const resp = await client.get<any>(`/governance/api/v1/entitlement-bundles/${input.bundleId}`);
            return successResponse(resp.data, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'create': {
            if (deploymentMode !== 'governance-admin' && deploymentMode !== 'full-admin')
              throw new DeploymentModeError('iga_bundles/create', deploymentMode, 'governance-admin');
            if (!input.name) return errorResponse(new Error('name required for create'));
            const body: any = { name: input.name };
            if (input.description) body.description = input.description;
            if (input.entitlements) body.entitlements = JSON.parse(input.entitlements);
            const confirmParams = { name: input.name, description: input.description ?? '' };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_bundles/create', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'CREATE_BUNDLE', ...body }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_bundles/create', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.post<any>('/governance/api/v1/entitlement-bundles', body);
            auditLogger.logMutation('iga_bundles/create', 'create', 'bundles', resp.data?.id, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
            return successResponse(resp.data, { rateLimitInfo: resp.rateLimitInfo });
          }
          case 'update': {
            if (deploymentMode !== 'governance-admin' && deploymentMode !== 'full-admin')
              throw new DeploymentModeError('iga_bundles/update', deploymentMode, 'governance-admin');
            if (!input.bundleId) return errorResponse(new Error('bundleId required for update'));
            const body: any = {};
            if (input.name) body.name = input.name;
            if (input.description) body.description = input.description;
            if (input.entitlements) body.entitlements = JSON.parse(input.entitlements);
            const confirmParams = { bundleId: input.bundleId, name: input.name ?? '' };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_bundles/update', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'UPDATE_BUNDLE', bundleId: input.bundleId, ...body }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_bundles/update', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.put<any>(`/governance/api/v1/entitlement-bundles/${input.bundleId}`, body);
            auditLogger.logMutation('iga_bundles/update', 'update', 'bundles', input.bundleId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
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
