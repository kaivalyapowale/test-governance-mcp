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
  { name: 'list', description: 'list security reviews', minMode: 'read-only' },
  { name: 'get', description: 'get security review details', minMode: 'read-only' },
  { name: 'submit_finding', description: 'submit a finding (requires confirmation)', minMode: 'governance-admin' },
];

const PARAM_ACTIONS: ParamActionMap = {
  reviewId: ['get', 'submit_finding'],
  status: ['list'],
  type: ['list'],
  finding: ['submit_finding'],
  notes: ['submit_finding'],
  recommendedAction: ['submit_finding'],
  confirmationToken: ['submit_finding'],
  limit: ['list'],
  cursor: ['list'],
};

const fullInputSchema = z.object({
  action: z.enum(['list', 'get', 'submit_finding']),
  reviewId: z.string().optional().describe('Security review ID. Required for get/submit_finding.'),
  status: z.enum(['OPEN', 'IN_PROGRESS', 'CLOSED']).optional().describe('Filter by status (action=list).'),
  type: z.enum(['USER_REVIEW', 'APP_REVIEW', 'ENTITLEMENT_REVIEW']).optional().describe('Filter by type (action=list).'),
  finding: z.enum(['COMPLIANT', 'NON_COMPLIANT', 'NEEDS_REMEDIATION']).optional().describe('Finding (action=submit_finding).'),
  notes: z.string().optional().describe('Notes (action=submit_finding).'),
  recommendedAction: z.string().optional().describe('Recommended action (action=submit_finding).'),
  confirmationToken: z.string().optional().describe('Confirmation token for submit_finding.'),
  limit: z.number().min(1).max(200).optional().default(20),
  cursor: z.string().optional(),
});

export function getSecurityReviewTools(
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
    name: 'iga_security_reviews',
    description: 'Manage OIG security reviews. Actions: ' + buildActionDescription(allowed),
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = fullInputSchema.parse(params);
        switch (input.action) {
          case 'list': {
            const resp = await client.get<any[]>('/governance/api/v1/security-reviews', {
              status: input.status, type: input.type, limit: input.limit, after: input.cursor,
            });
            return paginatedResponse(resp.data, undefined, resp.nextCursor, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'get': {
            if (!input.reviewId) return errorResponse(new Error('reviewId required'));
            const resp = await client.get<any>(`/governance/api/v1/security-reviews/${input.reviewId}`);
            return successResponse(resp.data, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'submit_finding': {
            if (deploymentMode !== 'governance-admin' && deploymentMode !== 'full-admin')
              throw new DeploymentModeError('iga_security_reviews/submit_finding', deploymentMode, 'governance-admin');
            if (!input.reviewId || !input.finding || !input.notes)
              return errorResponse(new Error('reviewId, finding, and notes required'));
            const body: any = { finding: input.finding, notes: input.notes };
            if (input.recommendedAction) body.recommendedAction = input.recommendedAction;
            const confirmParams = { reviewId: input.reviewId, finding: input.finding };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_security_reviews/submit_finding', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'SUBMIT_FINDING', ...confirmParams, notes: input.notes }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_security_reviews/submit_finding', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.post<any>(`/governance/api/v1/security-reviews/${input.reviewId}/finding`, body);
            auditLogger.logMutation('iga_security_reviews/submit_finding', 'submit_finding', 'security_reviews', input.reviewId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
            return successResponse({ success: true, reviewId: input.reviewId, finding: input.finding, oktaRequestId: resp.oktaRequestId });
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
