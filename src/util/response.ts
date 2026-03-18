import type { ToolResponse, ConfirmationRequired, ToolError, ResponseMetadata } from './types.js';
import { toToolError } from './errors.js';

export function successResponse<T>(
  data: T,
  metadata?: Partial<ResponseMetadata>,
): ToolResponse<T> {
  return {
    data,
    metadata: {
      cached: false,
      truncated: false,
      ...metadata,
    },
  };
}

export function paginatedResponse<T>(
  items: T[],
  totalCount?: number,
  nextCursor?: string,
  metadata?: Partial<ResponseMetadata>,
): ToolResponse<T[]> {
  return {
    data: items,
    metadata: {
      cached: false,
      truncated: nextCursor != null,
      totalCount,
      nextCursor,
      ...metadata,
    },
  };
}

export function confirmationResponse<T>(
  preview: T,
  token: string,
  expiresAt: string,
): ConfirmationRequired<T> {
  return {
    status: 'requires_confirmation',
    preview,
    confirmationToken: token,
    expiresAt,
  };
}

export function errorResponse(err: unknown): ToolError {
  return toToolError(err);
}
