import {
  describe, it, expect, vi, beforeEach, afterEach,
} from 'vitest';

const { mockSessionCreate } = vi.hoisted(() => ({ mockSessionCreate: vi.fn() }));

vi.mock('../../src/util/stripe', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    getStripeClient: () => ({ checkout: { sessions: { create: mockSessionCreate } } }),
  };
});

// Mutate the real config singleton rather than mocking config/config, which would
// turn it into a strict-ESM module and break consumers reading unset keys.
// eslint-disable-next-line import/first, import/no-relative-packages
import config from '../../config/config';
// eslint-disable-next-line import/first
import { PLUS_FREE_TRIAL_FROM, PLUS_FREE_TRIAL_UNTIL } from '../../src/constant';
// eslint-disable-next-line import/first
import { userCollection } from '../../src/util/firebase';

const cfg = config as Record<string, unknown>;
cfg.LIKER_PLUS_MONTHLY_PRICE_ID = 'price_plus_monthly';
cfg.LIKER_PLUS_YEARLY_PRICE_ID = 'price_plus_yearly';

// eslint-disable-next-line import/first
const { createNewPlusCheckoutSession } = await import('../../src/util/api/plus');

// A dedicated user that never had Plus, so trial eligibility rules can't drop the trial.
const LIKER_ID = 'plus-free-trial-tester';
const WALLET = '0x0000000000000000000000000000000000007282';
const req = { headers: {}, user: { user: LIKER_ID, wallet: WALLET, evmWallet: WALLET } };

const FREE_TRIAL_FROM_MS = Date.parse(PLUS_FREE_TRIAL_FROM);
const FREE_TRIAL_UNTIL_MS = Date.parse(PLUS_FREE_TRIAL_UNTIL);

async function createSession(trialPeriodDays: number) {
  await createNewPlusCheckoutSession({ period: 'monthly', trialPeriodDays }, {}, req);
  return mockSessionCreate.mock.calls[0][0];
}

function hasTrialCharge(payload) {
  return payload.line_items.some((item) => item.price_data?.product_data?.name === '3ook.com Plus (Trial)');
}

beforeEach(async () => {
  await userCollection.doc(LIKER_ID).set({ evmWallet: WALLET, email: `${LIKER_ID}@example.com` });
  mockSessionCreate.mockReset();
  mockSessionCreate.mockResolvedValue({ id: 'cs_1', url: 'https://stripe.test/cs_1' });
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Plus checkout free trial period', () => {
  it('starts at 2026-12-14 00:00 HKT', () => {
    expect(new Date(FREE_TRIAL_FROM_MS).toISOString()).toBe('2026-12-13T16:00:00.000Z');
  });

  it('ends once 2026-12-31 HKT is over', () => {
    expect(new Date(FREE_TRIAL_UNTIL_MS).toISOString()).toBe('2026-12-31T16:00:00.000Z');
  });

  it('charges for the trial just before the start', async () => {
    vi.setSystemTime(FREE_TRIAL_FROM_MS - 1);
    const payload = await createSession(7);
    expect(payload.subscription_data.trial_period_days).toBe(7);
    expect(hasTrialCharge(payload)).toBe(true);
  });

  it('skips the trial charge at the start', async () => {
    vi.setSystemTime(FREE_TRIAL_FROM_MS);
    const payload = await createSession(7);
    expect(payload.subscription_data.trial_period_days).toBe(7);
    expect(payload.line_items).toHaveLength(1);
    expect(hasTrialCharge(payload)).toBe(false);
  });

  it('skips the trial charge on a 7-day trial before the cutoff', async () => {
    vi.setSystemTime(FREE_TRIAL_UNTIL_MS - 1);
    const payload = await createSession(7);
    expect(payload.subscription_data.trial_period_days).toBe(7);
    expect(payload.line_items).toHaveLength(1);
    expect(hasTrialCharge(payload)).toBe(false);
  });

  it('charges for the trial at the cutoff', async () => {
    vi.setSystemTime(FREE_TRIAL_UNTIL_MS);
    const payload = await createSession(7);
    expect(payload.subscription_data.trial_period_days).toBe(7);
    expect(hasTrialCharge(payload)).toBe(true);
  });

  it('charges for the trial after the cutoff', async () => {
    vi.setSystemTime(FREE_TRIAL_UNTIL_MS + 24 * 60 * 60 * 1000);
    const payload = await createSession(14);
    expect(hasTrialCharge(payload)).toBe(true);
  });
});
