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
  { name: 'list', description: 'list access requests', minMode: 'read-only' },
  { name: 'get', description: 'get access request details', minMode: 'read-only' },
  { name: 'create', description: 'create an access request (requires confirmation)', minMode: 'governance-admin' },
  { name: 'decide', description: 'approve or deny an access request (requires confirmation)', minMode: 'governance-admin' },
];

const PARAM_ACTIONS: ParamActionMap = {
  requestId: ['get', 'decide'],
  requesterId: ['list', 'create'],
  appInstanceId: ['list', 'create'],
  status: ['list'],
  entitlementId: ['create'],
  justification: ['create', 'decide'],
  duration: ['create'],
  decision: ['decide'],
  confirmationToken: ['create', 'decide'],
  limit: ['list'],
  cursor: ['list'],
};

const fullInputSchema = z.object({
  action: z.enum(['list', 'get', 'create', 'decide']),
  requestId: z.string().optional().describe('Access request ID. Required for get/decide.'),
  requesterId: z.string().optional().describe('Filter by requester ID (action=list) or requester (action=create).'),
  appInstanceId: z.string().optional().describe('Filter by app instance ID (action=list) or target app (action=create).'),
  status: z.enum(['PENDING', 'APPROVED', 'DENIED', 'CANCELLED']).optional().describe('Filter by status (action=list).'),
  entitlementId: z.string().optional().describe('Entitlement ID (action=create).'),
  justification: z.string().optional().describe('Justification (action=create/decide).'),
  duration: z.string().optional().describe('ISO 8601 duration, e.g. "P0D" (action=create).'),
  decision: z.enum(['APPROVE', 'DENY']).optional().describe('Decision (action=decide).'),
  confirmationToken: z.string().optional().describe('Confirmation token for create/decide.'),
  limit: z.number().min(1).max(200).optional().default(20),
  cursor: z.string().optional(),
});

export function getAccessRequestTools(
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
    name: 'iga_access_requests',
    description: 'Manage OIG access requests. Actions: ' + buildActionDescription(allowed),
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = fullInputSchema.parse(params);
        switch (input.action) {
          case 'list': {
            const resp = await client.get<any[]>('/governance/api/v1/access-requests', {
              requesterId: input.requesterId, appInstanceId: input.appInstanceId,
              status: input.status, limit: input.limit, after: input.cursor,
            });
            return paginatedResponse(resp.data, undefined, resp.nextCursor, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'get': {
            if (!input.requestId) return errorResponse(new Error('requestId required'));
            const resp = await client.get<any>(`/governance/api/v1/access-requests/${input.requestId}`);
            return successResponse(resp.data, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'create': {
            if (deploymentMode !== 'governance-admin' && deploymentMode !== 'full-admin')
              throw new DeploymentModeError('iga_access_requests/create', deploymentMode, 'governance-admin');
            if (!input.requesterId || !input.appInstanceId || !input.entitlementId || !input.justification)
              return errorResponse(new Error('requesterId, appInstanceId, entitlementId, and justification required'));
            const body: any = {
              requesterId: input.requesterId, appInstanceId: input.appInstanceId,
              entitlementId: input.entitlementId, justification: input.justification,
            };
            if (input.duration) body.duration = input.duration;
            const confirmParams = { requesterId: input.requesterId, appInstanceId: input.appInstanceId, entitlementId: input.entitlementId };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_access_requests/create', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'CREATE_ACCESS_REQUEST', ...body }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_access_requests/create', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.post<any>('/governance/api/v1/access-requests', body);
            auditLogger.logMutation('iga_access_requests/create', 'create', 'access_requests', resp.data?.id, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
            return successResponse(resp.data, { rateLimitInfo: resp.rateLimitInfo });
          }
          case 'decide': {
            if (deploymentMode !== 'governance-admin' && deploymentMode !== 'full-admin')
              throw new DeploymentModeError('iga_access_requests/decide', deploymentMode, 'governance-admin');
            if (!input.requestId || !input.decision || !input.justification)
              return errorResponse(new Error('requestId, decision, and justification required'));
            const confirmParams = { requestId: input.requestId, decision: input.decision };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_access_requests/decide', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'DECIDE_ACCESS_REQUEST', ...confirmParams, justification: input.justification }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_access_requests/decide', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.post<any>(
              `/governance/api/v1/access-requests/${input.requestId}/decide`,
              { decision: input.decision, justification: input.justification },
            );
            auditLogger.logMutation('iga_access_requests/decide', 'decide', 'access_requests', input.requestId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
            return successResponse({ success: true, requestId: input.requestId, decision: input.decision, oktaRequestId: resp.oktaRequestId });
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
