import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadConfigFromEnv } from './config.js';
import { OktaApiClient } from './api/client.js';
import { SqliteStateRepository } from './state/sqlite.js';
import { AuditLogger } from './util/audit.js';
import { ToolRegistry } from './tools/registry.js';
import { toToolError } from './util/errors.js';

// Core tools
import { getUserTools } from './tools/users.js';
import { getGroupTools } from './tools/groups.js';
import { getAppTools } from './tools/apps.js';

// OIG tools
import { getEntitlementTools } from './tools/entitlements.js';
import { getBundleTools } from './tools/bundles.js';
import { getCollectionTools } from './tools/collections.js';
import { getPolicyTools } from './tools/policies.js';
import { getSodTools } from './tools/sod.js';
import { getGrantTools } from './tools/grants.js';
import { getCampaignTools } from './tools/campaigns.js';
import { getAccessRequestTools } from './tools/access-requests.js';
import { getSecurityReviewTools } from './tools/security-reviews.js';
import { getCatalogTools } from './tools/catalog.js';

// Intelligence tools
import { getInvestigateTools } from './tools/investigate.js';
import { getExplainChangesTools } from './tools/explain-changes.js';
import { getDashboardTools } from './tools/dashboard.js';
import { getRiskTools } from './tools/risk.js';
import { getCoverageTools } from './tools/coverage.js';

// Delegated tools
import { getDelegatedTools } from './tools/delegated.js';

// Audit log tool
import { getAuditTools } from './tools/audit-log.js';

// Session management for delegated mode
import { SessionManager } from './auth/session-manager.js';
import { sessionStore, type SessionContext } from './auth/session-context.js';

async function main() {
  // 1. Load config
  const config = loadConfigFromEnv();
  const deploymentMode = config.deploymentMode;
  const confirmationSecret = config.clientSecret ?? '';

  process.stderr.write(
    JSON.stringify({
      level: 'info',
      ts: new Date().toISOString(),
      event: 'server_starting',
      deploymentMode,
      transport: config.transport,
    }) + '\n',
  );

  // 2. Create core services
  const client = new OktaApiClient(config);
  const stateRepo = new SqliteStateRepository(config.stateDbPath);
  const auditLogger = new AuditLogger(stateRepo);
  const registry = new ToolRegistry();

  // 3. Register tools based on mode
  if (deploymentMode === 'delegated') {
    // Delegated mode: register end-user tools only
    registry.registerAll(getDelegatedTools(client));

    process.stderr.write(
      JSON.stringify({
        level: 'info',
        ts: new Date().toISOString(),
        event: 'delegated_mode',
        message: 'Registered delegated end-user tools (admin tools disabled)',
      }) + '\n',
    );
  } else {
    // Admin modes: register core + OIG tools
    registry.registerAll(getUserTools(client, confirmationSecret, auditLogger, deploymentMode, stateRepo));
    registry.registerAll(getGroupTools(client));
    registry.registerAll(getAppTools(client));

    // 4. Preflight: check if OIG is enabled
    let oigEnabled = false;
    try {
      await client.get('/governance/api/v1/settings');
      oigEnabled = true;
      process.stderr.write(
        JSON.stringify({ level: 'info', ts: new Date().toISOString(), event: 'oig_check', oigEnabled: true }) + '\n',
      );
    } catch (err: any) {
      process.stderr.write(
        JSON.stringify({
          level: 'info',
          ts: new Date().toISOString(),
          event: 'oig_check',
          oigEnabled: false,
          reason: err?.message ?? 'unknown',
        }) + '\n',
      );
    }

    // 5. Register OIG tools if enabled
    if (oigEnabled) {
      registry.registerAll(getEntitlementTools(client, confirmationSecret, auditLogger, deploymentMode, stateRepo));
      registry.registerAll(getBundleTools(client, confirmationSecret, auditLogger, deploymentMode, stateRepo));
      registry.registerAll(getCollectionTools(client));
      registry.registerAll(getPolicyTools(client, confirmationSecret, auditLogger, deploymentMode, stateRepo));
      registry.registerAll(getSodTools(client, confirmationSecret, auditLogger, deploymentMode, stateRepo));
      registry.registerAll(getGrantTools(client, confirmationSecret, auditLogger, deploymentMode, stateRepo));
      registry.registerAll(getCampaignTools(client, confirmationSecret, auditLogger, deploymentMode, stateRepo));
      registry.registerAll(getAccessRequestTools(client, confirmationSecret, auditLogger, deploymentMode, stateRepo));
      registry.registerAll(getSecurityReviewTools(client, confirmationSecret, auditLogger, deploymentMode, stateRepo));
      registry.registerAll(getCatalogTools(client));
      registry.registerAll(getInvestigateTools(client));
      registry.registerAll(getExplainChangesTools(client));
      registry.registerAll(getDashboardTools(client));
      registry.registerAll(getRiskTools(client));
      registry.registerAll(getCoverageTools(client));
    }

    // 6. Always register audit log tool (admin modes only)
    registry.registerAll(getAuditTools(stateRepo));
  }

  // 7. Filter by deployment mode
  const availableTools = registry.getAvailableTools(deploymentMode);

  process.stderr.write(
    JSON.stringify({
      level: 'info',
      ts: new Date().toISOString(),
      event: 'tools_registered',
      count: availableTools.length,
      tools: availableTools.map((t) => t.name),
    }) + '\n',
  );

  // 8. Create MCP server
  const server = new McpServer({ name: 'okta-governance', version: '0.1.0' });

  // 9. Register tools with MCP SDK
  for (const tool of availableTools) {
    server.tool(tool.name, tool.description, tool.inputSchema.shape, async (params: Record<string, unknown>) => {
      const startMs = Date.now();
      try {
        const result = await tool.handler(params);
        const isError = 'error' in result && result.error === true;
        auditLogger.logToolInvocation(tool.name, params as Record<string, unknown>, {
          success: !isError,
          error: isError ? (result as any).message : undefined,
        });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
          isError: isError || undefined,
        };
      } catch (err) {
        const toolError = toToolError(err);
        auditLogger.logToolInvocation(tool.name, params as Record<string, unknown>, {
          success: false,
          error: toolError.message,
        });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(toolError, null, 2) }],
          isError: true,
        };
      } finally {
        process.stderr.write(
          JSON.stringify({
            level: 'debug',
            ts: new Date().toISOString(),
            event: 'tool_call_complete',
            tool: tool.name,
            durationMs: Date.now() - startMs,
          }) + '\n',
        );
      }
    });
  }

  // 10. Connect transport
  const sessionManager = deploymentMode === 'delegated' ? new SessionManager(config) : null;

  if (config.transport === 'http') {
    const { StreamableHTTPServerTransport } = await import(
      '@modelcontextprotocol/sdk/server/streamableHttp.js'
    );
    const { createServer } = await import('node:http');

    const httpTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

    const parseCookie = (req: any, name: string): string | undefined => {
      const header = req.headers?.cookie ?? '';
      const match = header.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
      return match?.[1];
    };

    const httpServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const pathname = url.pathname;

      // Health check
      if (pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', tools: availableTools.length, deploymentMode }));
        return;
      }

      // Auth routes (delegated mode only)
      if (sessionManager) {
        if (pathname === '/auth/login') {
          const { redirectUrl } = sessionManager.startAuthFlow();
          res.writeHead(302, { Location: redirectUrl });
          res.end();
          return;
        }

        if (pathname === '/auth/callback') {
          try {
            const code = url.searchParams.get('code');
            const state = url.searchParams.get('state');
            if (!code || !state) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Missing code or state parameter' }));
              return;
            }
            const sessionId = await sessionManager.handleCallback(code, state);
            const signedCookie = sessionManager.signCookie(sessionId);
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Set-Cookie': `mcp_session=${signedCookie}; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400`,
            });
            res.end(JSON.stringify({ authenticated: true, message: 'Login successful' }));
          } catch (err: any) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
          return;
        }

        if (pathname === '/auth/status') {
          // Check Bearer token first
          const authHeader = req.headers.authorization;
          if (authHeader?.startsWith('Bearer ')) {
            try {
              const ctx = await sessionManager.validateBearerToken(authHeader.slice(7));
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ authenticated: true, userId: ctx.userId, userLogin: ctx.userLogin }));
            } catch {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ authenticated: false }));
            }
            return;
          }
          // Fall back to cookie
          const cookie = parseCookie(req, 'mcp_session');
          const sessionId = cookie ? sessionManager.verifyCookie(cookie) : null;
          const authenticated = sessionId ? sessionManager.isAuthenticated(sessionId) : false;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ authenticated }));
          return;
        }

        if (pathname === '/auth/logout') {
          const cookie = parseCookie(req, 'mcp_session');
          const sessionId = cookie ? sessionManager.verifyCookie(cookie) : null;
          if (sessionId) sessionManager.destroySession(sessionId);
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': 'mcp_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
          });
          res.end(JSON.stringify({ authenticated: false }));
          return;
        }
      }

      // MCP endpoint
      if (pathname === '/mcp') {
        // In delegated mode, require a valid session and inject it into AsyncLocalStorage
        if (sessionManager) {
          let ctx: SessionContext | null = null;

          // Strategy 1: Bearer token (for CLI, scripts, non-browser MCP clients)
          const authHeader = req.headers.authorization;
          if (authHeader?.startsWith('Bearer ')) {
            try {
              ctx = await sessionManager.validateBearerToken(authHeader.slice(7));
            } catch {
              res.writeHead(401, {
                'Content-Type': 'application/json',
                'WWW-Authenticate': 'Bearer error="invalid_token"',
              });
              res.end(JSON.stringify({ error: 'Invalid or expired token.' }));
              return;
            }
          }

          // Strategy 2: Fall back to session cookie (for browser integrations)
          if (!ctx) {
            const cookie = parseCookie(req, 'mcp_session');
            const sessionId = cookie ? sessionManager.verifyCookie(cookie) : null;
            if (!sessionId) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  error:
                    'Not authenticated. Send Authorization: Bearer <token> or visit /auth/login.',
                }),
              );
              return;
            }
            ctx = await sessionManager.getSessionContext(sessionId);
            if (!ctx) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Session expired. Visit /auth/login to sign in again.' }));
              return;
            }
          }

          // Run MCP handler within session context so delegated tools can access it
          await sessionStore.run(ctx, () => httpTransport.handleRequest(req, res));
        } else {
          await httpTransport.handleRequest(req, res);
        }
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    });

    await server.connect(httpTransport);
    httpServer.listen(config.httpPort, config.httpHost, () => {
      process.stderr.write(
        JSON.stringify({
          level: 'info',
          ts: new Date().toISOString(),
          event: 'http_listening',
          host: config.httpHost,
          port: config.httpPort,
          mode: deploymentMode,
          ...(sessionManager ? { authEndpoints: ['/auth/login', '/auth/callback', '/auth/status', '/auth/logout'] } : {}),
        }) + '\n',
      );
    });
  } else {
    if (deploymentMode === 'delegated') {
      throw new Error('Delegated mode requires HTTP transport (MCP_TRANSPORT=http)');
    }
    const { StdioServerTransport } = await import(
      '@modelcontextprotocol/sdk/server/stdio.js'
    );
    const stdioTransport = new StdioServerTransport();
    await server.connect(stdioTransport);
  }

  // 11. Graceful shutdown
  const shutdown = () => {
    process.stderr.write(
      JSON.stringify({ level: 'info', ts: new Date().toISOString(), event: 'shutting_down' }) + '\n',
    );
    stateRepo.close();
    sessionManager?.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(
    JSON.stringify({ level: 'error', ts: new Date().toISOString(), event: 'startup_error', error: String(err) }) + '\n',
  );
  process.exit(1);
});
