import { z } from 'zod';
import type { OktaApiClient } from '../api/client.js';
import type { ToolRegistration } from '../util/types.js';
import { successResponse, paginatedResponse, errorResponse } from '../util/response.js';

const inputSchema = z.object({
  action: z.enum(['list', 'get']).describe('list: list resource collections; get: get collection by ID'),
  collectionId: z.string().optional().describe('Resource collection ID. Required for get.'),
  search: z.string().optional().describe('Search term (action=list).'),
  limit: z.number().min(1).max(200).optional().default(20),
  cursor: z.string().optional(),
});

export function getCollectionTools(client: OktaApiClient): ToolRegistration[] {
  return [{
    name: 'iga_resource_collections',
    description: 'Manage OIG resource collections. Actions: list: list resource collections; get: get collection by ID',
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = inputSchema.parse(params);
        switch (input.action) {
          case 'list': {
            const resp = await client.get<any[]>('/governance/api/v1/resource-collections', {
              search: input.search, limit: input.limit, after: input.cursor,
            });
            return paginatedResponse(resp.data, undefined, resp.nextCursor, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
          }
          case 'get': {
            if (!input.collectionId) return errorResponse(new Error('collectionId required for get'));
            const resp = await client.get<any>(`/governance/api/v1/resource-collections/${input.collectionId}`);
            return successResponse(resp.data, { cached: resp.cached, rateLimitInfo: resp.rateLimitInfo });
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
