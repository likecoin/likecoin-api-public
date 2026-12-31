import crypto from 'crypto';
import type { Transaction } from 'firebase-admin/firestore';
import {
  db, likeNFTBookUserCollection, mcpCodeCollection, mcpGrantCollection, Timestamp,
} from '../../firebase';
import { ValidationError } from '../../ValidationError';
import { MCP_RESOURCE_URL } from '../../../../config/config';
import { MCP_ALLOWLISTED_SCOPES, type McpScope } from './scopes';
import type { McpCodeData, McpGrantData } from '../../../types/firestore';

export type { McpCodeData, McpGrantData };

const CODE_TTL_MS = 60 * 1000;
// Kept well past the code's validity, so a replay can still be detected.
const CODE_RETENTION_MS = 24 * 60 * 60 * 1000;
const ACCESS_TOKEN_TTL_S = 3600;
const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const LAST_USED_WRITE_INTERVAL_MS = 60 * 1000;
// Restricted so untrusted input can never reach doc() as another Firestore path.
const GRANT_ID_PATTERN = '[0-9a-f-]{36}';
const GRANT_ID_REGEX = new RegExp(`^${GRANT_ID_PATTERN}$`);
const SECRET_PATTERN = '[A-Za-z0-9_-]+';
// Access tokens are `id.secret`, refresh tokens append the secret's HMAC.
const TOKEN_REGEX = new RegExp(
  `^(${GRANT_ID_PATTERN})\\.(${SECRET_PATTERN})(?:\\.(${SECRET_PATTERN}))?$`,
);

export interface McpGrantContext {
  grantId: string;
  wallet: string;
  clientId: string;
  scopes: McpScope[];
}

/* eslint-disable camelcase -- OAuth token response field names */
export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}
/* eslint-enable camelcase */

function randomSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function sha256(value: string, encoding: 'hex' | 'base64url' = 'hex'): string {
  return crypto.createHash('sha256').update(value).digest(encoding);
}

function safeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);
  return bufferA.length === bufferB.length && crypto.timingSafeEqual(bufferA, bufferB);
}

function parseToken(token: string) {
  const match = TOKEN_REGEX.exec(token);
  if (!match) return null;
  const [, grantId, secret, mac] = match;
  return { grantId, secret, mac };
}

function signRefreshSecret(familyKey: string, secret: string): string {
  return crypto.createHmac('sha256', familyKey).update(secret).digest('base64url');
}

function isFamilyRefreshToken(
  familyKey: string,
  { secret, mac }: { secret: string; mac?: string },
): boolean {
  return !!mac && safeEqual(mac, signRefreshSecret(familyKey, secret));
}

function issueTokens(grantId: string, scopes: McpScope[], familyKey: string) {
  const accessToken = `${grantId}.${randomSecret()}`;
  const refreshSecret = randomSecret();
  const refreshToken = `${grantId}.${refreshSecret}.${signRefreshSecret(familyKey, refreshSecret)}`;
  const now = Date.now();
  const stored = {
    accessTokenHash: sha256(accessToken),
    accessTokenExpiresAt: now + ACCESS_TOKEN_TTL_S * 1000,
    refreshTokenHash: sha256(refreshToken),
    refreshTokenExpiresAt: now + REFRESH_TOKEN_TTL_MS,
    expireAt: Timestamp.fromMillis(now + REFRESH_TOKEN_TTL_MS),
  };
  const response: TokenResponse = {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_S,
    refresh_token: refreshToken,
    scope: scopes.join(' '),
  };
  return { stored, response };
}

// Pass the transaction when inside one, so that a concurrent change of the flags makes it retry.
export async function isMcpAllowed(
  wallet: string,
  scopes: McpScope[],
  t?: Transaction,
): Promise<boolean> {
  const ref = likeNFTBookUserCollection.doc(wallet);
  const data = (await (t ? t.get(ref) : ref.get())).data();
  if (data?.isMcpBlocked) return false;
  return (
    data?.isMcpWriteEnabled === true
    || !scopes.some((scope) => MCP_ALLOWLISTED_SCOPES.includes(scope))
  );
}

async function assertMcpAllowed(
  wallet: string,
  scopes: McpScope[],
  t?: Transaction,
): Promise<void> {
  if (!await isMcpAllowed(wallet, scopes, t)) {
    throw new ValidationError('MCP_NOT_ENABLED', 403);
  }
}

export async function createAuthorizationCode(input: {
  wallet: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  scopes: McpScope[];
  codeChallenge: string;
  resource: string;
}): Promise<string> {
  await assertMcpAllowed(input.wallet, input.scopes);
  const code = randomSecret();
  await mcpCodeCollection.doc(sha256(code)).create({
    ...input,
    expiresAt: Date.now() + CODE_TTL_MS,
    expireAt: Timestamp.fromMillis(Date.now() + CODE_RETENTION_MS),
    grantId: null,
  });
  return code;
}

export async function exchangeAuthorizationCode(input: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  resource: string;
}): Promise<TokenResponse> {
  const codeRef = mcpCodeCollection.doc(sha256(input.code));
  const response = await db.runTransaction(async (t) => {
    const data = (await t.get(codeRef)).data();
    if (!data) return null;
    if (data.grantId) {
      // Returned rather than thrown, since throwing would abort the revocation.
      const usedGrantRef = mcpGrantCollection.doc(data.grantId);
      const grant = (await t.get(usedGrantRef)).data();
      if (grant && !grant.revokedAt) t.update(usedGrantRef, { revokedAt: Date.now() });
      return null;
    }
    if (
      Date.now() >= data.expiresAt
      || data.clientId !== input.clientId
      || data.redirectUri !== input.redirectUri
      || data.resource !== input.resource
      || !safeEqual(sha256(input.codeVerifier, 'base64url'), data.codeChallenge)
    ) {
      return null;
    }

    await assertMcpAllowed(data.wallet, data.scopes, t);
    const grantId = crypto.randomUUID();
    const refreshFamilyKey = randomSecret();
    const tokens = issueTokens(grantId, data.scopes, refreshFamilyKey);
    t.create(mcpGrantCollection.doc(grantId), {
      wallet: data.wallet,
      clientId: data.clientId,
      clientName: data.clientName,
      scopes: data.scopes,
      resource: data.resource,
      ...tokens.stored,
      refreshFamilyKey,
      createdAt: Date.now(),
      lastUsedAt: null,
      revokedAt: null,
    });
    t.update(codeRef, { grantId });
    return tokens.response;
  });
  if (!response) throw new ValidationError('INVALID_GRANT', 400);
  return response;
}

export async function refreshGrant(input: {
  refreshToken: string;
  clientId: string;
}): Promise<TokenResponse> {
  const parsed = parseToken(input.refreshToken);
  if (!parsed) throw new ValidationError('INVALID_GRANT', 400);
  const { grantId } = parsed;
  const grantRef = mcpGrantCollection.doc(grantId);
  const response = await db.runTransaction(async (t) => {
    const data = (await t.get(grantRef)).data();
    if (!data || data.revokedAt || data.clientId !== input.clientId) return null;
    if (!safeEqual(sha256(input.refreshToken), data.refreshTokenHash)) {
      // Only an issued token proves leakage, a made-up one must not revoke the grant.
      if (isFamilyRefreshToken(data.refreshFamilyKey, parsed)) {
        t.update(grantRef, { revokedAt: Date.now() });
      }
      return null;
    }
    if (Date.now() >= data.refreshTokenExpiresAt) return null;
    await assertMcpAllowed(data.wallet, data.scopes, t);
    const tokens = issueTokens(grantId, data.scopes, data.refreshFamilyKey);
    t.update(grantRef, tokens.stored);
    return tokens.response;
  });
  if (!response) throw new ValidationError('INVALID_GRANT', 400);
  return response;
}

export async function verifyAccessToken(token: string): Promise<McpGrantContext | null> {
  const grantId = parseToken(token)?.grantId;
  if (!grantId) return null;
  const grantRef = mcpGrantCollection.doc(grantId);
  const data = (await grantRef.get()).data();
  const now = Date.now();
  if (
    !data
    || data.revokedAt
    || data.resource !== MCP_RESOURCE_URL
    || now >= data.accessTokenExpiresAt
    || !safeEqual(sha256(token), data.accessTokenHash)
  ) {
    return null;
  }
  // Checked on every call, so that blocking a wallet cuts off the tokens it already issued.
  if (!await isMcpAllowed(data.wallet, data.scopes)) return null;
  if (!data.lastUsedAt || now - data.lastUsedAt >= LAST_USED_WRITE_INTERVAL_MS) {
    // Usage bookkeeping only, so a failed write must not reject a valid token.
    await grantRef.update({ lastUsedAt: now }).catch(() => {});
  }
  const { wallet, clientId, scopes } = data;
  return {
    grantId, wallet, clientId, scopes,
  };
}

export async function revokeToken(token: string): Promise<void> {
  const parsed = parseToken(token);
  if (!parsed) return;
  const grantRef = mcpGrantCollection.doc(parsed.grantId);
  const data = (await grantRef.get()).data();
  if (!data || data.revokedAt) return;
  // A rotated-out refresh token revokes too, but a rotated-out access token cannot be verified.
  const isIssuedToken = (
    safeEqual(sha256(token), data.accessTokenHash)
    || isFamilyRefreshToken(data.refreshFamilyKey, parsed)
  );
  if (isIssuedToken) await grantRef.update({ revokedAt: Date.now() });
}

export async function listGrants(wallet: string): Promise<Array<{
  id: string;
  clientId: string;
  clientName: string;
  scopes: McpScope[];
  createdAt: number;
  lastUsedAt: number | null;
}>> {
  const snapshot = await mcpGrantCollection.where('wallet', '==', wallet).get();
  return snapshot.docs
    .map((doc) => ({ id: doc.id, ...doc.data() }))
    .filter((grant) => !grant.revokedAt && Date.now() < grant.refreshTokenExpiresAt)
    .map(({
      id, clientId, clientName, scopes, createdAt, lastUsedAt,
    }) => ({
      id, clientId, clientName, scopes, createdAt, lastUsedAt,
    }));
}

export async function revokeGrant(wallet: string, grantId: string): Promise<void> {
  const grantRef = GRANT_ID_REGEX.test(grantId) ? mcpGrantCollection.doc(grantId) : null;
  const data = grantRef && (await grantRef.get()).data();
  if (!grantRef || data?.wallet !== wallet) {
    throw new ValidationError('GRANT_NOT_FOUND', 404);
  }
  if (!data.revokedAt) await grantRef.update({ revokedAt: Date.now() });
}
