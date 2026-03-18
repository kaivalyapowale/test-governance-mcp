import { z } from 'zod';
import type { OktaApiClient } from '../api/client.js';
import type { ToolRegistration } from '../util/types.js';
import type { AuditLogger } from '../util/audit.js';
import type { DeploymentMode } from '../config.js';
import type { StateRepository } from '../state/repository.js';
import { DeploymentModeError } from '../util/errors.js';
import {
  successResponse,
  paginatedResponse,
  confirmationResponse,
  errorResponse,
} from '../util/response.js';
import { generateToken, validateToken, extractTokenSig } from '../util/confirmation.js';
import {
  type ActionDef,
  type ParamActionMap,
  filterActions,
  actionNames,
  buildActionDescription,
  filterParams,
  narrowSchema,
} from '../util/action-filter.js';

const ALL_ACTIONS: readonly ActionDef[] = [
  { name: 'list', description: 'list users', minMode: 'read-only' },
  { name: 'get', description: 'get a user by ID', minMode: 'read-only' },
  { name: 'groups', description: "list a user's groups", minMode: 'read-only' },
  { name: 'apps', description: "list a user's app links", minMode: 'read-only' },
  {
    name: 'lifecycle',
    description: 'perform lifecycle action (activate/deactivate/suspend/unsuspend/reactivate/unlock, requires confirmation)',
    minMode: 'full-admin',
  },
  {
    name: 'assign_to_group',
    description: 'assign user to a group (requires confirmation)',
    minMode: 'governance-admin',
  },
  {
    name: 'remove_from_group',
    description: 'remove user from a group (destructive, requires confirmation)',
    minMode: 'full-admin',
  },
  {
    name: 'assign_to_app',
    description: 'assign user to an app (requires confirmation)',
    minMode: 'governance-admin',
  },
  {
    name: 'remove_from_app',
    description: 'remove user from an app (destructive, requires confirmation)',
    minMode: 'full-admin',
  },
];

const PARAM_ACTIONS: ParamActionMap = {
  userId: ['get', 'groups', 'apps', 'lifecycle', 'assign_to_group', 'remove_from_group', 'assign_to_app', 'remove_from_app'],
  filter: ['list'],
  search: ['list'],
  groupId: ['assign_to_group', 'remove_from_group'],
  appId: ['assign_to_app', 'remove_from_app'],
  lifecycleAction: ['lifecycle'],
  confirmationToken: ['lifecycle', 'assign_to_group', 'remove_from_group', 'assign_to_app', 'remove_from_app'],
  limit: ['list', 'groups'],
  cursor: ['list', 'groups'],
};

const fullInputSchema = z.object({
  action: z.enum(['list', 'get', 'groups', 'apps', 'lifecycle', 'assign_to_group', 'remove_from_group', 'assign_to_app', 'remove_from_app']),
  userId: z.string().optional().describe('User ID. Required for get/groups/apps/lifecycle and assignment actions.'),
  filter: z.string().optional().describe('Okta filter expression (action=list).'),
  search: z.string().optional().describe('Okta search expression (action=list).'),
  groupId: z.string().optional().describe('Group ID for assign_to_group/remove_from_group.'),
  appId: z.string().optional().describe('App ID for assign_to_app/remove_from_app.'),
  lifecycleAction: z
    .enum(['activate', 'deactivate', 'suspend', 'unsuspend', 'reactivate', 'unlock'])
    .optional()
    .describe('Lifecycle action to perform.'),
  confirmationToken: z.string().optional().describe('Confirmation token for write/destructive actions.'),
  limit: z.number().min(1).max(200).optional().default(20),
  cursor: z.string().optional(),
});

interface UserSummary {
  id: string;
  login: string;
  email: string;
  firstName: string;
  lastName: string;
  status: string;
}

function summarizeUser(u: any): UserSummary {
  return {
    id: u.id,
    login: u.profile?.login,
    email: u.profile?.email,
    firstName: u.profile?.firstName,
    lastName: u.profile?.lastName,
    status: u.status,
  };
}

function summarizeGroup(g: any) {
  return {
    id: g.id,
    name: g.profile?.name,
    type: g.type,
    description: g.profile?.description,
  };
}

export function getUserTools(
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

  return [
    {
      name: 'okta_users',
      description: 'Manage Okta users. Actions: ' + buildActionDescription(allowed),
      accessLevel: 'read',
      inputSchema,
      handler: async (params: unknown) => {
        try {
          const input = fullInputSchema.parse(params);
          switch (input.action) {
            case 'list': {
              const resp = await client.get<any[]>('/api/v1/users', {
                limit: input.limit,
                after: input.cursor,
                filter: input.filter,
                search: input.search,
              });
              return paginatedResponse(
                resp.data.map(summarizeUser),
                undefined,
                resp.nextCursor,
                { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo },
              );
            }
            case 'get': {
              if (!input.userId) return errorResponse(new Error('userId required for get'));
              const resp = await client.get<any>(`/api/v1/users/${input.userId}`);
              return successResponse(resp.data, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
            }
            case 'groups': {
              if (!input.userId) return errorResponse(new Error('userId required for groups'));
              const resp = await client.get<any[]>(`/api/v1/users/${input.userId}/groups`, {
                limit: input.limit,
                after: input.cursor,
              });
              return paginatedResponse(
                resp.data.map(summarizeGroup),
                undefined,
                resp.nextCursor,
                { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo },
              );
            }
            case 'apps': {
              if (!input.userId) return errorResponse(new Error('userId required for apps'));
              const resp = await client.get<any[]>(`/api/v1/users/${input.userId}/appLinks`);
              return successResponse(resp.data, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
            }
            case 'lifecycle': {
              if (deploymentMode !== 'full-admin')
                throw new DeploymentModeError('okta_users/lifecycle', deploymentMode, 'full-admin');
              if (!input.userId) return errorResponse(new Error('userId required'));
              if (!input.lifecycleAction) return errorResponse(new Error('lifecycleAction required'));

              const confirmParams = { userId: input.userId, lifecycleAction: input.lifecycleAction };

              if (!input.confirmationToken) {
                // Fetch user preview
                const userResp = await client.get<any>(`/api/v1/users/${input.userId}`);
                const preview = {
                  action: 'LIFECYCLE',
                  lifecycleAction: input.lifecycleAction,
                  user: summarizeUser(userResp.data),
                };
                const { token, expiresAt } = generateToken('okta_users/lifecycle', confirmParams, confirmationSecret);
                return confirmationResponse(preview, token, expiresAt);
              }

              validateToken(input.confirmationToken, 'okta_users/lifecycle', confirmParams, confirmationSecret, stateRepo);
              const tokenSig = extractTokenSig(input.confirmationToken);
              const resp = await client.post<any>(
                `/api/v1/users/${input.userId}/lifecycle/${input.lifecycleAction}`,
                {},
              );
              auditLogger.logMutation('okta_users/lifecycle', input.lifecycleAction, 'users', input.userId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
              return successResponse({ success: true, userId: input.userId, lifecycleAction: input.lifecycleAction, oktaRequestId: resp.oktaRequestId });
            }
            case 'assign_to_group': {
              if (deploymentMode !== 'governance-admin' && deploymentMode !== 'full-admin')
                throw new DeploymentModeError('okta_users/assign_to_group', deploymentMode, 'governance-admin');
              if (!input.userId || !input.groupId) return errorResponse(new Error('userId and groupId required'));

              const confirmParams = { userId: input.userId, groupId: input.groupId };

              if (!input.confirmationToken) {
                const [userResp, groupResp] = await Promise.all([
                  client.get<any>(`/api/v1/users/${input.userId}`),
                  client.get<any>(`/api/v1/groups/${input.groupId}`),
                ]);
                const preview = {
                  action: 'ASSIGN_TO_GROUP',
                  user: summarizeUser(userResp.data),
                  group: summarizeGroup(groupResp.data),
                };
                const { token, expiresAt } = generateToken('okta_users/assign_to_group', confirmParams, confirmationSecret);
                return confirmationResponse(preview, token, expiresAt);
              }

              validateToken(input.confirmationToken, 'okta_users/assign_to_group', confirmParams, confirmationSecret, stateRepo);
              const tokenSig = extractTokenSig(input.confirmationToken);
              const resp = await client.put<any>(`/api/v1/groups/${input.groupId}/users/${input.userId}`, {});
              auditLogger.logMutation('okta_users/assign_to_group', 'assign', 'groups', input.groupId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
              return successResponse({ success: true, userId: input.userId, groupId: input.groupId, oktaRequestId: resp.oktaRequestId });
            }
            case 'remove_from_group': {
              if (deploymentMode !== 'full-admin')
                throw new DeploymentModeError('okta_users/remove_from_group', deploymentMode, 'full-admin');
              if (!input.userId || !input.groupId) return errorResponse(new Error('userId and groupId required'));

              const confirmParams = { userId: input.userId, groupId: input.groupId };

              if (!input.confirmationToken) {
                const [userResp, groupResp] = await Promise.all([
                  client.get<any>(`/api/v1/users/${input.userId}`),
                  client.get<any>(`/api/v1/groups/${input.groupId}`),
                ]);
                const preview = {
                  action: 'REMOVE_FROM_GROUP',
                  user: summarizeUser(userResp.data),
                  group: summarizeGroup(groupResp.data),
                };
                const { token, expiresAt } = generateToken('okta_users/remove_from_group', confirmParams, confirmationSecret);
                return confirmationResponse(preview, token, expiresAt);
              }

              validateToken(input.confirmationToken, 'okta_users/remove_from_group', confirmParams, confirmationSecret, stateRepo);
              const tokenSig = extractTokenSig(input.confirmationToken);
              const resp = await client.delete(`/api/v1/groups/${input.groupId}/users/${input.userId}`);
              auditLogger.logMutation('okta_users/remove_from_group', 'remove', 'groups', input.groupId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
              return successResponse({ success: true, userId: input.userId, groupId: input.groupId, oktaRequestId: resp.oktaRequestId });
            }
            case 'assign_to_app': {
              if (deploymentMode !== 'governance-admin' && deploymentMode !== 'full-admin')
                throw new DeploymentModeError('okta_users/assign_to_app', deploymentMode, 'governance-admin');
              if (!input.userId || !input.appId) return errorResponse(new Error('userId and appId required'));

              const confirmParams = { userId: input.userId, appId: input.appId };

              if (!input.confirmationToken) {
                const preview = { action: 'ASSIGN_TO_APP', userId: input.userId, appId: input.appId };
                const { token, expiresAt } = generateToken('okta_users/assign_to_app', confirmParams, confirmationSecret);
                return confirmationResponse(preview, token, expiresAt);
              }

              validateToken(input.confirmationToken, 'okta_users/assign_to_app', confirmParams, confirmationSecret, stateRepo);
              const tokenSig = extractTokenSig(input.confirmationToken);
              const resp = await client.post<any>(`/api/v1/apps/${input.appId}/users`, { id: input.userId, scope: 'USER' });
              auditLogger.logMutation('okta_users/assign_to_app', 'assign', 'apps', input.appId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
              return successResponse({ success: true, userId: input.userId, appId: input.appId, oktaRequestId: resp.oktaRequestId });
            }
            case 'remove_from_app': {
              if (deploymentMode !== 'full-admin')
                throw new DeploymentModeError('okta_users/remove_from_app', deploymentMode, 'full-admin');
              if (!input.userId || !input.appId) return errorResponse(new Error('userId and appId required'));

              const confirmParams = { userId: input.userId, appId: input.appId };

              if (!input.confirmationToken) {
                const preview = { action: 'REMOVE_FROM_APP', userId: input.userId, appId: input.appId };
                const { token, expiresAt } = generateToken('okta_users/remove_from_app', confirmParams, confirmationSecret);
                return confirmationResponse(preview, token, expiresAt);
              }

              validateToken(input.confirmationToken, 'okta_users/remove_from_app', confirmParams, confirmationSecret, stateRepo);
              const tokenSig = extractTokenSig(input.confirmationToken);
              const resp = await client.delete(`/api/v1/apps/${input.appId}/users/${input.userId}`);
              auditLogger.logMutation('okta_users/remove_from_app', 'remove', 'apps', input.appId, confirmParams, resp.status, resp.oktaRequestId, tokenSig ?? undefined);
              return successResponse({ success: true, userId: input.userId, appId: input.appId, oktaRequestId: resp.oktaRequestId });
            }
            default:
              return errorResponse(new Error(`Unknown action: ${(input as any).action}`));
          }
        } catch (err) {
          return errorResponse(err);
        }
      },
    },
  ];
}
