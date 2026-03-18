import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { importPKCS8, SignJWT } from 'jose';
import type { AuthConfig } from '../config.js';

export class TokenManager {
  private cachedKey: CryptoKey | null = null;
  private cachedToken: string | null = null;
  private tokenExpiresAt = 0;

  constructor(
    private authConfig: AuthConfig,
    private orgUrl: string,
  ) {}

  async getAuthHeaders(): Promise<{ Authorization: string }> {
    if (this.authConfig.method === 'ssws') {
      return { Authorization: `SSWS ${this.authConfig.token}` };
    }

    // OAuth2
    const now = Math.floor(Date.now() / 1000);
    if (this.cachedToken && now < this.tokenExpiresAt - 60) {
      return { Authorization: `Bearer ${this.cachedToken}` };
    }

    const config = this.authConfig;

    if (!this.cachedKey) {
      const pem = await readFile(config.privateKeyPath, 'utf-8');
      this.cachedKey = (await importPKCS8(pem, 'RS256')) as CryptoKey;
    }

    const jwt = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(config.clientId)
      .setSubject(config.clientId)
      .setAudience(`${this.orgUrl}/oauth2/v1/token`)
      .setExpirationTime('5m')
      .setJti(randomUUID())
      .setIssuedAt()
      .sign(this.cachedKey);

    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: jwt,
      scope: config.scopes.join(' '),
    });

    const resp = await fetch(`${this.orgUrl}/oauth2/v1/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`OAuth2 token request failed (${resp.status}): ${text}`);
    }

    const data = (await resp.json()) as { access_token: string; expires_in: number };
    this.cachedToken = data.access_token;
    this.tokenExpiresAt = now + data.expires_in;

    return { Authorization: `Bearer ${this.cachedToken}` };
  }
}
