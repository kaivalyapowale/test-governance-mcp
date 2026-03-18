import type { z } from 'zod';

export interface ResponseMetadata {
  cached: boolean;
  truncated: boolean;
  totalCount?: number;
  nextCursor?: string;
  rateLimitInfo?: { pool: string; remainingPercent: number; backoffMs?: number };
  consistencyNote?: string;
}

export interface ToolResponse<T = unknown> {
  data: T;
  metadata: ResponseMetadata;
}

export interface ConfirmationRequired<T = unknown> {
  status: 'requires_confirmation';
  preview: T;
  confirmationToken: string;
  expiresAt: string;
}

export interface ToolError {
  error: true;
  code: string;
  message: string;
  recovery?: { action: string; retryAfterMs?: number; parameterHint?: string };
}

export type ToolAccessLevel = 'read' | 'write' | 'destructive' | 'delegated';

export interface ToolRegistration {
  name: string;
  description: string;
  accessLevel: ToolAccessLevel;
  inputSchema: z.ZodObject<any>;
  handler: (params: unknown) => Promise<ToolResponse | ConfirmationRequired | ToolError>;
}
