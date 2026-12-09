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

const cfg = config as Record<string, unknown>;
cfg.LIKER_PLUS_MONTHLY_PRICE_ID = 'price_plus_monthly';
cfg.LIKER_PLUS_YEARLY_PRICE_ID = 'price_plus_yearly';

// eslint-disable-next-line import/first
const { createNewPlusCheckoutSession } = await import('../../src/util/api/plus');

const WALLET = '0x4b25758E41f9240C8EB8831cEc7F1a02686387fa'; // user `testing` in test/data/user.json
const req = { headers: {}, user: { user: 'testing', wallet: WALLET, evmWallet: WALLET } };

beforeEach(() => {
  mockSessionCreate.mockReset();
  mockSessionCreate.mockResolvedValue({ id: 'cs_1', url: 'https://stripe.test/cs_1' });
});

async function createSession(options: Record<string, unknown>) {
  await createNewPlusCheckoutSession({ period: 'monthly', ...options }, {}, req);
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
