import { z } from 'zod';
import type { OktaApiClient } from '../api/client.js';
import type { ToolRegistration } from '../util/types.js';
import { successResponse, errorResponse } from '../util/response.js';

const inputSchema = z.object({
  userId: z.string().describe('User ID to investigate.'),
  depth: z.enum(['summary', 'detailed', 'full']).optional().default('summary').describe('Investigation depth.'),
});

export function getInvestigateTools(client: OktaApiClient): ToolRegistration[] {
  return [{
    name: 'iga_investigate_user_access',
    description: 'Investigate a user\'s access across the organization. Fans out to multiple APIs.',
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = inputSchema.parse(params);
        const { userId, depth } = input;

        // Summary: user + groups + apps (parallel)
        const [userResp, groupsResp, appsResp] = await Promise.all([
          client.get<any>(`/api/v1/users/${userId}`),
          client.get<any[]>(`/api/v1/users/${userId}/groups`),
          client.get<any[]>(`/api/v1/users/${userId}/appLinks`),
        ]);

        const result: any = {
          user: userResp.data,
          groups: groupsResp.data,
          apps: appsResp.data,
        };

        if (depth === 'detailed' || depth === 'full') {
          const [grantsResp, pendingResp] = await Promise.all([
            client.get<any[]>('/governance/api/v1/grants', { userId }),
            client.get<any[]>('/governance/api/v1/access-requests', { requesterId: userId, status: 'PENDING' }),
          ]);
          result.grants = grantsResp.data;
          result.pendingRequests = pendingResp.data;
        }

        if (depth === 'full') {
          const sodResp = await client.post<any>('/governance/api/v1/sod/violations/detect', {
            scope: 'user',
            userId,
          });
          result.sodViolations = sodResp.data;
        }

        return successResponse(result);
      } catch (err) {
        return errorResponse(err);
      }
    },
  }];
}
