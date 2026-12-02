import {
  describe, it, expect, vi,
} from 'vitest';
import mockEVMAddress from './address';
import { jwtSign } from './jwt';
import { likeNFTBookCollection } from '../../src/util/firebase';

vi.mock('../../src/util/airtable', async (importOriginal) => ({
  ...(await importOriginal() as object),
  updateAirtablePublicationRecord: vi.fn(),
}));

vi.mock('../../config/config', async (importOriginal) => ({
  ...(await importOriginal() as object),
  SLACK_COMMAND_TOKEN: 'slack-token',
  BOOK_ADMIN_ALLOWED_CHANNEL_IDS: ['C_ADMIN'],
  BOOK_ADMIN_ALLOWED_USER_IDS: ['U_ADMIN'],
}));

// eslint-disable-next-line import/first
import axiosist from './axiosist';

const BASE_URL = '/api/likernft/book/store';
const OWNER = mockEVMAddress(0xd1);
const MODERATOR = mockEVMAddress(0xd2);
const STRANGER = mockEVMAddress(0xd3);

const seedListing = (classId: string) => likeNFTBookCollection
  .doc(classId)
  .set({
    classId,
    ownerWallet: OWNER,
    moderatorWallets: [MODERATOR],
    prices: [{
      index: 0, order: 0, name: { en: 'Edition', zh: '版本' }, priceInDecimal: 1000, stock: 10, sold: 0,
    }],
  } as any);

const runApprove = (classId: string, action: string) => axiosist.post(
  '/api/slack/book',
  new URLSearchParams({
    token: 'slack-token',
    channel_id: 'C_ADMIN',
    user_id: 'U_ADMIN',
    text: `approve ${classId} ${action}`,
  }).toString(),
  { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
);

const get = (path: string, wallet?: string) => axiosist
  .get(`${BASE_URL}/${path}`, {
    headers: wallet
      ? { Authorization: `Bearer ${jwtSign({ wallet, permissions: ['read:nftbook'] })}` }
      : {},
  })
  .catch((err) => (err as any).response);

describe.each([
  ['class endpoint', mockEVMAddress(0xe1), ''],
  ['price endpoint', mockEVMAddress(0xe2), '/price/0'],
])('Slack /book approve reject on the %s', (_label, classId, suffix) => {
  it.each([
    ['anonymous readers', undefined],
    ['other users', STRANGER],
  ])('answers 404 to %s', async (_viewer, wallet) => {
    await seedListing(classId);
    expect((await get(`${classId}${suffix}`, wallet)).status).toBe(200);

    await runApprove(classId, 'reject');

    const res = await get(`${classId}${suffix}`, wallet);
    expect(res.status).toBe(404);
    expect(res.data).toBe('BOOK_PENDING_REVIEW');
  });

  it.each([
    ['owner', OWNER],
    ['moderator', MODERATOR],
  ])('stays open to its %s', async (_viewer, wallet) => {
    await seedListing(classId);
    await runApprove(classId, 'reject');
    expect((await get(`${classId}${suffix}`, wallet)).status).toBe(200);
  });

  it.each(['approve_with_ads', 'approve_no_ads', 'approve_hidden'])('reopens on %s', async (action) => {
    await seedListing(classId);
    await runApprove(classId, 'reject');
    await runApprove(classId, action);
    expect((await get(`${classId}${suffix}`)).status).toBe(200);
  });
});
