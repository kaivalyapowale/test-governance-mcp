import Database from 'better-sqlite3';
import type { StateRepository, MutationLogEntry } from './repository.js';

export class SqliteStateRepository implements StateRepository {
  private db: Database.Database;
  private cleanupInterval: ReturnType<typeof setInterval>;

  private insertMutationStmt: Database.Statement;
  private insertTokenStmt: Database.Statement;
  private checkTokenStmt: Database.Statement;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mutation_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        session_id TEXT,
        tool_name TEXT NOT NULL,
        operation TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT,
        parameters TEXT NOT NULL DEFAULT '{}',
        okta_response_status INTEGER,
        okta_request_id TEXT,
        confirmation_token_sig TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_mutation_log_tool ON mutation_log(tool_name);
      CREATE INDEX IF NOT EXISTS idx_mutation_log_resource_type ON mutation_log(resource_type);
      CREATE INDEX IF NOT EXISTS idx_mutation_log_timestamp ON mutation_log(timestamp);

      CREATE TABLE IF NOT EXISTS consumed_tokens (
        token TEXT PRIMARY KEY,
        consumed_at TEXT NOT NULL
      );
    `);

    this.insertMutationStmt = this.db.prepare(`
      INSERT INTO mutation_log (timestamp, session_id, tool_name, operation, resource_type, resource_id, parameters, okta_response_status, okta_request_id, confirmation_token_sig)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.insertTokenStmt = this.db.prepare(
      'INSERT OR IGNORE INTO consumed_tokens (token, consumed_at) VALUES (?, ?)',
    );

    this.checkTokenStmt = this.db.prepare(
      'SELECT 1 FROM consumed_tokens WHERE token = ?',
    );

    // Cleanup every 5 minutes
    this.cleanupInterval = setInterval(() => this.cleanExpiredTokens(), 5 * 60 * 1000);
  }

  logMutation(entry: MutationLogEntry): void {
    this.insertMutationStmt.run(
      entry.timestamp,
      entry.sessionId ?? null,
      entry.toolName,
      entry.operation,
      entry.resourceType,
      entry.resourceId ?? null,
      entry.parameters,
      entry.oktaResponseStatus ?? null,
      entry.oktaRequestId ?? null,
      entry.confirmationTokenSig ?? null,
    );
  }

  getMutations(filters?: {
    toolName?: string;
    resourceType?: string;
    since?: string;
  }): MutationLogEntry[] {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters?.toolName) {
      conditions.push('tool_name = ?');
      params.push(filters.toolName);
    }
    if (filters?.resourceType) {
      conditions.push('resource_type = ?');
      params.push(filters.resourceType);
    }
    if (filters?.since) {
      conditions.push('timestamp >= ?');
      params.push(filters.since);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const stmt = this.db.prepare(
      `SELECT timestamp, session_id, tool_name, operation, resource_type, resource_id, parameters, okta_response_status, okta_request_id, confirmation_token_sig FROM mutation_log ${where} ORDER BY timestamp DESC`,
    );

    const rows = stmt.all(...params) as Array<{
      timestamp: string;
      session_id: string | null;
      tool_name: string;
      operation: string;
      resource_type: string;
      resource_id: string | null;
      parameters: string;
      okta_response_status: number | null;
      okta_request_id: string | null;
      confirmation_token_sig: string | null;
    }>;

    return rows.map((r) => ({
      timestamp: r.timestamp,
      sessionId: r.session_id ?? undefined,
      toolName: r.tool_name,
      operation: r.operation,
      resourceType: r.resource_type,
      resourceId: r.resource_id ?? undefined,
      parameters: r.parameters,
      oktaResponseStatus: r.okta_response_status ?? undefined,
      oktaRequestId: r.okta_request_id ?? undefined,
      confirmationTokenSig: r.confirmation_token_sig ?? undefined,
    }));
  }

  markTokenConsumed(token: string): void {
    this.insertTokenStmt.run(token, new Date().toISOString());
  }

  isTokenConsumed(token: string): boolean {
    return this.checkTokenStmt.get(token) != null;
  }

  cleanExpiredTokens(): void {
    const oneHourAgo = new Date(Date.now() - 3600 * 1000).toISOString();
    this.db.prepare('DELETE FROM consumed_tokens WHERE consumed_at < ?').run(oneHourAgo);
  }

  close(): void {
    clearInterval(this.cleanupInterval);
    this.db.close();
  }
}
