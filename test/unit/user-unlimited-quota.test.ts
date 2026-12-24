import {
  beforeEach, describe, expect, it,
} from 'vitest';
import { checksumAddress } from 'viem';

import {
  parseUserUnlimitedToolsQuery,
  parseUserUnlimitedUploadQuery,
  setUserUnlimitedSponsoredUpload,
  setUserUnlimitedToolUsage,
} from '../../src/util/api/likernft/book/unlimitedQuota';
import { withReservedToolQuota } from '../../src/util/api/tools/quota';
import { clearHandleCache } from '../../src/util/api/users/handle';
import { getRemainingQuota } from '../../src/util/api/arweave/quota';
import {
  likeNFTBookUserCollection,
  likerIdHandleCollection,
  userCollection,
} from '../../src/util/firebase';

const EVM_WALLET = checksumAddress(`0x${'a7'.repeat(20)}`);
const LIKE_WALLET = `like1${'q'.repeat(38)}`;

const USERS: [string, Record<string, unknown>][] = [
  ['uuemail', { email: 'uuemail@example.com', evmWallet: EVM_WALLET }],
  ['uulike', { likeWallet: LIKE_WALLET }],
  ['uunowallet', {}],
  ['uudeleted', { evmWallet: `0x${'b8'.repeat(20)}`, isDeleted: true }],
];

async function getStored(wallet: string) {
  return (await likeNFTBookUserCollection.doc(wallet).get()).data();
}

beforeEach(async () => {
  clearHandleCache();
  await Promise.all(USERS.map(([id, data]) => (
    userCollection.doc(id).set({ displayName: id, ...data }))));
  await Promise.all(['uurenamed', 'uualias'].map((handle) => (
    likerIdHandleCollection.doc(handle).set({ userId: 'uuemail' } as any))));
  await likeNFTBookUserCollection.doc(EVM_WALLET).set({
    sponsoredUploadCount: 3,
  } as any);
});

describe('parseUserUnlimitedUploadQuery', () => {
  it('parses on and off, case-insensitively', () => {
    expect(parseUserUnlimitedUploadQuery(['alice', 'ON'], '/user'))
      .toEqual({ query: 'alice', isUnlimitedSponsoredUpload: true });
    expect(parseUserUnlimitedUploadQuery([EVM_WALLET, 'off'], '/user'))
      .toEqual({ query: EVM_WALLET, isUnlimitedSponsoredUpload: false });
  });

  it.each([
    ['no params', []],
    ['a missing toggle', ['alice']],
    ['an unknown toggle', ['alice', 'yes']],
    ['extra params', ['alice', 'on', '1']],
  ])('rejects %s', (_label, params) => {
    expect(() => parseUserUnlimitedUploadQuery(params, '/user')).toThrow();
  });
});

describe('setUserUnlimitedSponsoredUpload', () => {
  it.each([
    ['email', 'uuemail@example.com'],
    ['liker ID', 'uuemail'],
    ['EVM wallet', EVM_WALLET],
  ])('sets the flag on the wallet of a user found by %s', async (_label, query) => {
    const result = await setUserUnlimitedSponsoredUpload({
      query,
      isUnlimitedSponsoredUpload: true,
    });

    expect(result).toEqual({ user: 'uuemail', wallet: EVM_WALLET, isUnlimitedSponsoredUpload: true });
    expect(await getStored(EVM_WALLET)).toMatchObject({
      isUnlimitedSponsoredUpload: true,
      sponsoredUploadCount: 3,
    });
    expect(await getRemainingQuota(EVM_WALLET)).toEqual({ isUnlimited: true });
  });

  it.each([
    ['current handle', 'uurenamed'],
    ['current handle with an @ prefix and other casing', '@UURenamed'],
    ['previous handle', 'uualias'],
  ])('sets the flag on a renamed user found by %s', async (_label, query) => {
    const result = await setUserUnlimitedSponsoredUpload({
      query,
      isUnlimitedSponsoredUpload: true,
    });

    expect(result).toEqual({ user: 'uuemail', wallet: EVM_WALLET, isUnlimitedSponsoredUpload: true });
    expect(await getStored(EVM_WALLET)).toMatchObject({ isUnlimitedSponsoredUpload: true });
  });

  it('falls back to likeWallet and creates the book user doc', async () => {
    const result = await setUserUnlimitedSponsoredUpload({ query: 'uulike', isUnlimitedSponsoredUpload: true });

    expect(result).toEqual({ user: 'uulike', wallet: LIKE_WALLET, isUnlimitedSponsoredUpload: true });
    expect(await getStored(LIKE_WALLET)).toMatchObject({ isUnlimitedSponsoredUpload: true });
  });

  it('turns the flag off and restores the daily quota', async () => {
    await setUserUnlimitedSponsoredUpload({ query: 'uuemail', isUnlimitedSponsoredUpload: true });
    await setUserUnlimitedSponsoredUpload({ query: 'uuemail', isUnlimitedSponsoredUpload: false });

    expect(await getStored(EVM_WALLET)).toMatchObject({ isUnlimitedSponsoredUpload: false });
    expect(await getRemainingQuota(EVM_WALLET)).toMatchObject({ isUnlimited: false });
  });

  it.each([
    ['does not exist', 'nobody@example.com'],
    ['has an unknown handle', 'uunobody'],
    ['is deleted', 'uudeleted'],
  ])('rejects a user that %s', async (_label, query) => {
    await expect(setUserUnlimitedSponsoredUpload({ query, isUnlimitedSponsoredUpload: true }))
      .rejects.toThrow('User not found');
  });

  it('rejects a user without a wallet', async () => {
    await expect(setUserUnlimitedSponsoredUpload({ query: 'uunowallet', isUnlimitedSponsoredUpload: true }))
      .rejects.toThrow('has no wallet');
  });
});

describe('parseUserUnlimitedToolsQuery', () => {
  it('parses on and off, case-insensitively', () => {
    expect(parseUserUnlimitedToolsQuery(['alice', 'On'], '/user'))
      .toEqual({ query: 'alice', isUnlimitedToolUsage: true });
    expect(parseUserUnlimitedToolsQuery([EVM_WALLET, 'OFF'], '/user'))
      .toEqual({ query: EVM_WALLET, isUnlimitedToolUsage: false });
  });

  it('names the tools subcommand in the usage error', () => {
    expect(() => parseUserUnlimitedToolsQuery(['alice'], '/user'))
      .toThrow('Usage: /user unlimited-tools ');
  });
});

describe('setUserUnlimitedToolUsage', () => {
  const overLimit = () => withReservedToolQuota(EVM_WALLET, 'docxParagraphs', 30001, async () => 'ok');

  it('sets the flag without touching the upload exemption, and lifts the daily tool limit', async () => {
    await expect(overLimit()).rejects.toThrow('DAILY_QUOTA_EXCEEDED');

    const result = await setUserUnlimitedToolUsage({ query: 'uuemail', isUnlimitedToolUsage: true });

    expect(result).toEqual({ user: 'uuemail', wallet: EVM_WALLET, isUnlimitedToolUsage: true });
    const stored = await getStored(EVM_WALLET);
    expect(stored).toMatchObject({ isUnlimitedToolUsage: true, sponsoredUploadCount: 3 });
    expect(stored).not.toHaveProperty('isUnlimitedSponsoredUpload');
    await expect(overLimit()).resolves.toBe('ok');
  });

  it('turns the flag off and restores the daily tool limit', async () => {
    await setUserUnlimitedToolUsage({ query: 'uuemail', isUnlimitedToolUsage: true });
    await setUserUnlimitedToolUsage({ query: 'uuemail', isUnlimitedToolUsage: false });

    expect(await getStored(EVM_WALLET)).toMatchObject({ isUnlimitedToolUsage: false });
    await expect(overLimit()).rejects.toThrow('DAILY_QUOTA_EXCEEDED');
  });

  it('rejects a user that does not exist', async () => {
    await expect(setUserUnlimitedToolUsage({ query: 'nobody@example.com', isUnlimitedToolUsage: true }))
      .rejects.toThrow('User not found');
  });

  it('sets the flag on an EVM wallet without a Liker account, in checksum form', async () => {
    const wallet = checksumAddress(`0x${'c9'.repeat(20)}`);
    const result = await setUserUnlimitedToolUsage({
      query: wallet.toLowerCase(),
      isUnlimitedToolUsage: true,
    });

    expect(result).toEqual({ user: null, wallet, isUnlimitedToolUsage: true });
    expect(await getStored(wallet)).toMatchObject({ isUnlimitedToolUsage: true });
  });

  it('names the account that owns an EVM wallet query', async () => {
    const result = await setUserUnlimitedToolUsage({
      query: EVM_WALLET.toLowerCase(),
      isUnlimitedToolUsage: true,
    });

    expect(result).toEqual({ user: 'uuemail', wallet: EVM_WALLET, isUnlimitedToolUsage: true });
  });

  it.each([
    ['a Like wallet query', LIKE_WALLET],
    ['a user with only a Like wallet', 'uulike'],
  ])('rejects %s without writing', async (_label, query) => {
    await expect(setUserUnlimitedToolUsage({ query, isUnlimitedToolUsage: true }))
      .rejects.toThrow('Like wallet is not supported');
    expect(await getStored(LIKE_WALLET)).toBeUndefined();
  });
});
