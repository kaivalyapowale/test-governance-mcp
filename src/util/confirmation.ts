import { createHmac } from 'node:crypto';
import type { StateRepository } from '../state/repository.js';

interface TokenPayload {
  op: string;
  params_hash: string;
  exp: number;
  sig: string;
}

const usedTokens = new Set<string>();

function sortedStringify(params: Record<string, unknown>): string {
  const sorted = Object.keys(params)
    .sort()
    .reduce(
      (acc, key) => {
        acc[key] = params[key];
        return acc;
      },
      {} as Record<string, unknown>,
    );
  return JSON.stringify(sorted);
}

function hmac(data: string, key: string): string {
  return createHmac('sha256', key).update(data).digest('hex');
}

export function generateToken(
  operation: string,
  params: Record<string, unknown>,
  secret: string,
): { token: string; expiresAt: string } {
  const exp = Math.floor(Date.now() / 1000) + 300; // 5 minutes
  const paramsHash = hmac(sortedStringify(params), 'params');
  const sig = hmac(`${operation}:${paramsHash}:${exp}`, secret);

  const payload: TokenPayload = { op: operation, params_hash: paramsHash, exp, sig };
  const token = Buffer.from(JSON.stringify(payload)).toString('base64');
  const expiresAt = new Date(exp * 1000).toISOString();

  return { token, expiresAt };
}

export function validateToken(
  token: string,
  operation: string,
  params: Record<string, unknown>,
  secret: string,
  stateRepo?: StateRepository,
): true {
  // 1. Decode
  let payload: TokenPayload;
  try {
    payload = JSON.parse(Buffer.from(token, 'base64').toString('utf-8')) as TokenPayload;
  } catch {
    throw new Error('Invalid confirmation token: decode failed');
  }

  // 2. Verify sig
  const expectedSig = hmac(`${payload.op}:${payload.params_hash}:${payload.exp}`, secret);
  if (payload.sig !== expectedSig) {
    throw new Error('Invalid confirmation token: signature mismatch');
  }

  // 3. Check expiration
  const now = Math.floor(Date.now() / 1000);
  if (now > payload.exp) {
    throw new Error('Confirmation token expired');
  }

  // 4. Match operation
  if (payload.op !== operation) {
    throw new Error('Confirmation token: operation mismatch');
  }

  // 5. Match params hash
  const expectedParamsHash = hmac(sortedStringify(params), 'params');
  if (payload.params_hash !== expectedParamsHash) {
    throw new Error('Confirmation token: parameters mismatch');
  }

  // 6. Single-use check
  const tokenSig = payload.sig;
  if (usedTokens.has(tokenSig)) {
    throw new Error('Confirmation token already used');
  }
  if (stateRepo?.isTokenConsumed(tokenSig)) {
    throw new Error('Confirmation token already used');
  }

  // Mark as consumed
  usedTokens.add(tokenSig);
  stateRepo?.markTokenConsumed(tokenSig);

  return true;
}

export function extractTokenSig(token: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(token, 'base64').toString('utf-8')) as TokenPayload;
    return payload.sig ?? null;
  } catch {
    return null;
  }
}
