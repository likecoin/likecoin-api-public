import {
  describe, it, expect, vi, beforeEach,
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
import { PlusNewBodySchema } from '../../src/util/api/plus/schemas';
// eslint-disable-next-line import/first
import { userCollection } from '../../src/util/firebase';

const cfg = config as Record<string, unknown>;
cfg.LIKER_PLUS_MONTHLY_PRICE_ID = 'price_plus_monthly';
cfg.LIKER_PLUS_YEARLY_PRICE_ID = 'price_plus_yearly';

// eslint-disable-next-line import/first
const { createNewPlusCheckoutSession } = await import('../../src/util/api/plus');

// A dedicated user, so late writes from other suites to the shared fixtures can't leak in.
const LIKER_ID = 'plus-trial-tester';
const WALLET = '0x0000000000000000000000000000000000007315';
const req = { headers: {}, user: { user: LIKER_ID, wallet: WALLET, evmWallet: WALLET } };

beforeEach(async () => {
  await userCollection.doc(LIKER_ID).set({ evmWallet: WALLET, email: `${LIKER_ID}@example.com` });
  mockSessionCreate.mockReset();
  mockSessionCreate.mockResolvedValue({ id: 'cs_1', url: 'https://stripe.test/cs_1' });
});

async function createSession(options: Record<string, unknown>, request: object = req) {
  await createNewPlusCheckoutSession({ period: 'monthly', ...options }, {}, request);
  return mockSessionCreate.mock.calls[0][0];
}

describe('Plus checkout trial length', () => {
  it.each([0, 7, 14])('accepts a %i-day trial', (trialPeriodDays) => {
    expect(PlusNewBodySchema.safeParse({ trialPeriodDays }).success).toBe(true);
  });

  it.each([1, 3, 5, 30])('rejects a %i-day trial', (trialPeriodDays) => {
    expect(PlusNewBodySchema.safeParse({ trialPeriodDays }).success).toBe(false);
  });
});

describe('Plus checkout payment method collection', () => {
  it('collects a payment method for a trial even when the client opts out', async () => {
    const payload = await createSession({ trialPeriodDays: 7, mustCollectPaymentMethod: false });
    expect(payload.subscription_data.trial_period_days).toBe(7);
    expect(payload.payment_method_collection).toBe('always');
  });

  it('still lets the client skip collection without a trial', async () => {
    const payload = await createSession({ mustCollectPaymentMethod: false });
    expect(payload.payment_method_collection).toBe('if_required');
  });
});

describe('Plus checkout trial eligibility', () => {
  async function seedEndedTrial() {
    await userCollection.doc(LIKER_ID).update({
      likerPlus: {
        currentType: 'trial',
        since: 1700000000000,
        currentPeriodStart: 1700000000000,
        currentPeriodEnd: 1700400000000,
        subscriptionStatus: 'canceled',
        provider: 'stripe',
      },
    });
  }

  it('grants the trial to an account that never had Plus', async () => {
    const payload = await createSession({ trialPeriodDays: 7 });
    expect(payload.subscription_data.trial_period_days).toBe(7);
  });

  it('drops the trial for an account whose trial or subscription has ended', async () => {
    await seedEndedTrial();
    const payload = await createSession({ trialPeriodDays: 7 });
    expect(payload.subscription_data).not.toHaveProperty('trial_period_days');
    expect(payload.line_items).toHaveLength(1);
  });

  it('drops the trial for a returning account on a login token without a wallet', async () => {
    await seedEndedTrial();
    const payload = await createSession(
      { trialPeriodDays: 7 },
      { headers: {}, user: { user: LIKER_ID } },
    );
    expect(payload.subscription_data).not.toHaveProperty('trial_period_days');
  });
});
