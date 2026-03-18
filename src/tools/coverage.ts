import { z } from 'zod';
import type { OktaApiClient } from '../api/client.js';
import type { ToolRegistration } from '../util/types.js';
import { successResponse, errorResponse } from '../util/response.js';

const inputSchema = z.object({
  appId: z.string().optional().describe('Specific app ID, or omit for all apps.'),
  limit: z.number().min(1).max(50).optional().default(10),
});

export function getCoverageTools(client: OktaApiClient): ToolRegistration[] {
  return [{
    name: 'iga_access_coverage_report',
    description: 'Generate an access coverage report showing entitlement discovery, policy, and certification status per app.',
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = inputSchema.parse(params);

        let apps: any[];
        if (input.appId) {
          const resp = await client.get<any>(`/api/v1/apps/${input.appId}`);
          apps = [resp.data];
        } else {
          const resp = await client.get<any[]>('/api/v1/apps', { limit: input.limit });
          apps = resp.data;
        }

        const reports = await Promise.all(
          apps.map(async (app: any) => {
            const appId = app.id;
            const appLabel = app.label ?? app.name ?? appId;

            const [entResp, policyResp, certResp] = await Promise.all([
              client.get<any[]>(`/governance/api/v1/apps/${appId}/entitlements`, { limit: 1 }).catch(() => ({ data: [] })),
              client.get<any[]>('/governance/api/v1/policies', { filter: `appId eq "${appId}"` }).catch(() => ({ data: [] })),
              client.get<any[]>('/governance/api/v1/campaigns', { search: appLabel, limit: 1 }).catch(() => ({ data: [] })),
            ]);

            const entitlementsDiscovered = (entResp as any).data?.length > 0;
            const activePolicies = (policyResp as any).data?.length > 0;
            const lastCertification = (certResp as any).data?.[0] ?? null;

            let coverageScore = 0;
            if (entitlementsDiscovered) coverageScore += 33;
            if (activePolicies) coverageScore += 33;
            if (lastCertification) coverageScore += 34;

            return {
              appId,
              appLabel,
              entitlementsDiscovered,
              activePolicies,
              lastCertification: lastCertification?.name ?? null,
              coverageScore,
            };
          }),
        );

        return successResponse(reports);
      } catch (err) {
        return errorResponse(err);
      }
    },
  }];
}
