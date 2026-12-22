import crypto from 'node:crypto';
import type { Request } from 'express';

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
  remaining: number;
}

export class SlidingWindowRateLimiter {
  private buckets = new Map<string, number[]>();
  private readonly maxKeys: number;

  constructor(maxKeys = 5000) {
    this.maxKeys = maxKeys;
  }

  check(key: string, limit: number, windowMs: number, now = Date.now()): RateLimitResult {
    const cutoff = now - windowMs;
    const existing = this.buckets.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoff);

    if (active.length >= limit) {
      const oldest = active[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      this.buckets.set(key, active);
      return { allowed: false, retryAfterSec, remaining: 0 };
    }

    active.push(now);
    this.buckets.set(key, active);

    if (this.buckets.size > this.maxKeys) {
      for (const [k, v] of this.buckets) {
        if (v.every((ts) => ts <= cutoff)) this.buckets.delete(k);
        if (this.buckets.size <= this.maxKeys) break;
      }
    }

    return {
      allowed: true,
      retryAfterSec: 0,
      remaining: Math.max(0, limit - active.length),
    };
  }

  clear(): void {
    this.buckets.clear();
  }
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function computeTwilioSignature(
  authToken: string,
  fullUrl: string,
  params: Record<string, unknown> = {}
): string {
  const sortedKeys = Object.keys(params).sort();
  let data = fullUrl;
  for (const key of sortedKeys) {
    const raw = params[key];
    if (Array.isArray(raw)) {
      for (const item of [...raw].map(String).sort()) {
        data += key + item;
      }
    } else if (raw !== undefined && raw !== null) {
      data += key + String(raw);
    }
  }
  return crypto.createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

export interface TwilioValidationResult {
  valid: boolean;
  statusCode: 200 | 403 | 503;
  reason?: string;
}

export function shouldEnforceTwilioSignature(): boolean {
  if (process.env.TWILIO_ENFORCE_SIGNATURE === 'true') return true;
  if (process.env.NODE_ENV === 'production') return true;
  if (process.env.ALLOW_UNSIGNED_TWILIO_DEV === 'true') return false;
  return Boolean(process.env.TWILIO_AUTH_TOKEN);
}

export function validateTwilioWebhookRequest(params: {
  authToken: string | undefined;
  signature: string | undefined;
  candidateUrls: string[];
  bodyParams: Record<string, unknown>;
  isProduction: boolean;
  allowUnsignedDev: boolean;
  enforceSignature: boolean;
}): TwilioValidationResult {
  const token = params.authToken?.trim() || '';
  const mustVerify = params.isProduction || params.enforceSignature || !params.allowUnsignedDev;

  if (!token) {
    if (mustVerify) {
      return {
        valid: false,
        statusCode: 503,
        reason: 'Twilio signature verification cannot run because TWILIO_AUTH_TOKEN is not configured.',
      };
    }
    return { valid: true, statusCode: 200 };
  }

  if (!params.signature || typeof params.signature !== 'string') {
    return {
      valid: false,
      statusCode: 403,
      reason: 'Missing X-Twilio-Signature header.',
    };
  }

  for (const url of params.candidateUrls) {
    const expected = computeTwilioSignature(token, url, params.bodyParams);
    if (timingSafeEqualStrings(params.signature, expected)) {
      return { valid: true, statusCode: 200 };
    }
  }

  return {
    valid: false,
    statusCode: 403,
    reason: 'Invalid X-Twilio-Signature.',
  };
}

export function buildCandidateWebhookUrls(
  baseUrl: string,
  reqPath: string,
  req?: { headers: Record<string, unknown>; protocol?: string }
): string[] {
  const urls = new Set<string>();
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  urls.add(`${normalizedBase}${reqPath}`);
  if (req) {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0]
      .trim();
    if (host) {
      urls.add(`${proto}://${host}${reqPath}`);
    }
  }
  return Array.from(urls);
}

export function buildCandidateWsUrls(
  baseUrl: string,
  reqPath: string,
  req?: { headers: Record<string, unknown>; socket?: object }
): string[] {
  const urls = new Set<string>();
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const httpUrl = `${normalizedBase}${reqPath}`;
  const wsUrl = `${normalizedBase.replace(/^http/i, 'ws')}${reqPath}`;
  urls.add(wsUrl);
  urls.add(httpUrl);

  if (req) {
    const isEncrypted =
      Boolean(req.socket && 'encrypted' in req.socket && (req.socket as { encrypted?: unknown }).encrypted);
    const defaultProto = isEncrypted ? 'https' : 'http';
    const protoHeader = String(req.headers['x-forwarded-proto'] || defaultProto)
      .split(',')[0]
      .trim()
      .toLowerCase();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0]
      .trim();
    if (host) {
      const wsProto = protoHeader === 'http' || protoHeader === 'ws' ? 'ws' : 'wss';
      const httpProto = protoHeader === 'http' || protoHeader === 'ws' ? 'http' : 'https';
      urls.add(`${wsProto}://${host}${reqPath}`);
      urls.add(`${httpProto}://${host}${reqPath}`);
    }
  }
  return Array.from(urls);
}

export function parseAllowedOrigins(appUrl: string): Set<string> {
  const allowed = new Set<string>();
  const add = (value: string) => {
    try {
      const u = new URL(value.trim());
      allowed.add(u.origin.toLowerCase());
    } catch {
      // Ignore malformed origin entries
    }
  };
  if (appUrl && appUrl !== 'MY_APP_URL') add(appUrl);
  const envOrigins = process.env.ALLOWED_ORIGINS || '';
  for (const part of envOrigins.split(',')) {
    if (part.trim()) add(part.trim());
  }
  return allowed;
}

export function isOriginAllowed(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  forwardedHostHeader: string | undefined,
  allowedOrigins: Set<string>,
  isProduction: boolean
): boolean {
  if (!originHeader) {
    // Require Origin on browser WebSocket connections in production
    return !isProduction;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }

  const originLower = parsedOrigin.origin.toLowerCase();
  if (allowedOrigins.has(originLower)) return true;

  const expectedHost = String(forwardedHostHeader || hostHeader || '').split(',')[0].trim().toLowerCase();
  if (expectedHost && parsedOrigin.host.toLowerCase() === expectedHost) return true;

  return false;
}

export function validateE164(phone: string): boolean {
  return /^\+[1-9]\d{6,14}$/.test(phone.trim());
}

export function parseDestinationAllowlist(raw: string | undefined): Set<string> {
  const set = new Set<string>();
  if (!raw) return set;
  for (const part of raw.split(',')) {
    const cleaned = part.trim();
    if (validateE164(cleaned)) set.add(cleaned);
  }
  return set;
}

export function maskPhoneNumber(phone: string | null): string | null {
  if (!phone) return null;
  const trimmed = phone.trim();
  if (trimmed.length <= 4) return '****';
  return `${trimmed.slice(0, 3)}•••${trimmed.slice(-4)}`;
}

export function getClientIp(req: Pick<Request, 'headers' | 'socket'>): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().slice(0, 64);
  }
  return String(req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}
