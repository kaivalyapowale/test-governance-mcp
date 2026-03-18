import { z } from 'zod';
import type { OktaApiClient } from '../api/client.js';
import type { ToolRegistration } from '../util/types.js';
import { successResponse, paginatedResponse, errorResponse } from '../util/response.js';

const inputSchema = z.object({
  action: z.enum(['list', 'get']).describe('list: list apps; get: get app by ID'),
  appId: z.string().optional().describe('App ID. Required for get.'),
  search: z.string().optional().describe('Label prefix search (action=list, maps to q).'),
  filter: z.string().optional().describe('Okta filter expression (action=list).'),
  limit: z.number().min(1).max(200).optional().default(20),
  cursor: z.string().optional(),
});

export function getAppTools(client: OktaApiClient): ToolRegistration[] {
  return [
    {
      name: 'okta_apps',
      description: 'Manage Okta applications. Actions: list: list apps; get: get app by ID',
      accessLevel: 'read',
      inputSchema,
      handler: async (params: unknown) => {
        try {
          const input = inputSchema.parse(params);
          switch (input.action) {
            case 'list': {
              const resp = await client.get<any[]>('/api/v1/apps', {
                q: input.search,
                filter: input.filter,
                limit: input.limit,
                after: input.cursor,
              });
              return paginatedResponse(resp.data, undefined, resp.nextCursor, {
                cached: resp.cached,
                rateLimitInfo: resp.rateLimitInfo,
              });
            }
            case 'get': {
              if (!input.appId) return errorResponse(new Error('appId required for get'));
              const resp = await client.get<any>(`/api/v1/apps/${input.appId}`);
              return successResponse(resp.data, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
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
