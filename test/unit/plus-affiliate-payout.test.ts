import {
  describe, it, expect, vi, beforeEach,
} from 'vitest';

const {
  mockTransferCreate, mockAccountRetrieve, mockUpdateTx, mockSlackReport, airtable,
} = vi.hoisted(() => ({
  mockTransferCreate: vi.fn(),
  mockAccountRetrieve: vi.fn(),
  mockUpdateTx: vi.fn(),
  mockSlackReport: vi.fn(),
  airtable: { subscriptions: [] as any[], payments: new Map<string, any>() },
}));

vi.mock('../../src/util/stripe', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  getStripeClient: () => ({
    transfers: { create: mockTransferCreate },
    accounts: { retrieve: mockAccountRetrieve },
  }),
}));

vi.mock('../../src/util/airtable', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  fetchAirtableAffiliateSubscriptions: async () => airtable.subscriptions.map((s) => ({ ...s })),
  fetchAirtableSubscriptionPayments: async (ids: string[]) => new Map(
    ids.filter((id) => airtable.payments.has(id)).map((id) => [id, airtable.payments.get(id)]),
  ),
  updateAirtableAffiliatePayoutTx: mockUpdateTx,
}));

vi.mock('../../src/util/slack', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  sendPlusAffiliatePayoutSlackReport: mockSlackReport,
}));

/* eslint-disable import/first */
import { settlePlusAffiliatePayouts } from '../../src/util/api/plus/affiliatePayoutJob';
import {
  formatAffiliatePayoutCSV,
  getPreviousMonthPeriodId,
  pickPayableInvoice,
  priceInvoice,
} from '../../src/util/api/plus/affiliatePayout';
import { PlusAffiliateSettleResponseSchema } from '../../src/util/api/plus/schemas';
import {
  configCollection, db, likeNFTBookUserCollection, userCollection,
} from '../../src/util/firebase';
import mockEVMAddress from '../api/address';
/* eslint-enable import/first */

const PERIOD = '2026-11';
const ACTIVE = { capabilities: { transfers: 'active' }, business_profile: { name: 'Shop' } };

const WALLET_A = mockEVMAddress(0xa1);
const WALLET_B = mockEVMAddress(0xb2);

function monthly(net: number, overrides: Record<string, unknown> = {}) {
  return {
    'Invoice ID': 'in_month',
    Date: '2026-10-08T00:00:00.000Z',
    'Period Interval': 'month',
    'Period Start Date': '2026-10-08T00:00:00.000Z',
    'Period End Date': '2026-11-08T00:00:00.000Z',
    'Balance Tx Amount': net + 1,
    'Stripe Fee': 1,
    'Net Profit': net,
    ...overrides,
  };
}

const yearly = (net: number, overrides: Record<string, unknown> = {}) => monthly(net, {
  'Invoice ID': 'in_year',
  'Period Interval': 'year',
  'Period End Date': '2027-10-08T00:00:00.000Z',
  ...overrides,
});

const trial = () => monthly(1, {
  'Invoice ID': 'in_trial',
  Date: '2026-10-01T00:00:00.000Z',
  'Is Trial': true,
  'Period Start Date': '2026-10-01T00:00:00.000Z',
  'Period End Date': '2026-10-08T00:00:00.000Z',
});

function addSubscription(subscriptionId: string, channel: string, payments: any[]) {
  const paymentRecordIds = payments.map((_, i) => `rec_${subscriptionId}_${i}`);
  payments.forEach((p, i) => airtable.payments.set(paymentRecordIds[i], p));
  airtable.subscriptions.push({
    recordId: `rec_${subscriptionId}`,
    subscriptionId,
    subscribedAt: '2026-10-01T00:00:00.000Z',
    channel,
    status: 'active',
    paymentRecordIds,
    payoutTx: '',
  });
}

const seedUser = (id: string, data: Record<string, unknown>) => userCollection.doc(id)
  .set(data as any, { merge: true });
const seedBookUser = (wallet: string, data: Record<string, unknown>) => likeNFTBookUserCollection
  .doc(wallet).set(data as any, { merge: true });

const payoutDoc = async (wallet: string, id: string) => (await likeNFTBookUserCollection
  .doc(wallet).collection('subscriptionAffiliatePayouts').doc(id).get()).data();
const claimsRef = () => configCollection.doc('plusAffiliatePayout').collection('claims');
const claimDoc = async (id: string) => (await claimsRef().doc(id).get()).data();

const run = (dryRun = false) => settlePlusAffiliatePayouts({ periodId: PERIOD, dryRun });
const outcomes = (result: { rows: any[] }) => Object.fromEntries(
  result.rows.map((row) => [row.subscriptionId, row.outcome]),
);

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  airtable.subscriptions = [];
  airtable.payments = new Map();
  let transferCount = 0;
  mockTransferCreate.mockReset().mockImplementation(async () => {
    transferCount += 1;
    return { id: `tr_${transferCount}` };
  });
  mockAccountRetrieve.mockReset().mockResolvedValue(ACTIVE);
  // Behaves like the real base: a written tx is seen by the next read.
  mockUpdateTx.mockReset().mockImplementation(async (recordId: string, transferId: string) => {
    airtable.subscriptions.find((s) => s.recordId === recordId).payoutTx = transferId;
  });
  mockSlackReport.mockReset().mockResolvedValue(true);
  // Parent docs must exist before their subcollections persist in the firebase stub.
  await configCollection.doc('plusAffiliatePayout').set({} as any);
  await seedUser('payouta', { evmWallet: WALLET_A });
  await seedUser('payoutb', { evmWallet: WALLET_B });
  await seedBookUser(WALLET_A, { stripeConnectAccountId: 'acct_a', isStripeConnectReady: true });
  await seedBookUser(WALLET_B, { stripeConnectAccountId: 'acct_b', isStripeConnectReady: true });
});

describe('invoice rules', () => {
  const amountOf = (payment: any) => (priceInvoice(payment) as any).amountCents;

  it('pays the whole first month and 30% of the first year', () => {
    expect(amountOf(monthly(7.5))).toBe(750);
    expect(amountOf(yearly(80.2, { 'Balance Tx Amount': 85.3, 'Stripe Fee': 5.1 }))).toBe(2406);
  });

  it('rounds like the manual payout script, from dollars in one step', () => {
    // Rounding from whole cents (115 * 0.3 = 34.5) would give 35.
    expect(amountOf(yearly(1.15))).toBe(34);
  });

  const startingAt = (id: string, start: string, overrides = {}) => monthly(6.2, {
    'Invoice ID': id, 'Period Start Date': start, Date: start, ...overrides,
  });
  // The shape the webhook writes for a period nobody was charged for.
  const uncharged = {
    Price: 0, 'Balance Tx Amount': undefined, 'Stripe Fee': undefined, 'Net Profit': 0,
  };
  const NOV = '2026-11-08T00:00:00.000Z';
  const DEC = '2026-12-08T00:00:00.000Z';

  it('skips the trial and a fully discounted period, then takes the earliest paid invoice', () => {
    const free = startingAt('in_free', '2026-10-08T00:00:00.000Z', uncharged);
    const first = startingAt('in_first', NOV);
    const renewal = startingAt('in_renewal', DEC);
    expect(pickPayableInvoice([renewal, trial(), free, first])).toEqual({ payment: first });
    expect(pickPayableInvoice([trial(), free])).toEqual({
      note: 'no paid invoice yet (2 invoice(s): 1 trial, 1 zero-value)',
    });
  });

  it('orders by period start, not by when the row reached Airtable', () => {
    const lateFirst = startingAt('in_first', NOV, { Date: '2026-12-20T00:00:00.000Z' });
    expect(pickPayableInvoice([startingAt('in_renewal', DEC), lateFirst]))
      .toEqual({ payment: lateFirst });
  });

  it('falls back to Date for invoices of the same period', () => {
    const first = startingAt('in_first', NOV);
    const second = startingAt('in_second', NOV, { Date: '2026-11-20T00:00:00.000Z' });
    expect(pickPayableInvoice([second, first])).toEqual({ payment: first });
  });

  it.each([
    ['an invoice has no Period Start Date', [
      startingAt('in_first', NOV), startingAt('in_undated', DEC, { 'Period Start Date': undefined }),
    ], /in_undated has no Period Start Date/],
    ['invoices of the same period share a Date', [
      startingAt('in_a', NOV), startingAt('in_b', NOV),
    ], /cannot tell which is first/],
    ['an invoice of the same period has no Date', [
      startingAt('in_a', NOV),
      startingAt('in_b', NOV, { Date: DEC }),
      startingAt('in_c', NOV, { Date: undefined }),
    ], /cannot tell which is first/],
    ['the first paid invoice has no Balance Tx Amount', [
      startingAt('in_first', NOV, { ...uncharged, Price: 8, 'Stripe Fee': 1 }), startingAt('in_renewal', DEC),
    ], /in_first has a missing or inconsistent/],
    ['the first paid invoice has no Stripe Fee', [
      startingAt('in_first', NOV, { 'Stripe Fee': undefined }), startingAt('in_renewal', DEC),
    ], /in_first has a missing or inconsistent/],
    ['Net Profit is an error', [
      startingAt('in_first', NOV, { 'Net Profit': { error: '#ERROR!' } }), startingAt('in_renewal', DEC),
    ], /in_first has a missing or inconsistent/],
    ['Net Profit does not add up', [
      startingAt('in_first', NOV, { 'Net Profit': 0 }), startingAt('in_renewal', DEC),
    ], /in_first has a missing or inconsistent/],
  ])('leaves it to a person when %s', (_, payments, note) => {
    expect(pickPayableInvoice(payments as any)).toEqual({
      note: expect.stringMatching(note), needsFix: true,
    });
  });

  it('ignores incomplete data on a later invoice', () => {
    const first = startingAt('in_first', NOV);
    const renewal = startingAt('in_renewal', DEC, { 'Balance Tx Amount': undefined });
    expect(pickPayableInvoice([renewal, first])).toEqual({ payment: first });
  });

  it.each([
    ['a prorated period', monthly(5, { 'Period End Date': '2026-10-20T00:00:00.000Z' }), /not a full month/],
    ['an unknown interval', monthly(5, { 'Period Interval': 'week' }), /unsupported Period Interval/],
  ])('refuses %s', (_, payment, note) => {
    expect((priceInvoice(payment) as any).note).toMatch(note);
  });

  it('defaults the batch to the previous UTC month', () => {
    expect(getPreviousMonthPeriodId(new Date('2027-01-05T00:00:00Z'))).toBe('2026-12');
  });
});

describe('settlePlusAffiliatePayouts', () => {
  it('writes, transfers and posts nothing on a dry run', async () => {
    addSubscription('sub_1', '@payouta', [trial(), monthly(7.5)]);
    await seedBookUser(WALLET_B, { stripeConnectAccountId: '' });
    addSubscription('sub_2', '@payoutb', [monthly(5)]);
    const batchSpy = vi.spyOn(db, 'batch');
    const transactionSpy = vi.spyOn(db, 'runTransaction');

    const result = await run(true);

    expect(result).toMatchObject({
      dryRun: true, paidCents: 750, pendingCents: 500, isReported: false,
    });
    expect(result.transfers).toEqual([{
      stripeConnectAccountId: 'acct_a',
      channel: '@payouta',
      accountName: 'Shop',
      amountCents: 750,
      subscriptionIds: ['sub_1'],
    }]);
    expect(mockTransferCreate).not.toHaveBeenCalled();
    expect(mockUpdateTx).not.toHaveBeenCalled();
    expect(mockSlackReport).not.toHaveBeenCalled();
    expect(batchSpy).not.toHaveBeenCalled();
    expect(transactionSpy).not.toHaveBeenCalled();
    expect(await payoutDoc(WALLET_A, 'sub_1')).toBeUndefined();
    expect(await claimDoc('sub_2')).toBeUndefined();
    expect(PlusAffiliateSettleResponseSchema.safeParse({ success: true, ...result }).error)
      .toBeUndefined();
  });

  it('pays the same plan the dry run showed', async () => {
    addSubscription('sub_1', '@payouta', [monthly(7.5)]);
    addSubscription('sub_2', '@payoutb', [yearly(80.2)]);
    const plan = await run(true);
    const result = await run();
    expect(result.transfers).toEqual(plan.transfers.map((transfer, i) => ({ ...transfer, transferId: `tr_${i + 1}` })));
    expect(result.paidCents).toBe(plan.paidCents);
  });

  it('merges an account into one transfer and records each subscription', async () => {
    addSubscription('sub_1', '@payouta', [monthly(7.5)]);
    addSubscription('sub_2', '@payouta', [yearly(80.2, { 'Balance Tx Amount': 85.3, 'Stripe Fee': 5.1 })]);

    const result = await run();

    expect(mockTransferCreate).toHaveBeenCalledTimes(1);
    const [params, options] = mockTransferCreate.mock.calls[0];
    expect(params).toMatchObject({
      amount: 750 + 2406,
      currency: 'usd',
      destination: 'acct_a',
      description: 'Subscription affiliate commission (2026-11)',
      metadata: { subscriptionIds: 'sub_1,sub_2', subscriptionCount: '2' },
    });
    expect(params.transfer_group).toBe(options.idempotencyKey);
    expect(await payoutDoc(WALLET_A, 'sub_2')).toMatchObject({
      wallet: WALLET_A,
      transferId: 'tr_1',
      subscriptionId: 'sub_2',
      invoiceId: 'in_year',
      interval: 'year',
      commissionRate: 0.3,
      balanceTxCents: 8530,
      feeCents: 510,
      payoutCents: 2406,
      currency: 'usd',
    });
    expect(await claimDoc('sub_2')).toMatchObject({ status: 'paid', transferId: 'tr_1' });
    expect(mockUpdateTx.mock.calls).toEqual([['rec_sub_1', 'tr_1'], ['rec_sub_2', 'tr_1']]);
    expect(result.needsFix).toEqual([]);
    const [, csv] = mockSlackReport.mock.calls[0];
    expect(csv.split('\n')).toHaveLength(3);
  });

  it('reports an incomplete first invoice instead of paying the renewal', async () => {
    addSubscription('sub_1', '@payouta', [
      monthly(7.5, { 'Invoice ID': 'in_first', Price: 8, 'Balance Tx Amount': undefined }),
      monthly(5, { 'Period Start Date': '2026-11-08T00:00:00.000Z', 'Period End Date': '2026-12-08T00:00:00.000Z' }),
    ]);

    const result = await run();

    expect(outcomes(result)).toEqual({ sub_1: 'blocked' });
    expect(result.needsFix).toEqual([{ subscriptionId: 'sub_1', reason: expect.stringContaining('in_first') }]);
    expect(mockSlackReport.mock.calls[0][0].needsFix).toEqual(result.needsFix);
    expect(mockTransferCreate).not.toHaveBeenCalled();
  });

  it('holds a subscription whose linked payment cannot be read', async () => {
    addSubscription('sub_1', '@payouta', [monthly(7.5), monthly(5)]);
    airtable.payments.delete('rec_sub_1_0');

    const result = await run();

    expect(outcomes(result)).toEqual({ sub_1: 'blocked' });
    expect(result.needsFix).toHaveLength(1);
    expect(mockTransferCreate).not.toHaveBeenCalled();
  });

  it('does not pay again on a re-run', async () => {
    addSubscription('sub_1', '@payouta', [monthly(7.5)]);
    await run();
    const second = await run();
    expect(second).toMatchObject({ paidCents: 0, rows: [] });
    expect(mockTransferCreate).toHaveBeenCalledTimes(1);
  });

  it('skips a subscription with a payout record even under another wallet', async () => {
    addSubscription('sub_1', '@payouta', [monthly(7.5)]);
    await likeNFTBookUserCollection.doc(WALLET_B).collection('subscriptionAffiliatePayouts')
      .doc('sub_1').set({ transferId: 'tr_old' } as any);

    const result = await run();

    expect(outcomes(result)).toEqual({ sub_1: 'settled' });
    expect(result.needsFix).toEqual([expect.objectContaining({ subscriptionId: 'sub_1', transferId: 'tr_old' })]);
    expect(mockTransferCreate).not.toHaveBeenCalled();
  });

  it('never repeats a transfer whose records failed to write', async () => {
    addSubscription('sub_1', '@payouta', [monthly(7.5)]);
    mockUpdateTx.mockRejectedValue(new Error('airtable down'));
    const batchSpy = vi.spyOn(db, 'batch').mockImplementation(() => {
      throw new Error('firestore down');
    });

    const result = await run();
    expect(outcomes(result)).toEqual({ sub_1: 'paid' });
    expect(result.needsFix).toEqual([
      { subscriptionId: 'sub_1', transferId: 'tr_1', reason: expect.stringContaining('Firestore') },
      { subscriptionId: 'sub_1', transferId: 'tr_1', reason: expect.stringContaining('Airtable') },
    ]);

    // Next month the batch differs, so Stripe's idempotency key no longer protects sub_1.
    batchSpy.mockRestore();
    addSubscription('sub_2', '@payouta', [monthly(5)]);
    const second = await run();
    expect(outcomes(second)).toEqual({ sub_1: 'unresolved', sub_2: 'paid' });
    expect(mockTransferCreate).toHaveBeenCalledTimes(2);
    expect(mockTransferCreate.mock.calls[1][0].amount).toBe(500);
    expect(second.needsFix).toEqual(expect.arrayContaining([expect.objectContaining({ subscriptionId: 'sub_1' })]));
  });

  it('keeps an ambiguous transfer failure for a person instead of retrying', async () => {
    addSubscription('sub_1', '@payouta', [monthly(7.5)]);
    mockTransferCreate.mockRejectedValueOnce(Object.assign(new Error('timeout'), { type: 'StripeConnectionError' }));

    expect(outcomes(await run())).toEqual({ sub_1: 'unresolved' });
    expect(outcomes(await run())).toEqual({ sub_1: 'unresolved' });
    expect(mockTransferCreate).toHaveBeenCalledTimes(1);
  });

  it('retries a transfer Stripe rejected and still pays the other accounts', async () => {
    addSubscription('sub_1', '@payouta', [monthly(7.5)]);
    addSubscription('sub_2', '@payoutb', [monthly(5)]);
    mockTransferCreate.mockRejectedValueOnce(Object.assign(new Error('insufficient funds'), { type: 'StripeInvalidRequestError' }));

    const first = await run();
    expect(outcomes(first)).toEqual({ sub_1: 'pending', sub_2: 'paid' });
    expect(first).toMatchObject({ paidCents: 500, pendingCents: 750 });
    expect(await claimDoc('sub_1')).toMatchObject({ status: 'pending' });

    expect(outcomes(await run())).toEqual({ sub_1: 'paid' });
    // Stripe would replay the stored refusal under the first key.
    const keys = mockTransferCreate.mock.calls.map(([, options]) => options.idempotencyKey);
    expect(keys[2]).toBe(`${keys[0]}-retry1`);
  });

  it('counts a refusal on top of those an overlapping run recorded', async () => {
    addSubscription('sub_1', '@payouta', [monthly(7.5)]);
    mockTransferCreate.mockImplementationOnce(async () => {
      // Refusals recorded after this run took its snapshot.
      await claimsRef().doc('sub_1').set({ rejectedAttempts: 3 }, { merge: true });
      throw Object.assign(new Error('insufficient funds'), { type: 'StripeInvalidRequestError' });
    });

    await run();
    expect(await claimDoc('sub_1')).toMatchObject({ status: 'pending', rejectedAttempts: 4 });

    await run();
    expect(mockTransferCreate.mock.calls[1][1].idempotencyKey).toMatch(/-retry4$/);
  });

  it.each([
    ['no Connect account', { stripeConnectAccountId: '' }, ACTIVE],
    ['an inactive capability', { stripeConnectAccountId: 'acct_a' }, { capabilities: { transfers: 'pending' } }],
  ])('holds commission for %s, then pays it exactly once', async (_, bookUser, account) => {
    await seedBookUser(WALLET_A, bookUser);
    mockAccountRetrieve.mockResolvedValue(account);
    addSubscription('sub_1', '@payouta', [monthly(7.5)]);

    const first = await run();
    expect(first).toMatchObject({ pendingCount: 1, pendingCents: 750, paidCents: 0 });
    expect(await claimDoc('sub_1')).toMatchObject({ status: 'pending', payoutCents: 750 });
    // The payouts ledger holds only paid commission.
    expect(await payoutDoc(WALLET_A, 'sub_1')).toBeUndefined();

    await seedBookUser(WALLET_A, { stripeConnectAccountId: 'acct_a' });
    mockAccountRetrieve.mockResolvedValue(ACTIVE);
    expect(outcomes(await run())).toEqual({ sub_1: 'paid' });
    await run();
    expect(mockTransferCreate).toHaveBeenCalledTimes(1);
    expect(await claimDoc('sub_1')).toMatchObject({ status: 'paid' });
  });

  it('reports a pending payout that left the view', async () => {
    await seedBookUser(WALLET_A, { stripeConnectAccountId: '' });
    addSubscription('sub_1', '@payouta', [monthly(7.5)]);
    await run();
    airtable.subscriptions = [];
    const result = await run();
    expect(result.needsFix).toEqual([{
      subscriptionId: 'sub_1', reason: 'pending payout is no longer payable from the Affiliate view',
    }]);
  });

  it('pays once when two runs overlap', async () => {
    addSubscription('sub_1', '@payouta', [monthly(7.5)]);
    addSubscription('sub_2', '@payouta', [monthly(5)]);

    const results = await Promise.all([run(), run()]);

    expect(mockTransferCreate).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.paidCents).sort((a, b) => a - b)).toEqual([0, 1250]);
  });

  it('pays once when overlapping runs resolve different accounts', async () => {
    addSubscription('sub_1', '@payouta', [monthly(7.5)]);
    let releaseFirstRun = () => {};
    mockAccountRetrieve.mockImplementationOnce(() => new Promise((resolve) => {
      releaseFirstRun = () => resolve(ACTIVE);
    }));
    const firstRun = run();
    await vi.waitFor(() => expect(mockAccountRetrieve).toHaveBeenCalledTimes(1));

    // The channel is corrected and a second run finishes before the first one transfers.
    airtable.subscriptions[0].channel = '@payoutb';
    expect(outcomes(await run())).toEqual({ sub_1: 'paid' });
    releaseFirstRun();

    expect(outcomes(await firstRun)).toEqual({ sub_1: 'blocked' });
    expect(mockTransferCreate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['payable', {}],
    ['already paid', { payoutTx: 'tr_old' }],
    ['blocked', { paymentRecordIds: [] }],
  ])('refuses the whole batch when a subscription also has a row that is %s', async (_, other) => {
    addSubscription('sub_1', '@payouta', [monthly(7.5)]);
    addSubscription('sub_1', '@payoutb', [monthly(7.5)]);
    Object.assign(airtable.subscriptions[1], other);
    await expect(run()).rejects.toMatchObject({ message: 'AFFILIATE_PAYOUT_DUPLICATE_SUBSCRIPTION' });
    expect(mockTransferCreate).not.toHaveBeenCalled();
  });

  it('ignores the first-party channel, empty channels and already paid rows', async () => {
    addSubscription('sub_1', 'liker_land', [monthly(7.5)]);
    addSubscription('sub_2', '', [monthly(7.5)]);
    addSubscription('sub_3', '@payouta', [monthly(7.5)]);
    airtable.subscriptions[2].payoutTx = 'tr_old';
    expect((await run()).rows).toEqual([]);
  });
});

describe('channel resolution', () => {
  const resolve = async (channel: string) => {
    addSubscription('sub_1', channel, [monthly(7.5)]);
    return (await run(true)).rows[0];
  };

  it('resolves a handle by user id, lowercasing it when needed', async () => {
    expect(await resolve('@PayoutA')).toMatchObject({
      outcome: 'paid', resolvedBy: 'likerId', likerId: 'payouta', wallet: WALLET_A,
    });
  });

  it('resolves a renamed handle to its account', async () => {
    await seedUser('payoutold', { evmWallet: WALLET_B, handle: 'payoutnew' });
    expect(await resolve('@payoutnew')).toMatchObject({
      outcome: 'paid', resolvedBy: 'handle', likerId: 'payoutold', wallet: WALLET_B,
    });
  });

  it('blocks a handle shared by two users', async () => {
    await seedUser('payoutdup1', { evmWallet: WALLET_A, handle: 'payoutdup' });
    await seedUser('payoutdup2', { evmWallet: WALLET_B, handle: 'payoutdup' });
    expect(await resolve('@payoutdup')).toMatchObject({ outcome: 'blocked', note: expect.stringContaining('ambiguous') });
  });

  it('blocks a user without an EVM wallet and an unknown handle', async () => {
    await seedUser('payoutnowallet', {});
    expect(await resolve('@payoutnowallet')).toMatchObject({ outcome: 'blocked' });
    airtable.subscriptions = [];
    expect(await resolve('@payoutmissing')).toMatchObject({ outcome: 'blocked' });
  });

  it('prefers the EVM-keyed doc when a bare channel collides', async () => {
    await seedBookUser('like1legacy', { fromString: 'barechannel', stripeConnectAccountId: 'acct_old' });
    await seedBookUser(WALLET_A, { fromString: 'barechannel' });
    expect(await resolve('barechannel')).toMatchObject({
      outcome: 'paid', resolvedBy: 'fromString+evm', stripeConnectAccountId: 'acct_a',
    });
  });

  it('blocks a bare channel matching several EVM-keyed docs', async () => {
    await seedBookUser(WALLET_A, { fromString: 'barechannel' });
    await seedBookUser(WALLET_B, { fromString: 'barechannel' });
    expect(await resolve('barechannel')).toMatchObject({ outcome: 'blocked', note: expect.stringContaining('ambiguous') });
  });
});

describe('formatAffiliatePayoutCSV', () => {
  it('keeps owed commission out of the payable column', async () => {
    addSubscription('sub_1', '@payouta', [monthly(7.5)]);
    await seedBookUser(WALLET_B, { stripeConnectAccountId: '' });
    addSubscription('sub_2', '@payoutb', [monthly(5)]);
    const [header, paid, pending] = formatAffiliatePayoutCSV((await run(true)).rows).split('\n').map((line) => line.split(','));
    const cell = (cells: string[], column: string) => cells[header.indexOf(column)];
    expect([cell(paid, 'amountCents'), cell(paid, 'pendingCents')]).toEqual(['750', '']);
    expect([cell(pending, 'amountCents'), cell(pending, 'pendingCents')]).toEqual(['', '500']);

    const [settledRow] = (await run(true)).rows;
    const settled = formatAffiliatePayoutCSV([{ ...settledRow, outcome: 'settled' }]).split('\n')[1].split(',');
    expect([cell(settled, 'amountCents'), cell(settled, 'pendingCents')]).toEqual(['', '']);
  });
});
