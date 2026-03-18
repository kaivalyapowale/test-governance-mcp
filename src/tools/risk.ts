import { z } from 'zod';
import type { OktaApiClient } from '../api/client.js';
import type { ToolRegistration } from '../util/types.js';
import { successResponse, errorResponse } from '../util/response.js';

const inputSchema = z.object({
  userId: z.string().describe('User ID to assess risk for.'),
});

export function getRiskTools(client: OktaApiClient): ToolRegistration[] {
  return [{
    name: 'iga_risk_assessment',
    description: 'Assess risk for a user based on grants, login activity, and account status.',
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = inputSchema.parse(params);
        const { userId } = input;
        const twentyFourHoursAgo = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

        const [userResp, grantsResp, failuresResp] = await Promise.all([
          client.get<any>(`/api/v1/users/${userId}`),
          client.get<any[]>('/governance/api/v1/grants', { userId }),
          client.get<any[]>('/api/v1/logs', {
            filter: `actor.id eq "${userId}" AND outcome.result eq "FAILURE"`,
            since: twentyFourHoursAgo,
          }),
        ]);

        const user = userResp.data;
        const grants = grantsResp.data ?? [];
        const failures = failuresResp.data ?? [];

        let score = 0;
        const factors: Array<{ signal: string; weight: number; detail: string }> = [];
        const recommendations: string[] = [];

        // Suspended/deprovisioned with active grants
        if (
          (user.status === 'SUSPENDED' || user.status === 'DEPROVISIONED') &&
          grants.length > 0
        ) {
          score += 40;
          factors.push({
            signal: 'inactive_with_grants',
            weight: 40,
            detail: `User is ${user.status} but has ${grants.length} active grants`,
          });
          recommendations.push('Review and revoke grants for inactive user');
        }

        // >20 active grants
        if (grants.length > 20) {
          score += 25;
          factors.push({
            signal: 'excessive_grants',
            weight: 25,
            detail: `User has ${grants.length} active grants (threshold: 20)`,
          });
          recommendations.push('Review grants for least-privilege compliance');
        }

        // >5 auth failures in 24h
        if (failures.length > 5) {
          score += 25;
          factors.push({
            signal: 'auth_failures',
            weight: 25,
            detail: `${failures.length} authentication failures in the last 24 hours`,
          });
          recommendations.push('Investigate authentication failures');
        }

        // No login in 90+ days with active grants
        const lastLogin = user.lastLogin ? new Date(user.lastLogin) : null;
        const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 3600 * 1000);
        if ((!lastLogin || lastLogin < ninetyDaysAgo) && grants.length > 0) {
          score += 20;
          factors.push({
            signal: 'dormant_with_grants',
            weight: 20,
            detail: `No login in 90+ days but has ${grants.length} active grants`,
          });
          recommendations.push('Consider deprovisioning dormant user or revoking grants');
        }

        let riskLevel: string;
        if (score >= 60) riskLevel = 'critical';
        else if (score >= 40) riskLevel = 'high';
        else if (score >= 20) riskLevel = 'medium';
        else riskLevel = 'low';

        return successResponse({ riskLevel, score, factors, recommendations });
      } catch (err) {
        return errorResponse(err);
      }
    },
  }];
}
