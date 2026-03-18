import { z } from 'zod';

export const DeploymentMode = z.enum(['read-only', 'governance-admin', 'full-admin', 'delegated']);
export type DeploymentMode = z.infer<typeof DeploymentMode>;

export const AuthConfig = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('ssws'),
    token: z.string().min(1),
  }),
  z.object({
    method: z.literal('oauth2'),
    clientId: z.string().min(1),
    privateKeyPath: z.string().min(1),
    scopes: z.array(z.string()).default([
      'okta.users.read',
      'okta.groups.read',
      'okta.apps.read',
      'okta.logs.read',
    ]),
  }),
]);
export type AuthConfig = z.infer<typeof AuthConfig>;

export const ServerConfig = z
  .object({
    orgUrl: z.string().url(),
    auth: AuthConfig.optional(),
    deploymentMode: DeploymentMode.default('read-only'),
    rateLimit: z
      .object({
        budgetPercent: z.number().min(5).max(80).default(30),
        backoffThresholdPercent: z.number().min(5).max(50).default(20),
        maxConcurrentCalls: z.number().min(1).max(10).default(3),
      })
      .default({}),
    cache: z
      .object({
        maxEntries: z.number().default(10_000),
        defaultTtlMs: z.number().default(60_000),
      })
      .default({}),
    stateDbPath: z.string().default('./data/state.db'),
    clientSecret: z.string().optional(),
    logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    transport: z.enum(['stdio', 'http']).default('stdio'),
    httpPort: z.number().default(3000),
    httpHost: z.string().default('127.0.0.1'),
    delegatedClientId: z.string().optional(),
    delegatedRedirectUri: z.string().url().optional(),
    delegatedScopes: z
      .array(z.string())
      .default(['openid', 'profile', 'email', 'okta.users.read', 'okta.groups.read', 'okta.apps.read']),
    sessionSecret: z.string().optional(),
  })
  .refine(
    (cfg) =>
      cfg.deploymentMode === 'delegated' || cfg.auth != null,
    {
      message:
        'auth (OKTA_API_TOKEN or OKTA_CLIENT_ID + OKTA_PRIVATE_KEY_PATH) is required for non-delegated modes',
      path: ['auth'],
    },
  )
  .refine(
    (cfg) =>
      cfg.deploymentMode === 'read-only' ||
      cfg.deploymentMode === 'delegated' ||
      (cfg.clientSecret != null && cfg.clientSecret.length > 0),
    {
      message: 'clientSecret required when not read-only or delegated',
      path: ['clientSecret'],
    },
  )
  .refine(
    (cfg) =>
      cfg.deploymentMode !== 'delegated' ||
      (cfg.delegatedClientId != null &&
        cfg.delegatedRedirectUri != null &&
        cfg.sessionSecret != null &&
        cfg.transport === 'http'),
    {
      message:
        'delegated mode requires OKTA_DELEGATED_CLIENT_ID, OKTA_DELEGATED_REDIRECT_URI, MCP_SESSION_SECRET, and MCP_TRANSPORT=http',
      path: ['deploymentMode'],
    },
  );
export type ServerConfig = z.infer<typeof ServerConfig>;

export function loadConfigFromEnv(): ServerConfig {
  const env = process.env;

  let auth: z.input<typeof AuthConfig> | undefined;
  if (env.OKTA_API_TOKEN) {
    auth = { method: 'ssws' as const, token: env.OKTA_API_TOKEN };
  } else if (env.OKTA_CLIENT_ID && env.OKTA_PRIVATE_KEY_PATH) {
    auth = {
      method: 'oauth2' as const,
      clientId: env.OKTA_CLIENT_ID,
      privateKeyPath: env.OKTA_PRIVATE_KEY_PATH,
      scopes: env.OKTA_SCOPES ? env.OKTA_SCOPES.split(',').map((s) => s.trim()) : undefined,
    };
  } else if (env.MCP_DEPLOYMENT_MODE !== 'delegated') {
    throw new Error(
      'Authentication not configured. Set OKTA_API_TOKEN or OKTA_CLIENT_ID + OKTA_PRIVATE_KEY_PATH.',
    );
  }

  const raw = {
    orgUrl: env.OKTA_ORG_URL,
    auth,
    deploymentMode: env.MCP_DEPLOYMENT_MODE,
    clientSecret: env.MCP_CLIENT_SECRET,
    stateDbPath: env.MCP_STATE_DB_PATH,
    transport: env.MCP_TRANSPORT,
    httpPort: env.MCP_HTTP_PORT ? Number(env.MCP_HTTP_PORT) : undefined,
    httpHost: env.MCP_HTTP_HOST,
    delegatedClientId: env.OKTA_DELEGATED_CLIENT_ID,
    delegatedRedirectUri: env.OKTA_DELEGATED_REDIRECT_URI,
    delegatedScopes: env.OKTA_DELEGATED_SCOPES
      ? env.OKTA_DELEGATED_SCOPES.split(',').map((s) => s.trim())
      : undefined,
    sessionSecret: env.MCP_SESSION_SECRET,
  };

  return ServerConfig.parse(raw);
}
