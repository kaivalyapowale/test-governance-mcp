import { randomBytes, createHash, createHmac } from 'node:crypto';
import type { ServerConfig } from '../config.js';
import type { SessionContext } from './session-context.js';

interface UserSession {
  sessionId: string;
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt: number;
  userId: string;
  userLogin: string;
  createdAt: number;
  lastAccessedAt: number;
}

interface PendingAuth {
  codeVerifier: string;
  createdAt: number;
}

export class SessionManager {
  private sessions = new Map<string, UserSession>();
  private pendingFlows = new Map<string, PendingAuth>();
  private orgUrl: string;
  private clientId: string;
  private redirectUri: string;
  private scopes: string[];
  private sessionSecret: string;
  private cleanupInterval: ReturnType<typeof setInterval>;

  constructor(config: ServerConfig) {
    this.orgUrl = config.orgUrl.replace(/\/+$/, '');
    this.clientId = config.delegatedClientId!;
    this.redirectUri = config.delegatedRedirectUri!;
    this.scopes = config.delegatedScopes;
    this.sessionSecret = config.sessionSecret!;

    // Clean expired sessions and pending flows every 5 minutes
    this.cleanupInterval = setInterval(() => this.cleanup(), 5 * 60 * 1000);
  }

  startAuthFlow(): { redirectUrl: string; state: string; codeVerifier: string } {
    const state = randomBytes(32).toString('hex');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

    this.pendingFlows.set(state, { codeVerifier, createdAt: Date.now() });

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      scope: this.scopes.join(' '),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    const redirectUrl = `${this.orgUrl}/oauth2/v1/authorize?${params.toString()}`;
    return { redirectUrl, state, codeVerifier };
  }

  async handleCallback(code: string, state: string): Promise<string> {
    const pending = this.pendingFlows.get(state);
    if (!pending) throw new Error('Invalid or expired auth state');
    this.pendingFlows.delete(state);

    // Check if pending flow is expired (5 minute max)
    if (Date.now() - pending.createdAt > 5 * 60 * 1000) {
      throw new Error('Auth flow expired — please try again');
    }

    // Exchange code for tokens
    const tokenResp = await fetch(`${this.orgUrl}/oauth2/v1/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: this.clientId,
        redirect_uri: this.redirectUri,
        code_verifier: pending.codeVerifier,
      }),
    });

    if (!tokenResp.ok) {
      const err = await tokenResp.text();
      throw new Error(`Token exchange failed: ${err}`);
    }

    const tokens = (await tokenResp.json()) as {
      access_token: string;
      refresh_token?: string;
      id_token?: string;
      expires_in: number;
    };

    // Fetch user info using the new token
    const { userId, login } = await this.fetchUserInfo(tokens.access_token);

    const sessionId = randomBytes(32).toString('hex');
    const now = Date.now();

    this.sessions.set(sessionId, {
      sessionId,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      idToken: tokens.id_token,
      expiresAt: now + tokens.expires_in * 1000,
      userId,
      userLogin: login,
      createdAt: now,
      lastAccessedAt: now,
    });

    return sessionId;
  }

  async getSessionContext(sessionId: string): Promise<SessionContext | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;

    // Refresh token if needed
    await this.refreshIfNeeded(session);

    session.lastAccessedAt = Date.now();

    return {
      sessionId: session.sessionId,
      userId: session.userId,
      userLogin: session.userLogin,
      accessToken: session.accessToken,
    };
  }

  isAuthenticated(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return session != null && session.expiresAt > Date.now();
  }

  destroySession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  async validateBearerToken(token: string): Promise<SessionContext> {
    const { userId, login } = await this.fetchUserInfo(token);
    return {
      sessionId: `bearer:${userId}`,
      userId,
      userLogin: login,
      accessToken: token,
    };
  }

  signCookie(sessionId: string): string {
    const sig = createHmac('sha256', this.sessionSecret).update(sessionId).digest('hex');
    return `${sessionId}.${sig}`;
  }

  verifyCookie(cookie: string): string | null {
    const dotIndex = cookie.lastIndexOf('.');
    if (dotIndex === -1) return null;
    const sessionId = cookie.slice(0, dotIndex);
    const sig = cookie.slice(dotIndex + 1);
    const expected = createHmac('sha256', this.sessionSecret).update(sessionId).digest('hex');
    if (sig !== expected) return null;
    return sessionId;
  }

  private async refreshIfNeeded(session: UserSession): Promise<void> {
    // Refresh if within 60 seconds of expiry
    if (session.expiresAt - Date.now() > 60_000) return;
    if (!session.refreshToken) return;

    try {
      const resp = await fetch(`${this.orgUrl}/oauth2/v1/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: session.refreshToken,
          client_id: this.clientId,
        }),
      });

      if (!resp.ok) return;

      const tokens = (await resp.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in: number;
      };

      session.accessToken = tokens.access_token;
      session.expiresAt = Date.now() + tokens.expires_in * 1000;
      if (tokens.refresh_token) session.refreshToken = tokens.refresh_token;
    } catch {
      // Refresh failed — session will expire naturally
    }
  }

  private async fetchUserInfo(accessToken: string): Promise<{ userId: string; login: string }> {
    const resp = await fetch(`${this.orgUrl}/api/v1/users/me`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    });

    if (!resp.ok) throw new Error(`Failed to fetch user info: HTTP ${resp.status}`);

    const user = (await resp.json()) as { id: string; profile: { login: string } };
    return { userId: user.id, login: user.profile.login };
  }

  private cleanup(): void {
    const now = Date.now();

    // Expire sessions idle for more than 24 hours or with expired tokens and no refresh token
    for (const [id, session] of this.sessions) {
      const idleMs = now - session.lastAccessedAt;
      if (idleMs > 24 * 60 * 60 * 1000) {
        this.sessions.delete(id);
      } else if (session.expiresAt < now && !session.refreshToken) {
        this.sessions.delete(id);
      }
    }

    // Expire pending flows older than 5 minutes
    for (const [state, pending] of this.pendingFlows) {
      if (now - pending.createdAt > 5 * 60 * 1000) {
        this.pendingFlows.delete(state);
      }
    }
  }

  close(): void {
    clearInterval(this.cleanupInterval);
  }
}
