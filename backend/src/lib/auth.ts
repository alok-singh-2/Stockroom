import crypto from 'node:crypto';
import { NextFunction, Request, Response } from 'express';

export interface AuthContext {
  userId: string;
  companyId: string;
  role: string;
  siteIds?: string[];
}

export interface AuthenticatedRequest extends Request {
  auth?: AuthContext;
}

export interface AuthTokenPayload {
  sub: string;
  companyId: string;
  role: string;
  siteIds?: string[];
  iat: number;
  exp: number;
}

export type MembershipVerifier = (
  userId: string,
  companyId: string,
) => Promise<{ role: string; isActive: boolean; siteIds?: string[] } | null>;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, hexDigest] = parts;
  if (!salt || !hexDigest) {
    return false;
  }
  const expected = Buffer.from(hexDigest, 'hex');
  const actual = crypto.scryptSync(password, salt, 64);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function toBase64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function fromBase64Url(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64');
}

export function signAuthToken(
  claims: { userId: string; companyId: string; role: string; siteIds?: string[] },
  secret: string,
  ttlSeconds = 3600,
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload: AuthTokenPayload = {
    sub: claims.userId,
    companyId: claims.companyId,
    role: claims.role,
    ...(claims.siteIds ? { siteIds: claims.siteIds } : {}),
    iat: now,
    exp: now + ttlSeconds,
  };
  const body = toBase64Url(JSON.stringify(payload));
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest();
  return `${header}.${body}.${toBase64Url(signature)}`;
}

export function verifyAuthToken(token: string, secret: string): AuthTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [header, body, sigPart] = parts;
  if (!header || !body || !sigPart) {
    return null;
  }

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest();
  const actualSig = fromBase64Url(sigPart);
  if (
    expectedSig.length !== actualSig.length ||
    !crypto.timingSafeEqual(expectedSig, actualSig)
  ) {
    return null;
  }

  try {
    const parsed = JSON.parse(fromBase64Url(body).toString('utf8')) as Partial<AuthTokenPayload>;
    if (
      typeof parsed.sub !== 'string' ||
      !parsed.sub ||
      typeof parsed.companyId !== 'string' ||
      !parsed.companyId ||
      typeof parsed.role !== 'string' ||
      !parsed.role ||
      typeof parsed.exp !== 'number'
    ) {
      return null;
    }
    const now = Math.floor(Date.now() / 1000);
    if (parsed.exp <= now) {
      return null;
    }
    return parsed as AuthTokenPayload;
  } catch {
    return null;
  }
}

export function resolveAuthSecret(explicitSecret?: string): string {
  const secret = explicitSecret ?? process.env.AUTH_SECRET;
  if (secret && secret.trim().length > 0) {
    return secret;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('AUTH_SECRET environment variable is required in production');
  }
  return 'stockroom-dev-auth-secret-change-in-prod';
}

export function createBearerAuthMiddleware(options: {
  secret: string;
  verifyMembership?: MembershipVerifier;
}) {
  const { secret, verifyMembership } = options;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    const payload = verifyAuthToken(token, secret);
    if (!payload) {
      res.status(401).json({ error: 'Invalid or expired authentication token' });
      return;
    }

    let role = payload.role;
    let siteIds = payload.siteIds;
    if (verifyMembership) {
      const membership = await verifyMembership(payload.sub, payload.companyId);
      if (!membership || !membership.isActive) {
        res.status(403).json({ error: 'Active company membership required' });
        return;
      }
      role = membership.role;
      if (membership.siteIds !== undefined) {
        siteIds = membership.siteIds;
      }
    }

    (req as AuthenticatedRequest).auth = {
      userId: payload.sub,
      companyId: payload.companyId,
      role,
      ...(siteIds ? { siteIds } : {}),
    };
    next();
  };
}
