import { z } from 'zod';
import type { OktaApiClient } from '../api/client.js';
import type { ToolRegistration } from '../util/types.js';
import { paginatedResponse, errorResponse } from '../util/response.js';

const inputSchema = z.object({
  userId: z.string().optional().describe('User ID for user-scoped catalog view. Omit for admin view.'),
  parentEntryId: z.string().optional().describe('Parent entry ID for sub-items under an app.'),
  match: z.string().optional().describe('Fuzzy name search.'),
  limit: z.number().min(1).max(200).optional().default(20),
  cursor: z.string().optional(),
});

export function getCatalogTools(client: OktaApiClient): ToolRegistration[] {
  return [{
    name: 'iga_list_catalog_entries',
    description: 'List OIG catalog entries. Supports admin view and user-scoped view.',
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = inputSchema.parse(params);
        const path = input.userId
          ? `/governance/api/v1/catalogs/default/user/${input.userId}/entries`
          : '/governance/api/v1/catalogs/default/entries';
        const resp = await client.get<any[]>(path, {
          parentEntryId: input.parentEntryId,
          match: input.match,
          limit: input.limit,
          after: input.cursor,
        });
        return paginatedResponse(resp.data, undefined, resp.nextCursor, {
          cached: resp.cached,
          rateLimitInfo: resp.rateLimitInfo,
        });
      } catch (err) {
        return errorResponse(err);
      }
    },
  }];
}
