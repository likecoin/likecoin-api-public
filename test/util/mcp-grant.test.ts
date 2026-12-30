import crypto from 'crypto';
import {
  describe, it, expect, vi, beforeEach, afterEach,
} from 'vitest';
import { MCP_RESOURCE_URL as RESOURCE } from '../../config/config';
import {
  db, likeNFTBookUserCollection, oauthCodeCollection, oauthGrantCollection,
} from '../../src/util/firebase';
import { parseScope, type McpScope } from '../../src/util/api/mcp/scopes';
import {
  createAuthorizationCode,
  exchangeAuthorizationCode,
  refreshGrant,
  verifyAccessToken,
  revokeToken,
  listGrants,
  revokeGrant,
} from '../../src/util/api/mcp/grant';

const WALLET_A = '0x1111111111111111111111111111111111111111';
const WALLET_B = '0x2222222222222222222222222222222222222222';
const WALLET_NOT_ENABLED = '0x3333333333333333333333333333333333333333';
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
    await likeNFTBookUserCollection.doc(WALLET_A).set({ isMcpEnabled: true });
    await likeNFTBookUserCollection.doc(WALLET_B).set({ isMcpEnabled: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('parseScope 拒絕未知與未啟用的 scope', () => {
    expect(parseScope('books:read sales:read')).toEqual(['books:read', 'sales:read']);
    expect(() => parseScope('books:publish')).toThrow('INVALID_SCOPE');
    expect(() => parseScope('write:nftbook')).toThrow('INVALID_SCOPE');
    expect(() => parseScope(undefined)).toThrow('INVALID_SCOPE');
  });

  it('未開通 MCP 的錢包不能取得授權碼', async () => {
    await expect(createAuthorizationCode({ ...base, wallet: WALLET_NOT_ENABLED }))
      .rejects.toThrow('MCP_NOT_ENABLED');
  });

  it('兌換授權碼後 access token 可用', async () => {
    const tokens = await exchange(await createAuthorizationCode(base));
    expect(tokens.expires_in).toBe(3600);
    expect(tokens.scope).toBe('books:read');
    expect(await verifyAccessToken(tokens.access_token))
      .toMatchObject({ wallet: WALLET_A, scopes: ['books:read'] });
  });

  it('code_verifier、redirect_uri、client_id、resource 任何一項不符都拒絕', async () => {
    for (const over of [
      { codeVerifier: 'wrong' }, { redirectUri: 'https://evil.example/cb' },
      { clientId: 'https://other.example/meta.json' }, { resource: 'https://other.example/mcp' },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(exchange(await createAuthorizationCode(base), over)).rejects.toThrow('INVALID_GRANT');
    }
  });

  it('授權碼重用會失敗並撤銷已發出的授權', async () => {
    const code = await createAuthorizationCode(base);
    const tokens = await exchange(code);
    await expect(exchange(code)).rejects.toThrow('INVALID_GRANT');
    expect(await verifyAccessToken(tokens.access_token)).toBeNull();
  });

  it('授權碼 60 秒後失效', async () => {
    vi.useFakeTimers();
    const code = await createAuthorizationCode(base);
    vi.advanceTimersByTime(61_000);
    await expect(exchange(code)).rejects.toThrow('INVALID_GRANT');
  });

  it('refresh 會輪換，舊 refresh token 重用即撤銷整個授權', async () => {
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

  it('輪換超過 5 次之前的 refresh token 重用同樣撤銷授權', async () => {
    const first = await exchange(await createAuthorizationCode(base));
    let latest = first;
    for (let i = 0; i < 7; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      latest = await refresh(latest.refresh_token);
    }
    await expect(refresh(first.refresh_token)).rejects.toThrow('INVALID_GRANT');
    expect(await verifyAccessToken(latest.access_token)).toBeNull();
  });

  it('從未發出過的 refresh secret 只拒絕，不撤銷授權', async () => {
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

  it('授權後關閉 MCP 即不能 refresh', async () => {
    const tokens = await exchange(await createAuthorizationCode(base));
    await likeNFTBookUserCollection.doc(WALLET_A).update({ isMcpEnabled: false });
    await expect(refresh(tokens.refresh_token))
      .rejects.toMatchObject({ message: 'MCP_NOT_ENABLED', status: 403 });
  });

  it('建立授權碼後關閉 MCP 即不能兌換，也不建立授權', async () => {
    const code = await createAuthorizationCode(base);
    await likeNFTBookUserCollection.doc(WALLET_A).update({ isMcpEnabled: false });
    await expect(exchange(code))
      .rejects.toMatchObject({ message: 'MCP_NOT_ENABLED', status: 403 });
    expect((await oauthGrantCollection.get()).size).toBe(0);
  });

  it('兌換與 refresh 在 transaction 內讀取 MCP 開關，並行停用會令 transaction 重試', async () => {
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
    expect(reads).toContainEqual(expect.objectContaining({ isMcpEnabled: true }));
    reads.length = 0;
    await refresh(tokens.refresh_token);
    expect(reads).toContainEqual(expect.objectContaining({ isMcpEnabled: true }));
    spy.mockRestore();
  });

  it('授權碼與授權紀錄帶有供 TTL 使用的 expireAt', async () => {
    vi.useFakeTimers();
    const day = 24 * 60 * 60 * 1000;
    const createdAt = Date.now();
    const code = await createAuthorizationCode(base);
    const [codeDoc] = (await oauthCodeCollection.get()).docs;
    expect(codeDoc.data().expireAt.toMillis()).toBe(createdAt + day);

    const tokens = await exchange(code);
    const [grantId] = tokens.refresh_token.split('.');
    const grantExpireAt = async () => (
      await oauthGrantCollection.doc(grantId).get()
    ).data()?.expireAt.toMillis();
    expect(await grantExpireAt()).toBe(createdAt + 90 * day);

    vi.advanceTimersByTime(day);
    await refresh(tokens.refresh_token);
    expect(await grantExpireAt()).toBe(createdAt + 91 * day);
  });

  it('access token 與 refresh token 都可以用來撤銷授權', async () => {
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

  it('輪換後用舊的 refresh token 撤銷，仍會撤銷整個授權', async () => {
    const first = await exchange(await createAuthorizationCode(base));
    const second = await refresh(first.refresh_token);
    await revokeToken(first.refresh_token);
    expect(await verifyAccessToken(second.access_token)).toBeNull();
    await expect(refresh(second.refresh_token)).rejects.toThrow('INVALID_GRANT');
  });

  it('授權後關閉 MCP，已發出的 access token 即時失效', async () => {
    const tokens = await exchange(await createAuthorizationCode(base));
    await likeNFTBookUserCollection.doc(WALLET_A).update({ isMcpEnabled: false });
    expect(await verifyAccessToken(tokens.access_token)).toBeNull();
  });

  it('撤銷未知的 token 不丟錯，也不影響授權', async () => {
    const tokens = await exchange(await createAuthorizationCode(base));
    const [grantId] = tokens.access_token.split('.');
    for (const t of ['', 'abc', `${grantId}.garbage`, `${crypto.randomUUID()}.garbage`]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(revokeToken(t)).resolves.toBeUndefined();
    }
    expect(await verifyAccessToken(tokens.access_token)).not.toBeNull();
  });

  it('refresh token 過期的授權不再列出', async () => {
    vi.useFakeTimers();
    await exchange(await createAuthorizationCode(base));
    vi.advanceTimersByTime(90 * 24 * 60 * 60 * 1000 + 1);
    expect(await listGrants(WALLET_A)).toEqual([]);
  });

  it('寫入 lastUsedAt 失敗不影響驗證', async () => {
    const tokens = await exchange(await createAuthorizationCode(base));
    const [grantId] = tokens.access_token.split('.');
    const ref = oauthGrantCollection.doc(grantId);
    const update = vi.fn().mockRejectedValue(new Error('UNAVAILABLE'));
    const spy = vi.spyOn(oauthGrantCollection, 'doc').mockReturnValueOnce({ ...ref, update } as any);
    expect(await verifyAccessToken(tokens.access_token)).toMatchObject({ wallet: WALLET_A });
    expect(update).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('再次撤銷不覆寫原有的 revokedAt', async () => {
    vi.useFakeTimers();
    const code = await createAuthorizationCode(base);
    const tokens = await exchange(code);
    const [grantId] = tokens.access_token.split('.');
    const revokedAt = async () => (await oauthGrantCollection.doc(grantId).get()).data()?.revokedAt;
    await revokeGrant(WALLET_A, grantId);
    const first = await revokedAt();
    vi.advanceTimersByTime(1000);
    await revokeGrant(WALLET_A, grantId);
    await expect(exchange(code)).rejects.toThrow('INVALID_GRANT');
    expect(await revokedAt()).toBe(first);
  });

  it('access token 3600 秒後失效', async () => {
    vi.useFakeTimers();
    const tokens = await exchange(await createAuthorizationCode(base));
    vi.advanceTimersByTime(3_601_000);
    expect(await verifyAccessToken(tokens.access_token)).toBeNull();
  });

  it('撤銷後 access token 即時失效，且只有擁有者可以撤銷', async () => {
    const tokens = await exchange(await createAuthorizationCode(base));
    const [grant] = await listGrants(WALLET_A);
    await expect(revokeGrant(WALLET_B, grant.id)).rejects.toThrow('GRANT_NOT_FOUND');
    await revokeGrant(WALLET_A, grant.id);
    expect(await verifyAccessToken(tokens.access_token)).toBeNull();
    expect(await listGrants(WALLET_A)).toEqual([]);
  });

  it('格式不對或不存在的 token 回 null，不丟錯', async () => {
    for (const t of ['', 'abc', 'nope.nope', 'a.b.c']) {
      // eslint-disable-next-line no-await-in-loop
      expect(await verifyAccessToken(t)).toBeNull();
    }
  });

  it('發給其他 resource 的 token 回 null', async () => {
    const resource = 'https://other.example/mcp';
    const code = await createAuthorizationCode({ ...base, resource });
    const tokens = await exchange(code, { resource });
    expect(await verifyAccessToken(tokens.access_token)).toBeNull();
  });
});
