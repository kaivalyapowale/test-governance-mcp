import { z } from 'zod';
import type { OktaApiClient } from '../api/client.js';
import type { ToolRegistration } from '../util/types.js';
import { successResponse, errorResponse } from '../util/response.js';

const GOVERNANCE_EVENT_TYPES = new Set([
  'group.user_membership.add',
  'group.user_membership.remove',
  'application.user_membership.add',
  'application.user_membership.remove',
  'user.lifecycle.activate',
  'user.lifecycle.deactivate',
  'user.lifecycle.suspend',
  'user.lifecycle.unsuspend',
  'user.lifecycle.reactivate',
  'policy.evaluate_sign_on',
]);

const inputSchema = z.object({
  userId: z.string().describe('User ID to explain changes for.'),
  since: z.string().describe('ISO 8601 timestamp to start from.'),
  until: z.string().optional().describe('ISO 8601 timestamp to end at (default: now).'),
});

export function getExplainChangesTools(client: OktaApiClient): ToolRegistration[] {
  return [{
    name: 'iga_explain_access_changes',
    description: 'Explain access changes for a user over a time period using Okta system logs.',
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = inputSchema.parse(params);
        const until = input.until ?? new Date().toISOString();
        const filter = `actor.id eq "${input.userId}" OR target.id eq "${input.userId}"`;

        const resp = await client.get<any[]>('/api/v1/logs', {
          filter,
          since: input.since,
          until,
        });

        const events = resp.data.filter(
          (e: any) =>
            GOVERNANCE_EVENT_TYPES.has(e.eventType) ||
            (e.eventType && e.eventType.startsWith('user.lifecycle.')),
        );

        let additions = 0;
        let removals = 0;
        let lifecycleChanges = 0;

        for (const e of events) {
          if (e.eventType?.includes('.add')) additions++;
          else if (e.eventType?.includes('.remove')) removals++;
          else if (e.eventType?.startsWith('user.lifecycle.')) lifecycleChanges++;
        }

        return successResponse({
          events,
          summary: { additions, removals, lifecycleChanges },
        });
      } catch (err) {
        return errorResponse(err);
      }
    },
  }];
}
