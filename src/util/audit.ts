import type { StateRepository } from '../state/repository.js';

const REDACT_KEYS = new Set([
  'password',
  'secret',
  'token',
  'apikey',
  'credentials',
  'privatekey',
  'clientsecret',
]);

function redact(obj: unknown): unknown {
  if (obj == null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(redact);

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    if (REDACT_KEYS.has(key.toLowerCase())) {
      result[key] = '[REDACTED]';
    } else if (typeof value === 'object' && value != null) {
      result[key] = redact(value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

export class AuditLogger {
  constructor(private repo: StateRepository) {}

  logToolInvocation(
    toolName: string,
    params: Record<string, unknown>,
    result: { success: boolean; error?: string },
  ): void {
    const entry = {
      level: 'info',
      ts: new Date().toISOString(),
      event: 'tool_invocation',
      tool: toolName,
      params: redact(params),
      result,
    };
    process.stderr.write(JSON.stringify(entry) + '\n');
  }

  logMutation(
    toolName: string,
    operation: string,
    resourceType: string,
    resourceId: string | undefined,
    params: Record<string, unknown>,
    responseStatus: number | undefined,
    oktaRequestId?: string,
    confirmationTokenSig?: string,
  ): void {
    const timestamp = new Date().toISOString();

    // Write to SQLite
    this.repo.logMutation({
      timestamp,
      toolName,
      operation,
      resourceType,
      resourceId,
      parameters: JSON.stringify(redact(params)),
      oktaResponseStatus: responseStatus,
      oktaRequestId,
      confirmationTokenSig,
    });

    // Write to stderr
    const entry = {
      level: 'info',
      ts: timestamp,
      event: 'mutation',
      tool: toolName,
      operation,
      resourceType,
      resourceId,
      params: redact(params),
      responseStatus,
      oktaRequestId,
    };
    process.stderr.write(JSON.stringify(entry) + '\n');
  }
}
