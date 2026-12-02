import {
  describe, it, expect, vi, beforeEach,
} from 'vitest';
import { checksumAddress } from 'viem';
import axiosist from './axiosist';
import mockEVMAddress from './address';
import { jwtSign } from './jwt';
import { userCollection } from '../../src/util/firebase';

const { mockAccountsCreate } = vi.hoisted(() => ({
  mockAccountsCreate: vi.fn(),
}));

vi.mock('../../src/util/stripe', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/stripe')>()),
  getStripeClient: () => ({
    accounts: { create: mockAccountsCreate },
    accountLinks: { create: async () => ({ url: 'https://connect.stripe.com/setup/test' }) },
  }),
}));

const PATH = '/api/likernft/book/user/connect/new';

const seedUser = (likerId: string, wallet: string, displayName: string) => userCollection
  .doc(likerId)
  .set({
    evmWallet: checksumAddress(wallet as `0x${string}`),
    email: `${likerId}@likecoin.store`,
    displayName,
  } as any);

const post = (wallet: string) => axiosist.post(PATH, {}, {
  headers: {
    Authorization: `Bearer ${jwtSign({ wallet, permissions: ['write:nftbook'] })}`,
  },
});

describe('POST /likernft/book/user/connect/new', () => {
  beforeEach(() => {
    mockAccountsCreate.mockReset();
    mockAccountsCreate.mockResolvedValue({ id: 'acct_test' });
  });

  it('uses the display name as business name', async () => {
    const wallet = mockEVMAddress(0xc1);
    await seedUser('connectnamed', wallet, 'Rachel Lin');
    const res = await post(wallet);
    expect(res.status).toBe(200);
    const params = mockAccountsCreate.mock.calls[0][0];
    expect(params.business_profile.name).toBe('Rachel Lin');
    expect(params.business_profile.url).toContain('/store/@connectnamed');
  });

  it('falls back to @likerId when the display name is blank', async () => {
    const wallet = mockEVMAddress(0xc2);
    await seedUser('connectblank', wallet, '  ');
    const res = await post(wallet);
    expect(res.status).toBe(200);
    expect(mockAccountsCreate.mock.calls[0][0].business_profile.name).toBe('@connectblank');
  });

  it('sets 3OOK.COM as statement descriptor', async () => {
    const wallet = mockEVMAddress(0xc3);
    await seedUser('connectdescriptor', wallet, 'Publisher');
    const res = await post(wallet);
    expect(res.status).toBe(200);
    const params = mockAccountsCreate.mock.calls[0][0];
    expect(params.settings.payments.statement_descriptor).toBe('3OOK.COM');
  });
});
