import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { timingSafeEqualStrings } from './security.ts';

const PASSWORD_HASH_META_KEY = 'operator_password_hash';
const PASSWORD_SETUP_AT_KEY = 'operator_setup_at';
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const WS_TICKET_TTL_MS = 30 * 1000;

export interface OperatorSession {
  tokenHash: string;
  operatorLabel: string;
  createdAt: number;
  expiresAt: number;
}

interface WsTicketEntry {
  operatorLabel: string;
  purpose: 'events' | 'live';
  expiresAt: number;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPasswordHash(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexHash] = parts;
  if (!salt || !hexHash) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(hexHash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export class OperatorAuthService {
  private readonly db: DatabaseSync;
  private readonly envPassword: string | null;
  private readonly sessionTtlMs: number;
  private readonly wsTickets = new Map<string, WsTicketEntry>();

  constructor(db: DatabaseSync, options?: { envPassword?: string; sessionTtlMs?: number }) {
    this.db = db;
    const rawEnv = options?.envPassword ?? process.env.OPERATOR_PASSWORD ?? '';
    this.envPassword = rawEnv.trim().length > 0 ? rawEnv.trim() : null;
    this.sessionTtlMs = options?.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  }

  private getStoredPasswordHash(): string | null {
    const row = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(PASSWORD_HASH_META_KEY) as { value: string } | undefined;
    return row?.value ?? null;
  }

  isSetupRequired(): boolean {
    if (this.envPassword) return false;
    return this.getStoredPasswordHash() === null;
  }

  usesEnvPassword(): boolean {
    return Boolean(this.envPassword);
  }

  claimInitialPassword(password: string): { ok: true; token: string; expiresAt: number } | { ok: false; status: number; error: string } {
    if (this.envPassword) {
      return {
        ok: false,
        status: 409,
        error: 'Operator password is already managed by the OPERATOR_PASSWORD environment variable.',
      };
    }
    if (password.trim().length < 10) {
      return {
        ok: false,
        status: 400,
        error: 'Choose an operator password of at least 10 characters.',
      };
    }
    const existing = this.getStoredPasswordHash();
    if (existing) {
      return {
        ok: false,
        status: 409,
        error: 'Operator access has already been claimed. Please sign in.',
      };
    }

    const nowIso = new Date().toISOString();
    const hashed = hashPassword(password.trim());
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO meta (key, value, updated_at) VALUES (?, ?, ?)'
    );
    const result = insert.run(PASSWORD_HASH_META_KEY, hashed, nowIso);
    if (Number(result.changes) === 0) {
      return {
        ok: false,
        status: 409,
        error: 'Operator access has already been claimed. Please sign in.',
      };
    }
    insert.run(PASSWORD_SETUP_AT_KEY, nowIso, nowIso);
    const session = this.createSession('Operator');
    return { ok: true, ...session };
  }

  verifyCredentials(password: string): boolean {
    const candidate = password.trim();
    if (!candidate) return false;
    if (this.envPassword) {
      return timingSafeEqualStrings(candidate, this.envPassword);
    }
    const stored = this.getStoredPasswordHash();
    if (!stored) return false;
    return verifyPasswordHash(candidate, stored);
  }

  createSession(operatorLabel = 'Operator'): { token: string; expiresAt: number } {
    this.pruneExpiredSessions();
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const now = Date.now();
    const expiresAt = now + this.sessionTtlMs;

    this.db
      .prepare(
        'INSERT INTO sessions (token_hash, operator_label, created_at, expires_at) VALUES (?, ?, ?, ?)'
      )
      .run(tokenHash, operatorLabel, now, expiresAt);

    return { token, expiresAt };
  }

  validateBearerToken(authHeader: string | undefined): OperatorSession | null {
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const rawToken = authHeader.slice('Bearer '.length).trim();
    if (!rawToken || rawToken.length < 20) return null;

    const tokenHash = hashToken(rawToken);
    const row = this.db
      .prepare(
        'SELECT token_hash, operator_label, created_at, expires_at FROM sessions WHERE token_hash = ?'
      )
      .get(tokenHash) as
      | { token_hash: string; operator_label: string; created_at: number; expires_at: number }
      | undefined;

    if (!row) return null;
    if (row.expires_at <= Date.now()) {
      this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }

    return {
      tokenHash: row.token_hash,
      operatorLabel: row.operator_label,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  revokeBearerToken(authHeader: string | undefined): void {
    if (!authHeader || !authHeader.startsWith('Bearer ')) return;
    const rawToken = authHeader.slice('Bearer '.length).trim();
    if (!rawToken) return;
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(rawToken));
  }

  issueWsTicket(operatorLabel: string, purpose: 'events' | 'live'): { ticket: string; expiresAt: number } {
    this.pruneExpiredTickets();
    const ticket = crypto.randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + WS_TICKET_TTL_MS;
    this.wsTickets.set(ticket, { operatorLabel, purpose, expiresAt });
    return { ticket, expiresAt };
  }

  consumeWsTicket(ticket: string | null, expectedPurpose: 'events' | 'live'): boolean {
    this.pruneExpiredTickets();
    if (!ticket) return false;
    const entry = this.wsTickets.get(ticket);
    if (!entry) return false;
    // Always delete immediately so tickets are strictly single-use
    this.wsTickets.delete(ticket);
    return entry.purpose === expectedPurpose && entry.expiresAt > Date.now();
  }

  private pruneExpiredSessions(): void {
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  }

  private pruneExpiredTickets(): void {
    const now = Date.now();
    for (const [k, v] of this.wsTickets) {
      if (v.expiresAt <= now) this.wsTickets.delete(k);
    }
  }

  requireAuth = (req: Request, res: Response, next: NextFunction): void => {
    const session = this.validateBearerToken(req.headers.authorization);
    if (!session) {
      res.status(401).json({
        error: this.isSetupRequired()
          ? 'Operator setup required before accessing RelayDesk.'
          : 'Sign in required to access this endpoint.',
        setupRequired: this.isSetupRequired(),
      });
      return;
    }
    (req as Request & { operator?: OperatorSession }).operator = session;
    next();
  };
}
