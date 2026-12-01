import {
  beforeAll, describe, expect, it,
} from 'vitest';
import { checksumAddress } from 'viem';

import userRouter from '../../src/routes/slack/user';
import { likeNFTBookUserCollection, userCollection } from '../../src/util/firebase';
import { runSlackCommand } from '../stub/slack';

const BOOK_ONLY_WALLET = checksumAddress(`0x${'c5'.repeat(20)}`);
const UNKNOWN_EVM_WALLET = checksumAddress(`0x${'c6'.repeat(20)}`);

function runUserCommand(text: string) {
  return runSlackCommand(userRouter, { command: '/user', text });
}

beforeAll(async () => {
  await userCollection.doc('sugexisting').set({ displayName: 'sugexisting' });
});

describe('/user get', () => {
  it.each([
    ['handle', 'sugnobody'],
    ['email', 'sugnobody@example.com'],
    ['EVM wallet', UNKNOWN_EVM_WALLET],
    ['LIKE wallet', `like1${'z'.repeat(38)}`],
    ['cosmos wallet', `cosmos1${'z'.repeat(38)}`],
  ])('reports an unknown %s as not found', async (_label, query) => {
    const output = await runUserCommand(`get ${query}`);
    expect(output).toContain(`User not found: ${query}`);
    expect(output).not.toContain('User Info');
  });

  it('shows an existing user', async () => {
    const output = await runUserCommand('get sugexisting');
    expect(output).toContain('User Info');
    expect(output).toContain('sugexisting');
  });

  it('shows the book user of a wallet without a user', async () => {
    await likeNFTBookUserCollection.doc(BOOK_ONLY_WALLET).set({ isStripeConnectReady: true });
    const output = await runUserCommand(`get ${BOOK_ONLY_WALLET}`);
    expect(output).toContain('Book Press User Info');
  });
});
