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
  { name: 'list', description: 'list campaigns', minMode: 'read-only' },
  { name: 'get', description: 'get campaign details', minMode: 'read-only' },
  { name: 'create', description: 'create a campaign (requires confirmation)', minMode: 'governance-admin' },
  { name: 'launch', description: 'launch a campaign (requires confirmation)', minMode: 'governance-admin' },
  { name: 'list_items', description: 'list campaign items', minMode: 'read-only' },
  { name: 'submit_decision', description: 'submit decision on a campaign item (requires confirmation)', minMode: 'governance-admin' },
  { name: 'close', description: 'close a campaign (requires confirmation)', minMode: 'governance-admin' },
  { name: 'archive', description: 'archive a campaign (requires confirmation)', minMode: 'governance-admin' },
];

const PARAM_ACTIONS: ParamActionMap = {
  campaignId: ['get', 'launch', 'list_items', 'submit_decision', 'close', 'archive'],
  search: ['list'],
  status: ['list'],
  campaignType: ['create'],
  name: ['create'],
  description: ['create'],
  scope: ['create'],
  reviewerConfig: ['create'],
  scheduleConfig: ['create'],
  itemId: ['submit_decision'],
  decision: ['submit_decision'],
  justification: ['submit_decision'],
  itemDecision: ['list_items'],
  reviewerId: ['list_items'],
  confirmationToken: ['create', 'launch', 'submit_decision', 'close', 'archive'],
  limit: ['list', 'list_items'],
  cursor: ['list', 'list_items'],
};

const fullInputSchema = z.object({
  action: z.enum(['list', 'get', 'create', 'launch', 'list_items', 'submit_decision', 'close', 'archive']),
  campaignId: z.string().optional().describe('Campaign ID.'),
  search: z.string().optional().describe('Search term (action=list).'),
  status: z.enum(['DRAFT', 'ACTIVE', 'CLOSED', 'ARCHIVED']).optional().describe('Filter by status (action=list).'),
  campaignType: z.enum(['USER_REVIEW', 'APP_REVIEW', 'ENTITLEMENT_REVIEW']).optional().describe('Campaign type (action=create).'),
  name: z.string().optional().describe('Campaign name. Required for create.'),
  description: z.string().optional().describe('Campaign description.'),
  scope: z.string().optional().describe('JSON string of campaign scope.'),
  reviewerConfig: z.string().optional().describe('JSON string of reviewer config.'),
  scheduleConfig: z.string().optional().describe('JSON string of schedule config.'),
  itemId: z.string().optional().describe('Campaign item ID (action=submit_decision).'),
  decision: z.enum(['APPROVE', 'REVOKE']).optional().describe('Decision (action=submit_decision).'),
  justification: z.string().optional().describe('Justification (action=submit_decision).'),
  itemDecision: z.enum(['PENDING', 'APPROVED', 'REVOKED']).optional().describe('Filter items by decision.'),
  reviewerId: z.string().optional().describe('Filter items by reviewer ID.'),
  confirmationToken: z.string().optional().describe('Confirmation token for write actions.'),
  limit: z.number().min(1).max(200).optional().default(20),
  cursor: z.string().optional(),
});

export function getCampaignTools(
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
    name: 'iga_campaigns',
    description: 'Manage OIG certification campaigns. Actions: ' + buildActionDescription(allowed),
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = fullInputSchema.parse(params);
        const requireMode = (tool: string, required: string) => {
          if (deploymentMode !== 'governance-admin' && deploymentMode !== 'full-admin')
            throw new DeploymentModeError(tool, deploymentMode, required);
        };

        switch (input.action) {
          case 'list': {
            const resp = await client.get<any[]>('/governance/api/v1/campaigns', {
              search: input.search, status: input.status, limit: input.limit, after: input.cursor,
            });
            return paginatedResponse(resp.data, undefined, resp.nextCursor, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'get': {
            if (!input.campaignId) return errorResponse(new Error('campaignId required'));
            const resp = await client.get<any>(`/governance/api/v1/campaigns/${input.campaignId}`);
            return successResponse(resp.data, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'create': {
            requireMode('iga_campaigns/create', 'governance-admin');
            if (!input.name || !input.campaignType) return errorResponse(new Error('name and campaignType required'));
            const body: any = { name: input.name, campaignType: input.campaignType };
            if (input.description) body.description = input.description;
            if (input.scope) body.scope = JSON.parse(input.scope);
            if (input.reviewerConfig) body.reviewerConfig = JSON.parse(input.reviewerConfig);
            if (input.scheduleConfig) body.scheduleConfig = JSON.parse(input.scheduleConfig);
            const confirmParams = { name: input.name, campaignType: input.campaignType };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_campaigns/create', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'CREATE_CAMPAIGN', ...body }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_campaigns/create', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.post<any>('/governance/api/v1/campaigns', body);
            auditLogger.logMutation('iga_campaigns/create', 'create', 'campaigns', resp.data?.id, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
            return successResponse(resp.data, { rateLimitInfo: resp.rateLimitInfo });
          }
          case 'launch': {
            requireMode('iga_campaigns/launch', 'governance-admin');
            if (!input.campaignId) return errorResponse(new Error('campaignId required'));
            const confirmParams = { campaignId: input.campaignId };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_campaigns/launch', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'LAUNCH_CAMPAIGN', campaignId: input.campaignId }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_campaigns/launch', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.post<any>(`/governance/api/v1/campaigns/${input.campaignId}/launch`, {});
            auditLogger.logMutation('iga_campaigns/launch', 'launch', 'campaigns', input.campaignId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
            return successResponse({ success: true, campaignId: input.campaignId, oktaRequestId: resp.oktaRequestId });
          }
          case 'list_items': {
            if (!input.campaignId) return errorResponse(new Error('campaignId required'));
            const resp = await client.get<any[]>(`/governance/api/v1/campaigns/${input.campaignId}/items`, {
              itemDecision: input.itemDecision, reviewerId: input.reviewerId, limit: input.limit, after: input.cursor,
            });
            return paginatedResponse(resp.data, undefined, resp.nextCursor, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'submit_decision': {
            requireMode('iga_campaigns/submit_decision', 'governance-admin');
            if (!input.campaignId || !input.itemId || !input.decision || !input.justification)
              return errorResponse(new Error('campaignId, itemId, decision, and justification required'));
            const confirmParams = { campaignId: input.campaignId, itemId: input.itemId, decision: input.decision };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_campaigns/submit_decision', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'SUBMIT_DECISION', ...confirmParams, justification: input.justification }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_campaigns/submit_decision', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.post<any>(
              `/governance/api/v1/campaigns/${input.campaignId}/items/${input.itemId}/decision`,
              { decision: input.decision, justification: input.justification },
            );
            auditLogger.logMutation('iga_campaigns/submit_decision', 'submit_decision', 'campaign_items', input.itemId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
            return successResponse({ success: true, ...confirmParams, oktaRequestId: resp.oktaRequestId });
          }
          case 'close': {
            requireMode('iga_campaigns/close', 'governance-admin');
            if (!input.campaignId) return errorResponse(new Error('campaignId required'));
            const confirmParams = { campaignId: input.campaignId };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_campaigns/close', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'CLOSE_CAMPAIGN', campaignId: input.campaignId }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_campaigns/close', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.post<any>(`/governance/api/v1/campaigns/${input.campaignId}/close`, {});
            auditLogger.logMutation('iga_campaigns/close', 'close', 'campaigns', input.campaignId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
            return successResponse({ success: true, campaignId: input.campaignId, oktaRequestId: resp.oktaRequestId });
          }
          case 'archive': {
            requireMode('iga_campaigns/archive', 'governance-admin');
            if (!input.campaignId) return errorResponse(new Error('campaignId required'));
            const confirmParams = { campaignId: input.campaignId };
            if (!input.confirmationToken) {
              const { token, expiresAt } = generateToken('iga_campaigns/archive', confirmParams, confirmationSecret);
              return confirmationResponse({ action: 'ARCHIVE_CAMPAIGN', campaignId: input.campaignId }, token, expiresAt);
            }
            validateToken(input.confirmationToken, 'iga_campaigns/archive', confirmParams, confirmationSecret, stateRepo);
            const tokenSig = extractTokenSig(input.confirmationToken);
            const resp = await client.post<any>(`/governance/api/v1/campaigns/${input.campaignId}/archive`, {});
            auditLogger.logMutation('iga_campaigns/archive', 'archive', 'campaigns', input.campaignId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
            return successResponse({ success: true, campaignId: input.campaignId, oktaRequestId: resp.oktaRequestId });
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
