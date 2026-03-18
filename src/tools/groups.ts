import { z } from 'zod';
import type { OktaApiClient } from '../api/client.js';
import type { ToolRegistration } from '../util/types.js';
import {
  successResponse,
  paginatedResponse,
  errorResponse,
} from '../util/response.js';

const inputSchema = z.object({
  action: z.enum(['list', 'get', 'members']).describe(
    'list: list groups; get: get a group by ID; members: list group members',
  ),
  groupId: z.string().optional().describe('Group ID. Required for get and members.'),
  search: z.string().optional().describe('Name prefix search (action=list, maps to q).'),
  filter: z.string().optional().describe('Okta filter expression (action=list).'),
  type: z
    .enum(['OKTA_GROUP', 'APP_GROUP', 'BUILT_IN'])
    .optional()
    .describe('Filter by group type (action=list).'),
  limit: z.number().min(1).max(200).optional().default(20),
  cursor: z.string().optional(),
});

function summarizeGroup(g: any) {
  return {
    id: g.id,
    name: g.profile?.name,
    type: g.type,
    description: g.profile?.description,
  };
}

function summarizeUser(u: any) {
  return {
    id: u.id,
    login: u.profile?.login,
    email: u.profile?.email,
    firstName: u.profile?.firstName,
    lastName: u.profile?.lastName,
    status: u.status,
  };
}

export function getGroupTools(client: OktaApiClient): ToolRegistration[] {
  return [
    {
      name: 'okta_groups',
      description: 'Manage Okta groups. Actions: list: list groups; get: get group by ID; members: list group members',
      accessLevel: 'read',
      inputSchema,
      handler: async (params: unknown) => {
        try {
          const input = inputSchema.parse(params);
          switch (input.action) {
            case 'list': {
              const resp = await client.get<any[]>('/api/v1/groups', {
                q: input.search,
                filter: input.filter,
                type: input.type,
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
            case 'get': {
              if (!input.groupId) return errorResponse(new Error('groupId required for get'));
              const resp = await client.get<any>(`/api/v1/groups/${input.groupId}`);
              return successResponse(resp.data, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
            }
            case 'members': {
              if (!input.groupId) return errorResponse(new Error('groupId required for members'));
              const resp = await client.get<any[]>(`/api/v1/groups/${input.groupId}/users`, {
                limit: input.limit,
                after: input.cursor,
              });
              return paginatedResponse(
                resp.data.map(summarizeUser),
                undefined,
                resp.nextCursor,
                { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo },
              );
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
