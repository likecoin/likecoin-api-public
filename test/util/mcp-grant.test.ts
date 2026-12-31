import crypto from 'crypto';
import {
  describe, it, expect, vi, beforeEach, afterEach,
} from 'vitest';
import { MCP_RESOURCE_URL as RESOURCE } from '../../config/config';
import {
  db, likeNFTBookUserCollection, mcpCodeCollection, mcpGrantCollection,
} from '../../src/util/firebase';
import { parseScope, type McpScope } from '../../src/util/api/mcp/scopes';
import {
  createAuthorizationCode,
  exchangeAuthorizationCode,
  refreshGrant,
  verifyAccessToken,
  isMcpAllowed,
  revokeToken,
  listGrants,
  revokeGrant,
} from '../../src/util/api/mcp/grant';

const WALLET_A = '0x1111111111111111111111111111111111111111';
const WALLET_B = '0x2222222222222222222222222222222222222222';
const WALLET_NEW = '0x3333333333333333333333333333333333333333';
const VERIFIER = 'test-code-verifier-0123456789-abcdefghijklmnopq';

const s256 = (verifier: string) => crypto.createHash('sha256').update(verifier).digest('base64url');

const base = {
  wallet: WALLET_A,
  clientId: 'https://client.example/meta.json',
  clientName: 'Agent',
  redirectUri: 'https://client.example/cb',
  scopes: ['books:read'] as McpScope[],
  codeChallenge: s256(VERIFIER),
  resource: RESOURCE,
};

const exchange = (code: string, over = {}) => exchangeAuthorizationCode({
  code,
  clientId: base.clientId,
  redirectUri: base.redirectUri,
  codeVerifier: VERIFIER,
  resource: RESOURCE,
  ...over,
});

describe('MCP OAuth grant', () => {
  beforeEach(async () => {
    await likeNFTBookUserCollection.doc(WALLET_A).set({ isMcpBlocked: false });
    await likeNFTBookUserCollection.doc(WALLET_B).set({ isMcpBlocked: false });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('parseScope rejects unknown and disabled scopes', () => {
    expect(parseScope('books:read sales:read')).toEqual(['books:read', 'sales:read']);
    expect(() => parseScope('books:publish')).toThrow('INVALID_SCOPE');
    expect(() => parseScope('write:nftbook')).toThrow('INVALID_SCOPE');
    expect(() => parseScope(undefined)).toThrow('INVALID_SCOPE');
  });

  it('issues read scopes to a wallet with no book user record', async () => {
    const tokens = await exchange(await createAuthorizationCode({ ...base, wallet: WALLET_NEW }));
    expect(await verifyAccessToken(tokens.access_token)).toMatchObject({ wallet: WALLET_NEW });
  });

  it('refuses an authorization code for a blocked wallet', async () => {
    await likeNFTBookUserCollection.doc(WALLET_A).update({ isMcpBlocked: true });
    await expect(createAuthorizationCode(base))
      .rejects.toMatchObject({ message: 'MCP_NOT_ENABLED', status: 403 });
  });

  it('allows scopes which write only for an allowlisted wallet', async () => {
    const write: McpScope[] = ['books:read', 'books:write'];
    expect(await isMcpAllowed(WALLET_NEW, write)).toBe(false);
    expect(await isMcpAllowed(WALLET_A, ['books:publish'])).toBe(false);
    await likeNFTBookUserCollection.doc(WALLET_A).update({ isMcpWriteEnabled: true });
    expect(await isMcpAllowed(WALLET_A, write)).toBe(true);
    await likeNFTBookUserCollection.doc(WALLET_A).update({ isMcpBlocked: true });
    expect(await isMcpAllowed(WALLET_A, write)).toBe(false);
  });

  it('issues a usable access token when a code is exchanged', async () => {
    const tokens = await exchange(await createAuthorizationCode(base));
    expect(tokens.expires_in).toBe(3600);
    expect(tokens.scope).toBe('books:read');
    expect(await verifyAccessToken(tokens.access_token))
      .toMatchObject({ wallet: WALLET_A, scopes: ['books:read'] });
  });

  it('rejects a mismatched code_verifier, redirect_uri, client_id or resource', async () => {
    for (const over of [
      { codeVerifier: 'wrong' }, { redirectUri: 'https://evil.example/cb' },
      { clientId: 'https://other.example/meta.json' }, { resource: 'https://other.example/mcp' },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(exchange(await createAuthorizationCode(base), over)).rejects.toThrow('INVALID_GRANT');
    }
  });

  it('fails a replayed code and revokes the grant it issued', async () => {
    const code = await createAuthorizationCode(base);
    const tokens = await exchange(code);
    await expect(exchange(code)).rejects.toThrow('INVALID_GRANT');
    expect(await verifyAccessToken(tokens.access_token)).toBeNull();
  });

  it('expires an authorization code after 60 seconds', async () => {
    vi.useFakeTimers();
    const code = await createAuthorizationCode(base);
    vi.advanceTimersByTime(61_000);
    await expect(exchange(code)).rejects.toThrow('INVALID_GRANT');
  });

  it('rotates on refresh and revokes the grant when an old refresh token is reused', async () => {
    const first = await exchange(await createAuthorizationCode(base));
    const second = await refreshGrant({
      refreshToken: first.refresh_token, clientId: base.clientId,
    });
    expect(await verifyAccessToken(first.access_token)).toBeNull();
    await expect(refreshGrant({ refreshToken: first.refresh_token, clientId: base.clientId }))
      .rejects.toThrow('INVALID_GRANT');
    expect(await verifyAccessToken(second.access_token)).toBeNull();
  });

  const refresh = (refreshToken: string) => refreshGrant({
    refreshToken, clientId: base.clientId,
  });

  it('revokes the grant when a refresh token more than 5 rotations old is reused', async () => {
    const first = await exchange(await createAuthorizationCode(base));
    let latest = first;
    for (let i = 0; i < 7; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      latest = await refresh(latest.refresh_token);
    }
    await expect(refresh(first.refresh_token)).rejects.toThrow('INVALID_GRANT');
    expect(await verifyAccessToken(latest.access_token)).toBeNull();
  });

  it('rejects a refresh secret never issued without revoking the grant', async () => {
    const tokens = await exchange(await createAuthorizationCode(base));
    const [grantId] = tokens.refresh_token.split('.');
    const [, secret] = tokens.refresh_token.split('.');
    for (const forged of [
      `${grantId}.garbage`,
      `${grantId}.random.wronghmac`,
      `${grantId}.${secret}.wronghmac`,
      tokens.access_token,
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(refresh(forged)).rejects.toThrow('INVALID_GRANT');
    }
    expect(await verifyAccessToken(tokens.access_token)).not.toBeNull();
    await expect(refresh(tokens.refresh_token)).resolves.toHaveProperty('access_token');
  });

  it('refuses to refresh once the wallet is blocked', async () => {
    const tokens = await exchange(await createAuthorizationCode(base));
    await likeNFTBookUserCollection.doc(WALLET_A).update({ isMcpBlocked: true });
    await expect(refresh(tokens.refresh_token))
      .rejects.toMatchObject({ message: 'MCP_NOT_ENABLED', status: 403 });
  });

  it('refuses to exchange a code once the wallet is blocked, and creates no grant', async () => {
    const code = await createAuthorizationCode(base);
    await likeNFTBookUserCollection.doc(WALLET_A).update({ isMcpBlocked: true });
    await expect(exchange(code))
      .rejects.toMatchObject({ message: 'MCP_NOT_ENABLED', status: 403 });
    expect((await mcpGrantCollection.get()).size).toBe(0);
  });

  it('reads the MCP flags inside the exchange and refresh transactions, so a concurrent block retries them', async () => {
    const reads: unknown[] = [];
    const { runTransaction } = db;
    const spy = vi.spyOn(db, 'runTransaction').mockImplementation((update: any) => (
      runTransaction((t: any) => update({
        ...t,
        get: async (ref: any) => {
          const snapshot = await t.get(ref);
          reads.push(snapshot.data());
          return snapshot;
        },
      }))
    ));
    const tokens = await exchange(await createAuthorizationCode(base));
    expect(reads).toContainEqual(expect.objectContaining({ isMcpBlocked: false }));
    reads.length = 0;
    await refresh(tokens.refresh_token);
    expect(reads).toContainEqual(expect.objectContaining({ isMcpBlocked: false }));
    spy.mockRestore();
  });

  it('stores an expireAt for TTL on codes and grants', async () => {
    vi.useFakeTimers();
    const day = 24 * 60 * 60 * 1000;
    const createdAt = Date.now();
    const code = await createAuthorizationCode(base);
    const [codeDoc] = (await mcpCodeCollection.get()).docs;
    expect(codeDoc.data().expireAt.toMillis()).toBe(createdAt + day);

    const tokens = await exchange(code);
    const [grantId] = tokens.refresh_token.split('.');
    const grantExpireAt = async () => (
      await mcpGrantCollection.doc(grantId).get()
    ).data()?.expireAt.toMillis();
    expect(await grantExpireAt()).toBe(createdAt + 90 * day);

    vi.advanceTimersByTime(day);
    await refresh(tokens.refresh_token);
    expect(await grantExpireAt()).toBe(createdAt + 91 * day);
  });

  it('revokes a grant by its access token or its refresh token', async () => {
    for (const key of ['access_token', 'refresh_token'] as const) {
      // eslint-disable-next-line no-await-in-loop
      const tokens = await exchange(await createAuthorizationCode(base));
      // eslint-disable-next-line no-await-in-loop
      await revokeToken(tokens[key]);
      // eslint-disable-next-line no-await-in-loop
      expect(await verifyAccessToken(tokens.access_token)).toBeNull();
      // eslint-disable-next-line no-await-in-loop
      await expect(refresh(tokens.refresh_token)).rejects.toThrow('INVALID_GRANT');
    }
  });

  it('revokes a grant by a rotated-out refresh token', async () => {
    const first = await exchange(await createAuthorizationCode(base));
    const second = await refresh(first.refresh_token);
    await revokeToken(first.refresh_token);
    expect(await verifyAccessToken(second.access_token)).toBeNull();
    await expect(refresh(second.refresh_token)).rejects.toThrow('INVALID_GRANT');
  });

  it('invalidates issued access tokens as soon as the wallet is blocked', async () => {
    const tokens = await exchange(await createAuthorizationCode(base));
    await likeNFTBookUserCollection.doc(WALLET_A).update({ isMcpBlocked: true });
    expect(await verifyAccessToken(tokens.access_token)).toBeNull();
  });

  it('ignores revocation of an unknown token without throwing', async () => {
    const tokens = await exchange(await createAuthorizationCode(base));
    const [grantId] = tokens.access_token.split('.');
    for (const t of ['', 'abc', `${grantId}.garbage`, `${crypto.randomUUID()}.garbage`]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(revokeToken(t)).resolves.toBeUndefined();
    }
    expect(await verifyAccessToken(tokens.access_token)).not.toBeNull();
  });

  it('does not list a grant whose refresh token has expired', async () => {
    vi.useFakeTimers();
    await exchange(await createAuthorizationCode(base));
    vi.advanceTimersByTime(90 * 24 * 60 * 60 * 1000 + 1);
    expect(await listGrants(WALLET_A)).toEqual([]);
  });

  it('still verifies a token when writing lastUsedAt fails', async () => {
    const tokens = await exchange(await createAuthorizationCode(base));
    const [grantId] = tokens.access_token.split('.');
    const ref = mcpGrantCollection.doc(grantId);
    const update = vi.fn().mockRejectedValue(new Error('UNAVAILABLE'));
    const spy = vi.spyOn(mcpGrantCollection, 'doc').mockReturnValueOnce({ ...ref, update } as any);
    expect(await verifyAccessToken(tokens.access_token)).toMatchObject({ wallet: WALLET_A });
    expect(update).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('keeps the original revokedAt when revoked again', async () => {
    vi.useFakeTimers();
    const code = await createAuthorizationCode(base);
    const tokens = await exchange(code);
    const [grantId] = tokens.access_token.split('.');
    const revokedAt = async () => (await mcpGrantCollection.doc(grantId).get()).data()?.revokedAt;
    await revokeGrant(WALLET_A, grantId);
    const first = await revokedAt();
    vi.advanceTimersByTime(1000);
    await revokeGrant(WALLET_A, grantId);
    await expect(exchange(code)).rejects.toThrow('INVALID_GRANT');
    expect(await revokedAt()).toBe(first);
  });

  it('expires an access token after 3600 seconds', async () => {
    vi.useFakeTimers();
    const tokens = await exchange(await createAuthorizationCode(base));
    vi.advanceTimersByTime(3_601_000);
    expect(await verifyAccessToken(tokens.access_token)).toBeNull();
  });

  it('invalidates the access token on revocation, which only the owner may do', async () => {
    const tokens = await exchange(await createAuthorizationCode(base));
    const [grant] = await listGrants(WALLET_A);
    await expect(revokeGrant(WALLET_B, grant.id)).rejects.toThrow('GRANT_NOT_FOUND');
    await revokeGrant(WALLET_A, grant.id);
    expect(await verifyAccessToken(tokens.access_token)).toBeNull();
    expect(await listGrants(WALLET_A)).toEqual([]);
  });

  it('returns null for a malformed or unknown token without throwing', async () => {
    for (const t of ['', 'abc', 'nope.nope', 'a.b.c']) {
      // eslint-disable-next-line no-await-in-loop
      expect(await verifyAccessToken(t)).toBeNull();
    }
  });

  it('returns null for a token issued for another resource', async () => {
    const resource = 'https://other.example/mcp';
    const code = await createAuthorizationCode({ ...base, resource });
    const tokens = await exchange(code, { resource });
    expect(await verifyAccessToken(tokens.access_token)).toBeNull();
  });
});
