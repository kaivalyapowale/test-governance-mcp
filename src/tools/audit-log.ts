import { z } from 'zod';
import type { ToolRegistration } from '../util/types.js';
import type { StateRepository } from '../state/repository.js';
import { successResponse, errorResponse } from '../util/response.js';

const inputSchema = z.object({
  toolName: z.string().optional().describe('Filter by tool name.'),
  resourceType: z.string().optional().describe('Filter by resource type.'),
  since: z.string().optional().describe('ISO 8601 timestamp to filter from.'),
  limit: z.number().min(1).max(200).optional().default(50),
});

export function getAuditTools(stateRepo: StateRepository): ToolRegistration[] {
  return [{
    name: 'iga_get_audit_log',
    description: 'Query the local mutation audit log. Returns mutations logged by this MCP server.',
    accessLevel: 'read',
    inputSchema,
    handler: async (params: unknown) => {
      try {
        const input = inputSchema.parse(params);
        const entries = stateRepo.getMutations({
          toolName: input.toolName,
          resourceType: input.resourceType,
          since: input.since,
        });
        const limited = entries.slice(0, input.limit);
        return successResponse(limited, { truncated: limited.length < entries.length });
      } catch (err) {
        return errorResponse(err);
      }
    },
  }];
}
