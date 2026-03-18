import { LRUCache } from 'lru-cache';
import { TokenManager } from '../auth/token-manager.js';
import { OktaApiError, RateLimitExceededError } from '../util/errors.js';
import type { ServerConfig } from '../config.js';

export interface ApiResponse<T> {
  data: T;
  status: number;
  headers: Headers;
  cached: boolean;
  cacheTtlRemainingMs?: number;
  nextCursor?: string;
  rateLimitInfo?: { pool: string; remainingPercent: number; backoffMs?: number };
  oktaRequestId?: string;
}

interface CacheEntry {
  data: unknown;
  expiresAt: number;
  headers: Headers;
  status: number;
  nextCursor?: string;
  oktaRequestId?: string;
}

export class OktaApiClient {
  private tokenManager: TokenManager | null;
  private orgUrl: string;
  private cache: LRUCache<string, CacheEntry>;
  private rateLimits: Map<string, { remaining: number; limit: number }> = new Map();
  private backoffThreshold: number;
  private concurrencyLimit: number;
  private activeRequests = 0;
  private requestQueue: Array<() => void> = [];
  private defaultCacheTtlMs: number;

  constructor(private config: ServerConfig) {
    this.orgUrl = config.orgUrl.replace(/\/+$/, '');
    this.tokenManager = config.auth ? new TokenManager(config.auth, this.orgUrl) : null;
    this.cache = new LRUCache<string, CacheEntry>({
      max: config.cache.maxEntries,
    });
    this.defaultCacheTtlMs = config.cache.defaultTtlMs;
    this.backoffThreshold = config.rateLimit.backoffThresholdPercent;
    this.concurrencyLimit = config.rateLimit.maxConcurrentCalls;
  }

  private getPool(path: string): string {
    const segments = path.split('/').filter(Boolean);
    return segments.slice(0, 2).join('/');
  }

  private cacheKey(method: string, path: string, params?: Record<string, string | number | boolean | undefined>): string {
    const sorted = params
      ? Object.keys(params)
          .sort()
          .filter((k) => params[k] !== undefined)
          .map((k) => `${k}=${params[k]}`)
          .join('&')
      : '';
    return `${this.orgUrl}|${method}|${path}|${sorted}`;
  }

  private checkRateLimit(pool: string): void {
    const info = this.rateLimits.get(pool);
    if (!info || info.limit === 0) return;
    const remainingPercent = (info.remaining / info.limit) * 100;
    if (remainingPercent < this.backoffThreshold) {
      throw new RateLimitExceededError(pool, 30000);
    }
  }

  private updateRateLimit(pool: string, headers: Headers): { pool: string; remainingPercent: number; backoffMs?: number } | undefined {
    const remaining = headers.get('x-rate-limit-remaining');
    const limit = headers.get('x-rate-limit-limit');
    if (remaining != null && limit != null) {
      const r = parseInt(remaining, 10);
      const l = parseInt(limit, 10);
      this.rateLimits.set(pool, { remaining: r, limit: l });
      const remainingPercent = l > 0 ? (r / l) * 100 : 100;
      return {
        pool,
        remainingPercent,
        backoffMs: remainingPercent < this.backoffThreshold ? 30000 : undefined,
      };
    }
    return undefined;
  }

  private parseLinkCursor(headers: Headers): string | undefined {
    const link = headers.get('link');
    if (!link) return undefined;
    const match = link.match(/<[^>]*[?&]after=([^&>]+)[^>]*>;\s*rel="next"/);
    return match?.[1];
  }

  private async acquireConcurrency(): Promise<void> {
    if (this.activeRequests < this.concurrencyLimit) {
      this.activeRequests++;
      return;
    }
    return new Promise<void>((resolve) => {
      this.requestQueue.push(() => {
        this.activeRequests++;
        resolve();
      });
    });
  }

  private releaseConcurrency(): void {
    this.activeRequests--;
    const next = this.requestQueue.shift();
    if (next) next();
  }

  private async request<T>(
    method: string,
    path: string,
    options?: {
      params?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      cacheTtlMs?: number;
      skipCache?: boolean;
      authHeaders?: { Authorization: string };
    },
  ): Promise<ApiResponse<T>> {
    const pool = this.getPool(path);

    // Check cache for GET requests
    if (method === 'GET' && !options?.skipCache) {
      const key = this.cacheKey(method, path, options?.params);
      const cached = this.cache.get(key);
      if (cached && cached.expiresAt > Date.now()) {
        return {
          data: cached.data as T,
          status: cached.status,
          headers: cached.headers,
          cached: true,
          cacheTtlRemainingMs: cached.expiresAt - Date.now(),
          nextCursor: cached.nextCursor,
          oktaRequestId: cached.oktaRequestId ?? undefined,
        };
      }
    }

    this.checkRateLimit(pool);
    await this.acquireConcurrency();

    try {
      return await this.executeWithRetry<T>(method, path, pool, options);
    } finally {
      this.releaseConcurrency();
    }
  }

  private async executeWithRetry<T>(
    method: string,
    path: string,
    pool: string,
    options?: {
      params?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      cacheTtlMs?: number;
      skipCache?: boolean;
      authHeaders?: { Authorization: string };
    },
    attempt = 0,
  ): Promise<ApiResponse<T>> {
    const url = new URL(path, this.orgUrl);
    if (options?.params) {
      for (const [k, v] of Object.entries(options.params)) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
    }

    if (!options?.authHeaders && !this.tokenManager) {
      throw new Error(
        'No auth available. In delegated mode, use getAs/postAs/putAs/deleteAs with a user token.',
      );
    }
    const authHeaders = options?.authHeaders ?? (await this.tokenManager!.getAuthHeaders());
    const headers: Record<string, string> = {
      ...authHeaders,
      Accept: 'application/json',
    };
    if (options?.body) {
      headers['Content-Type'] = 'application/json';
    }

    const resp = await fetch(url.toString(), {
      method,
      headers,
      body: options?.body ? JSON.stringify(options.body) : undefined,
    });

    const rateLimitInfo = this.updateRateLimit(pool, resp.headers);
    const oktaRequestId = resp.headers.get('x-okta-request-id') ?? undefined;

    // Retry on 429/503
    if ((resp.status === 429 || resp.status === 503) && attempt < 2) {
      const retryAfter = resp.headers.get('retry-after');
      const delayMs = retryAfter ? parseInt(retryAfter, 10) * 1000 : Math.pow(2, attempt + 1) * 1000;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return this.executeWithRetry<T>(method, path, pool, options, attempt + 1);
    }

    if (!resp.ok) {
      let errorCode = 'E0000000';
      let errorSummary = `HTTP ${resp.status}`;
      try {
        const errBody = (await resp.json()) as { errorCode?: string; errorSummary?: string };
        errorCode = errBody.errorCode ?? errorCode;
        errorSummary = errBody.errorSummary ?? errorSummary;
      } catch {
        // ignore parse error
      }
      throw new OktaApiError(resp.status, errorCode, errorSummary, oktaRequestId);
    }

    const nextCursor = this.parseLinkCursor(resp.headers);
    let data: T;
    if (resp.status === 204) {
      data = undefined as T;
    } else {
      data = (await resp.json()) as T;
    }

    // Cache GET responses
    if (method === 'GET') {
      const key = this.cacheKey(method, path, options?.params);
      const ttl = options?.cacheTtlMs ?? this.defaultCacheTtlMs;
      this.cache.set(key, {
        data,
        expiresAt: Date.now() + ttl,
        headers: resp.headers,
        status: resp.status,
        nextCursor,
        oktaRequestId,
      });
    } else {
      // Invalidate related cache entries for mutations
      this.invalidateCache(path);
    }

    return {
      data,
      status: resp.status,
      headers: resp.headers,
      cached: false,
      nextCursor,
      rateLimitInfo,
      oktaRequestId,
    };
  }

  private invalidateCache(path: string): void {
    const prefix = path.split('/').slice(0, -1).join('/');
    for (const key of this.cache.keys()) {
      if (key.includes(prefix)) {
        this.cache.delete(key);
      }
    }
  }

  async get<T>(
    path: string,
    params?: Record<string, string | number | boolean | undefined>,
    options?: { cacheTtlMs?: number; skipCache?: boolean },
  ): Promise<ApiResponse<T>> {
    return this.request<T>('GET', path, { ...options, params });
  }

  async post<T>(path: string, body: unknown): Promise<ApiResponse<T>> {
    return this.request<T>('POST', path, { body });
  }

  async put<T>(path: string, body: unknown): Promise<ApiResponse<T>> {
    return this.request<T>('PUT', path, { body });
  }

  async delete(path: string): Promise<ApiResponse<void>> {
    return this.request<void>('DELETE', path);
  }

  // Per-session token methods for delegated mode
  async getAs<T>(
    token: string,
    path: string,
    params?: Record<string, string | number | boolean | undefined>,
    options?: { cacheTtlMs?: number },
  ): Promise<ApiResponse<T>> {
    return this.request<T>('GET', path, {
      ...options,
      params,
      skipCache: true,
      authHeaders: { Authorization: `Bearer ${token}` },
    });
  }

  async postAs<T>(token: string, path: string, body: unknown): Promise<ApiResponse<T>> {
    return this.request<T>('POST', path, {
      body,
      skipCache: true,
      authHeaders: { Authorization: `Bearer ${token}` },
    });
  }

  async putAs<T>(token: string, path: string, body: unknown): Promise<ApiResponse<T>> {
    return this.request<T>('PUT', path, {
      body,
      skipCache: true,
      authHeaders: { Authorization: `Bearer ${token}` },
    });
  }

  async deleteAs(token: string, path: string): Promise<ApiResponse<void>> {
    return this.request<void>('DELETE', path, {
      skipCache: true,
      authHeaders: { Authorization: `Bearer ${token}` },
    });
  }
}
