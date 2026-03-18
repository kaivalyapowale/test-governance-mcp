import { z } from 'zod';
import type { OktaApiClient } from '../api/client.js';
import type { ToolRegistration } from '../util/types.js';
import { successResponse, errorResponse } from '../util/response.js';

const inputSchema = z.object({});

export function getDashboardTools(client: OktaApiClient): ToolRegistration[] {
  return [{
    name: 'iga_governance_dashboard',
    description: 'Get a governance dashboard overview with counts of active campaigns, pending requests, open reviews, and SoD violations.',
    accessLevel: 'read',
    inputSchema,
    handler: async (_params: unknown) => {
      try {
        const [campaignsResp, requestsResp, reviewsResp, sodResp] = await Promise.all([
          client.get<any[]>('/governance/api/v1/campaigns', { status: 'ACTIVE', limit: 1 }),
          client.get<any[]>('/governance/api/v1/access-requests', { status: 'PENDING', limit: 1 }),
          client.get<any[]>('/governance/api/v1/security-reviews', { status: 'OPEN', limit: 1 }),
          client.post<any>('/governance/api/v1/sod/violations/detect', { scope: 'org' }),
        ]);

        return successResponse({
          activeCampaigns: campaignsResp.data?.length ?? 0,
          pendingAccessRequests: requestsResp.data?.length ?? 0,
          openSecurityReviews: reviewsResp.data?.length ?? 0,
          sodViolations: Array.isArray(sodResp.data) ? sodResp.data.length : (sodResp.data?.count ?? 0),
        });
      } catch (err) {
        return errorResponse(err);
      }
    },
  }];
}
