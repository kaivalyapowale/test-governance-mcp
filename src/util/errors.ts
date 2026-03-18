import type { ToolError } from './types.js';

export class OktaApiError extends Error {
  constructor(
    public statusCode: number,
    public errorCode: string,
    message: string,
    public oktaRequestId?: string,
  ) {
    super(message);
    this.name = 'OktaApiError';
  }
}

export class RateLimitExceededError extends Error {
  constructor(
    public pool: string,
    public retryAfterMs: number,
  ) {
    super(`Rate limit exceeded for pool ${pool}`);
    this.name = 'RateLimitExceededError';
  }
}

export class DeploymentModeError extends Error {
  constructor(
    public tool: string,
    public currentMode: string,
    public requiredMode: string,
  ) {
    super(
      `Tool "${tool}" requires deployment mode "${requiredMode}" but current mode is "${currentMode}"`,
    );
    this.name = 'DeploymentModeError';
  }
}

export function toToolError(err: unknown): ToolError {
  if (err instanceof OktaApiError) {
    const status = err.statusCode;
    if (status === 400) {
      return {
        error: true,
        code: 'OKTA_BAD_REQUEST',
        message: err.message,
        recovery: { action: 'Check parameters.' },
      };
    }
    if (status === 401) {
      return {
        error: true,
        code: 'OKTA_UNAUTHORIZED',
        message: err.message,
        recovery: { action: 'Check credentials.' },
      };
    }
    if (status === 403) {
      return {
        error: true,
        code: 'OKTA_FORBIDDEN',
        message: err.message,
        recovery: { action: 'Insufficient permissions.' },
      };
    }
    if (status === 404) {
      if (err.errorCode === 'E0000007') {
        return {
          error: true,
          code: 'OKTA_GOVERNANCE_NOT_ENABLED',
          message: err.message,
          recovery: { action: 'App may not have governance enabled.' },
        };
      }
      return {
        error: true,
        code: 'OKTA_NOT_FOUND',
        message: err.message,
        recovery: { action: 'Verify resource ID.' },
      };
    }
    if (status === 429) {
      return {
        error: true,
        code: 'OKTA_RATE_LIMITED',
        message: err.message,
        recovery: { action: 'Rate limited by Okta.', retryAfterMs: 30000 },
      };
    }
    if (status >= 500) {
      return {
        error: true,
        code: `OKTA_ERROR_${status}`,
        message: err.message,
        recovery: { action: 'Okta server error.', retryAfterMs: 5000 },
      };
    }
  }

  if (err instanceof RateLimitExceededError) {
    return {
      error: true,
      code: 'RATE_LIMIT_EXCEEDED',
      message: err.message,
      recovery: { action: 'Local rate limit exceeded.', retryAfterMs: err.retryAfterMs },
    };
  }

  if (err instanceof DeploymentModeError) {
    return {
      error: true,
      code: 'DEPLOYMENT_MODE_INSUFFICIENT',
      message: err.message,
      recovery: { action: `Set MCP_DEPLOYMENT_MODE=${err.requiredMode}.` },
    };
  }

  if (err instanceof Error) {
    return {
      error: true,
      code: 'INTERNAL_ERROR',
      message: err.message,
    };
  }

  return {
    error: true,
    code: 'INTERNAL_ERROR',
    message: String(err),
  };
}
