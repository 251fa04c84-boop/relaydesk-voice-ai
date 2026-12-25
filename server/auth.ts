import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { DatabaseSync } from 'node:sqlite';

const PASSWORD_HASH_META_KEY = 'operator_password_hash';
const PASSWORD_SETUP_AT_KEY = 'operator_setup_at';
const SETUP_COMPLETED_KEY = 'operator_setup_completed';
const USED_SETUP_TOKEN_HASH_KEY = 'operator_setup_token_used_hash';

const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const WS_TICKET_TTL_MS = 30 * 1000;
export const MIN_SETUP_TOKEN_LENGTH = 24;
export const MIN_OPERATOR_PASSWORD_LENGTH = 12;

export interface OperatorSession {
  tokenHash: string;
  operatorLabel: string;
  createdAt: number;
  expiresAt: number;
}

interface WsTicketEntry {
  tokenHash: string;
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

function timingSafeCompareDigests(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

export class OperatorAuthService {
  private readonly db: DatabaseSync;
  private readonly envPassword: string | null;
  private readonly envSetupToken: string | null;
  private readonly sessionTtlMs: number;
  private readonly wsTickets = new Map<string, WsTicketEntry>();

  constructor(
    db: DatabaseSync,
    options?: {
      envPassword?: string;
      envSetupToken?: string;
      sessionTtlMs?: number;
    }
  ) {
    this.db = db;
    const rawEnv = options?.envPassword ?? process.env.OPERATOR_PASSWORD ?? '';
    this.envPassword = rawEnv.trim().length > 0 ? rawEnv.trim() : null;

    const rawSetup = options?.envSetupToken ?? process.env.OPERATOR_SETUP_TOKEN ?? '';
    this.envSetupToken = rawSetup.trim().length > 0 ? rawSetup.trim() : null;

    this.sessionTtlMs = options?.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  }

  private getMetaValue(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  private isSetupCompleted(): boolean {
    return (
      this.getMetaValue(SETUP_COMPLETED_KEY) === 'true' ||
      this.getMetaValue(PASSWORD_HASH_META_KEY) !== null
    );
  }

  isSetupRequired(): boolean {
    if (this.envPassword) return false;
    return !this.isSetupCompleted();
  }

  isBootstrapConfigured(): boolean {
    if (this.envPassword || this.isSetupCompleted()) return false;
    if (!this.envSetupToken || this.envSetupToken.length < MIN_SETUP_TOKEN_LENGTH) {
      return false;
    }
    const usedHash = this.getMetaValue(USED_SETUP_TOKEN_HASH_KEY);
    if (usedHash && timingSafeCompareDigests(hashToken(this.envSetupToken), usedHash)) {
      return false;
    }
    return true;
  }

  usesEnvPassword(): boolean {
    return Boolean(this.envPassword);
  }

  claimInitialPassword(params: {
    setupToken: string;
    password: string;
  }): { ok: true; token: string; expiresAt: number } | { ok: false; status: number; error: string } {
    if (this.envPassword) {
      return {
        ok: false,
        status: 409,
        error: 'Operator access is already managed by server configuration.',
      };
    }

    if (this.isSetupCompleted()) {
      return {
        ok: false,
        status: 409,
        error: 'Operator initialization is permanently closed. Please sign in.',
      };
    }

    if (!this.envSetupToken || this.envSetupToken.length < MIN_SETUP_TOKEN_LENGTH) {
      return {
        ok: false,
        status: 503,
        error:
          'Operator initialization is locked. Configure OPERATOR_PASSWORD or a high-entropy OPERATOR_SETUP_TOKEN (24+ characters) on the server.',
      };
    }

    const candidateToken = params.setupToken.trim();
    if (!candidateToken) {
      return {
        ok: false,
        status: 401,
        error: 'A valid one-time setup secret is required.',
      };
    }

    if (!timingSafeCompareDigests(candidateToken, this.envSetupToken)) {
      return {
        ok: false,
        status: 401,
        error: 'Invalid one-time setup secret.',
      };
    }

    // Reject if the configured setup token was already consumed previously
    const consumedHash = this.getMetaValue(USED_SETUP_TOKEN_HASH_KEY);
    if (consumedHash && timingSafeCompareDigests(hashToken(this.envSetupToken), consumedHash)) {
      return {
        ok: false,
        status: 409,
        error: 'The configured setup secret has already been used. Rotate it or set OPERATOR_PASSWORD.',
      };
    }

    const candidatePassword = params.password.trim();
    if (candidatePassword.length < MIN_OPERATOR_PASSWORD_LENGTH) {
      return {
        ok: false,
        status: 400,
        error: `Choose an operator password of at least ${MIN_OPERATOR_PASSWORD_LENGTH} characters.`,
      };
    }

    const nowIso = new Date().toISOString();
    const hashedPassword = hashPassword(candidatePassword);
    const setupTokenHash = hashToken(this.envSetupToken);

    // Atomic IMMEDIATE write transaction guarantees strictly one concurrent caller can win
    try {
      this.db.exec('BEGIN IMMEDIATE;');

      const alreadyDone = this.isSetupCompleted();
      if (alreadyDone) {
        this.db.exec('ROLLBACK;');
        return {
          ok: false,
          status: 409,
          error: 'Operator initialization is permanently closed. Please sign in.',
        };
      }

      const insert = this.db.prepare(
        'INSERT OR IGNORE INTO meta (key, value, updated_at) VALUES (?, ?, ?)'
      );
      const pwdInsert = insert.run(PASSWORD_HASH_META_KEY, hashedPassword, nowIso);
      const doneInsert = insert.run(SETUP_COMPLETED_KEY, 'true', nowIso);

      if (Number(pwdInsert.changes) === 0 || Number(doneInsert.changes) === 0) {
        this.db.exec('ROLLBACK;');
        return {
          ok: false,
          status: 409,
          error: 'Operator initialization is permanently closed. Please sign in.',
        };
      }

      insert.run(PASSWORD_SETUP_AT_KEY, nowIso, nowIso);
      insert.run(USED_SETUP_TOKEN_HASH_KEY, setupTokenHash, nowIso);
      this.db.exec('COMMIT;');
    } catch {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Transaction may already be closed
      }
      return {
        ok: false,
        status: 409,
        error: 'Operator initialization could not be completed. Please retry or sign in.',
      };
    }

    const session = this.createSession('Operator');
    return { ok: true, ...session };
  }

  verifyCredentials(password: string): boolean {
    const candidate = password.trim();
    if (!candidate) return false;
    if (this.envPassword) {
      return timingSafeCompareDigests(candidate, this.envPassword);
    }
    const stored = this.getMetaValue(PASSWORD_HASH_META_KEY);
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

  revokeBearerToken(authHeader: string | undefined): string | null {
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const rawToken = authHeader.slice('Bearer '.length).trim();
    if (!rawToken) return null;
    const tokenHash = hashToken(rawToken);
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    for (const [ticket, entry] of this.wsTickets) {
      if (entry.tokenHash === tokenHash) this.wsTickets.delete(ticket);
    }
    return tokenHash;
  }

  issueWsTicket(session: OperatorSession, purpose: 'events' | 'live'): { ticket: string; expiresAt: number } {
    this.pruneExpiredTickets();
    const ticket = crypto.randomBytes(24).toString('base64url');
    const expiresAt = Math.min(Date.now() + WS_TICKET_TTL_MS, session.expiresAt);
    this.wsTickets.set(ticket, { tokenHash: session.tokenHash, purpose, expiresAt });
    return { ticket, expiresAt };
  }

  consumeWsTicket(ticket: string | null, expectedPurpose: 'events' | 'live'): string | null {
    this.pruneExpiredTickets();
    if (!ticket) return null;
    const entry = this.wsTickets.get(ticket);
    if (!entry) return null;
    // Always delete immediately so tickets are strictly single-use.
    this.wsTickets.delete(ticket);
    if (entry.purpose !== expectedPurpose || entry.expiresAt <= Date.now()) return null;
    const session = this.db.prepare(
      'SELECT expires_at FROM sessions WHERE token_hash = ?'
    ).get(entry.tokenHash) as { expires_at: number } | undefined;
    if (!session || session.expires_at <= Date.now()) {
      if (session) this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(entry.tokenHash);
      return null;
    }
    return entry.tokenHash;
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
          ? 'Operator initialization required before accessing RelayDesk.'
          : 'Sign in required to access this endpoint.',
        setupRequired: this.isSetupRequired(),
      });
      return;
    }
    (req as Request & { operator?: OperatorSession }).operator = session;
    next();
  };
}
