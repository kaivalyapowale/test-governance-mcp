import { z } from 'zod';
import type { OktaApiClient } from '../api/client.js';
import type { ToolRegistration } from '../util/types.js';
import { successResponse, paginatedResponse, errorResponse } from '../util/response.js';
import { getCurrentSession } from '../auth/session-context.js';

export function getDelegatedTools(client: OktaApiClient): ToolRegistration[] {
  return [
    // 1. View own profile
    {
      name: 'okta_my_profile',
      description: 'View your own Okta user profile.',
      accessLevel: 'delegated',
      inputSchema: z.object({}),
      handler: async () => {
        try {
          const { accessToken } = getCurrentSession();
          const resp = await client.getAs<any>(accessToken, '/api/v1/users/me');
          return successResponse(resp.data, { cached: false, rateLimitInfo: resp.rateLimitInfo });
        } catch (err) {
          return errorResponse(err);
        }
      },
    },

    // 2. View own groups
    {
      name: 'okta_my_groups',
      description: 'List groups you belong to.',
      accessLevel: 'delegated',
      inputSchema: z.object({
        limit: z.number().min(1).max(200).optional().default(20),
        cursor: z.string().optional(),
      }),
      handler: async (params: unknown) => {
        try {
          const { accessToken } = getCurrentSession();
          const input = z
            .object({
              limit: z.number().min(1).max(200).optional().default(20),
              cursor: z.string().optional(),
            })
            .parse(params);
          const resp = await client.getAs<any[]>(accessToken, '/api/v1/users/me/groups', {
            limit: input.limit,
            after: input.cursor,
          });
          const groups = (resp.data ?? []).map((g: any) => ({
            id: g.id,
            name: g.profile?.name,
            type: g.type,
            description: g.profile?.description,
          }));
          return paginatedResponse(groups, undefined, resp.nextCursor, {
            cached: false,
            rateLimitInfo: resp.rateLimitInfo,
          });
        } catch (err) {
          return errorResponse(err);
        }
      },
    },

    // 3. View own apps
    {
      name: 'okta_my_apps',
      description: 'List applications assigned to you.',
      accessLevel: 'delegated',
      inputSchema: z.object({}),
      handler: async () => {
        try {
          const { accessToken } = getCurrentSession();
          const resp = await client.getAs<any[]>(accessToken, '/api/v1/users/me/appLinks');
          return successResponse(resp.data, { cached: false, rateLimitInfo: resp.rateLimitInfo });
        } catch (err) {
          return errorResponse(err);
        }
      },
    },

    // 4. Full picture of own access (fan-out)
    {
      name: 'iga_my_access',
      description:
        'View a complete summary of your access: profile, groups, apps, and active entitlement grants.',
      accessLevel: 'delegated',
      inputSchema: z.object({}),
      handler: async () => {
        try {
          const { accessToken, userId } = getCurrentSession();
          const [userResp, groupsResp, appsResp, grantsResp] = await Promise.all([
            client.getAs<any>(accessToken, '/api/v1/users/me'),
            client.getAs<any[]>(accessToken, '/api/v1/users/me/groups'),
            client.getAs<any[]>(accessToken, '/api/v1/users/me/appLinks'),
            client
              .getAs<any[]>(accessToken, '/governance/api/v1/grants', { userId })
              .catch(() => ({ data: [] })),
          ]);
          return successResponse({
            user: userResp.data,
            groups: (groupsResp.data ?? []).map((g: any) => ({
              id: g.id,
              name: g.profile?.name,
              type: g.type,
            })),
            apps: appsResp.data,
            grants: grantsResp.data,
          });
        } catch (err) {
          return errorResponse(err);
        }
      },
    },

    // 5. Browse access catalog (scoped to user)
    {
      name: 'iga_catalog_browse',
      description:
        'Browse the access catalog to discover apps and entitlements you can request access to.',
      accessLevel: 'delegated',
      inputSchema: z.object({
        parentEntryId: z.string().optional().describe('Parent entry ID to browse sub-items under an app.'),
        match: z.string().optional().describe('Fuzzy name search.'),
        limit: z.number().min(1).max(200).optional().default(20),
        cursor: z.string().optional(),
      }),
      handler: async (params: unknown) => {
        try {
          const { accessToken, userId } = getCurrentSession();
          const input = z
            .object({
              parentEntryId: z.string().optional(),
              match: z.string().optional(),
              limit: z.number().min(1).max(200).optional().default(20),
              cursor: z.string().optional(),
            })
            .parse(params);
          const resp = await client.getAs<any[]>(
            accessToken,
            `/governance/api/v1/catalogs/default/user/${userId}/entries`,
            {
              parentEntryId: input.parentEntryId,
              match: input.match,
              limit: input.limit,
              after: input.cursor,
            },
          );
          return paginatedResponse(resp.data, undefined, resp.nextCursor, {
            cached: false,
            rateLimitInfo: resp.rateLimitInfo,
          });
        } catch (err) {
          return errorResponse(err);
        }
      },
    },

    // 6. Request access (requesterId auto-set)
    {
      name: 'iga_request_access',
      description: 'Submit an access request for an app entitlement on your behalf.',
      accessLevel: 'delegated',
      inputSchema: z.object({
        appInstanceId: z.string().describe('App instance ID to request access for.'),
        entitlementId: z.string().describe('Entitlement ID to request.'),
        justification: z.string().describe('Business justification for the access request.'),
        duration: z.string().optional().describe('Requested access duration (ISO 8601, e.g., "P30D").'),
      }),
      handler: async (params: unknown) => {
        try {
          const { accessToken, userId } = getCurrentSession();
          const input = z
            .object({
              appInstanceId: z.string(),
              entitlementId: z.string(),
              justification: z.string(),
              duration: z.string().optional(),
            })
            .parse(params);
          const body: Record<string, unknown> = {
            requesterId: userId,
            appInstanceId: input.appInstanceId,
            entitlementId: input.entitlementId,
            justification: input.justification,
          };
          if (input.duration) body.duration = input.duration;
          const resp = await client.postAs<any>(
            accessToken,
            '/governance/api/v1/access-requests',
            body,
          );
          return successResponse(resp.data, { cached: false, rateLimitInfo: resp.rateLimitInfo });
        } catch (err) {
          return errorResponse(err);
        }
      },
    },

    // 7. List own access requests
    {
      name: 'iga_my_requests',
      description: 'List your own access requests and their status.',
      accessLevel: 'delegated',
      inputSchema: z.object({
        status: z
          .enum(['PENDING', 'APPROVED', 'DENIED', 'CANCELLED'])
          .optional()
          .describe('Filter by request status.'),
        limit: z.number().min(1).max(200).optional().default(20),
        cursor: z.string().optional(),
      }),
      handler: async (params: unknown) => {
        try {
          const { accessToken, userId } = getCurrentSession();
          const input = z
            .object({
              status: z.enum(['PENDING', 'APPROVED', 'DENIED', 'CANCELLED']).optional(),
              limit: z.number().min(1).max(200).optional().default(20),
              cursor: z.string().optional(),
            })
            .parse(params);
          const resp = await client.getAs<any[]>(
            accessToken,
            '/governance/api/v1/access-requests',
            {
              requesterId: userId,
              status: input.status,
              limit: input.limit,
              after: input.cursor,
            },
          );
          return paginatedResponse(resp.data, undefined, resp.nextCursor, {
            cached: false,
            rateLimitInfo: resp.rateLimitInfo,
          });
        } catch (err) {
          return errorResponse(err);
        }
      },
    },

    // 8. List pending certification review items assigned to user
    {
      name: 'iga_my_pending_reviews',
      description: 'List certification campaign review items assigned to you that are pending your decision.',
      accessLevel: 'delegated',
      inputSchema: z.object({
        campaignId: z
          .string()
          .optional()
          .describe('Filter to a specific campaign. If omitted, searches all active campaigns.'),
        limit: z.number().min(1).max(200).optional().default(20),
        cursor: z.string().optional(),
      }),
      handler: async (params: unknown) => {
        try {
          const { accessToken, userId } = getCurrentSession();
          const input = z
            .object({
              campaignId: z.string().optional(),
              limit: z.number().min(1).max(200).optional().default(20),
              cursor: z.string().optional(),
            })
            .parse(params);

          if (input.campaignId) {
            // Query a specific campaign
            const resp = await client.getAs<any[]>(
              accessToken,
              `/governance/api/v1/campaigns/${input.campaignId}/items`,
              {
                reviewerId: userId,
                itemDecision: 'PENDING',
                limit: input.limit,
                after: input.cursor,
              },
            );
            return paginatedResponse(resp.data, undefined, resp.nextCursor, {
              cached: false,
              rateLimitInfo: resp.rateLimitInfo,
            });
          }

          // Find all active campaigns and aggregate pending items
          const campaignsResp = await client.getAs<any[]>(
            accessToken,
            '/governance/api/v1/campaigns',
            { status: 'ACTIVE', limit: 50 },
          );
          const campaigns = campaignsResp.data ?? [];

          const allItems: any[] = [];
          for (const campaign of campaigns) {
            const itemsResp = await client.getAs<any[]>(
              accessToken,
              `/governance/api/v1/campaigns/${campaign.id}/items`,
              { reviewerId: userId, itemDecision: 'PENDING', limit: input.limit },
            );
            const items = (itemsResp.data ?? []).map((item: any) => ({
              ...item,
              campaignId: campaign.id,
              campaignName: campaign.name,
            }));
            allItems.push(...items);
          }

          return paginatedResponse(allItems.slice(0, input.limit), allItems.length);
        } catch (err) {
          return errorResponse(err);
        }
      },
    },

    // 9. Submit a certification review decision
    {
      name: 'iga_submit_review_decision',
      description:
        'Submit your decision (APPROVE or REVOKE) on a certification campaign review item assigned to you.',
      accessLevel: 'delegated',
      inputSchema: z.object({
        campaignId: z.string().describe('Campaign ID.'),
        itemId: z.string().describe('Review item ID.'),
        decision: z.enum(['APPROVE', 'REVOKE']).describe('Your decision.'),
        justification: z.string().describe('Justification for your decision.'),
      }),
      handler: async (params: unknown) => {
        try {
          const { accessToken } = getCurrentSession();
          const input = z
            .object({
              campaignId: z.string(),
              itemId: z.string(),
              decision: z.enum(['APPROVE', 'REVOKE']),
              justification: z.string(),
            })
            .parse(params);
          const resp = await client.postAs<any>(
            accessToken,
            `/governance/api/v1/campaigns/${input.campaignId}/items/${input.itemId}/decision`,
            { decision: input.decision, justification: input.justification },
          );
          return successResponse(resp.data, { cached: false, rateLimitInfo: resp.rateLimitInfo });
        } catch (err) {
          return errorResponse(err);
        }
      },
    },
  ];
}
