import {
  describe, it, expect, vi, beforeEach,
} from 'vitest';

const { mockSelect, mockAll, mockUpdate } = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockAll: vi.fn(),
  mockUpdate: vi.fn(),
}));

vi.mock('airtable', () => ({
  default: class {
    // eslint-disable-next-line class-methods-use-this
    base() {
      return () => ({
        update: mockUpdate,
        select: (params: unknown) => {
          mockSelect(params);
          return { all: mockAll };
        },
      });
    }
  },
}));

// The Subscriptions table exists only in the production base.
vi.mock('../../src/constant', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  TEST_MODE: false,
  IS_TESTNET: false,
}));
vi.stubEnv('CI', '');

const {
  fetchAirtableAffiliateSubscriptions,
  fetchAirtableSubscriptionPayments,
  updateAirtableAffiliatePayoutTx,
} = await import('../../src/util/airtable');

const record = (id: string, fields: Record<string, unknown>) => ({
  id, fields, get: (name: string) => fields[name],
});

describe('affiliate payout Airtable helpers', () => {
  beforeEach(() => {
    mockSelect.mockReset();
    mockAll.mockReset();
    mockUpdate.mockReset();
  });

  it('reads the Affiliate view and defaults empty cells', async () => {
    mockAll.mockResolvedValue([record('rec_1', { 'Subscription ID': 'sub_1', Channel: ' @someone ' })]);
    expect(await fetchAirtableAffiliateSubscriptions()).toEqual([{
      recordId: 'rec_1',
      subscriptionId: 'sub_1',
      subscribedAt: '',
      channel: '@someone',
      status: '',
      paymentRecordIds: [],
      payoutTx: '',
    }]);
    expect(mockSelect.mock.calls[0][0]).toMatchObject({ view: 'Affiliate' });
  });

  it('fetches linked payments in chunks', async () => {
    mockAll.mockResolvedValueOnce([record('rec_0', { Price: 1 })])
      .mockResolvedValueOnce([record('rec_50', { Price: 2 })]);
    const payments = await fetchAirtableSubscriptionPayments(Array.from({ length: 51 }, (_, i) => `rec_${i}`));
    expect(mockSelect).toHaveBeenCalledTimes(2);
    expect(mockSelect.mock.calls[1][0].filterByFormula).toBe("OR(RECORD_ID()='rec_50')");
    expect([...payments.keys()]).toEqual(['rec_0', 'rec_50']);
  });

  it('surfaces read and write failures', async () => {
    mockAll.mockRejectedValue(new Error('down'));
    mockUpdate.mockRejectedValue(new Error('down'));
    await expect(fetchAirtableAffiliateSubscriptions()).rejects.toThrow('down');
    await expect(updateAirtableAffiliatePayoutTx('rec_1', 'tr_1')).rejects.toThrow('down');
  });
});
