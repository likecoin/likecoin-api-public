import {
  describe, it, expect, vi, beforeEach, afterEach,
} from 'vitest';
import Stripe from 'stripe';
import axiosist from './axiosist';
import { jwtSign } from './jwt';
import { userCollection } from '../../src/util/firebase';

const { mockList, mockPay, mockRetrieve } = vi.hoisted(() => ({
  mockList: vi.fn(),
  mockPay: vi.fn(),
  mockRetrieve: vi.fn(),
}));

vi.mock('../../src/util/stripe', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/util/stripe')>(),
  getStripeClient: () => ({
    invoices: { list: mockList, pay: mockPay, retrieve: mockRetrieve },
  }),
}));

const TEST_USER = 'testing';
const TEST_WALLET = '0x4b25758E41f9240C8EB8831cEc7F1a02686387fa';
const TEST_INVOICE_ID = 'in_test';

const retry = () => axiosist.post('/api/plus/retry', {}, {
  headers: { Authorization: `Bearer ${jwtSign({ user: TEST_USER, wallet: TEST_WALLET })}` },
  validateStatus: () => true,
});

function stripeError(statusCode: number, code?: string, declineCode?: string) {
  return Stripe.errors.StripeError.generate({
    type: statusCode === 402 ? 'card_error' : 'invalid_request_error',
    message: 'test error',
    statusCode,
    code,
    decline_code: declineCode,
  } as any);
}

describe('POST /plus/retry', () => {
  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockList.mockReset().mockResolvedValue({ data: [{ id: TEST_INVOICE_ID }] });
    mockPay.mockReset().mockResolvedValue({ id: TEST_INVOICE_ID, status: 'paid' });
    mockRetrieve.mockReset().mockResolvedValue({ id: TEST_INVOICE_ID, status: 'open' });
    await userCollection.doc(TEST_USER).update({
      likerPlus: { subscriptionId: 'sub_test', subscriptionStatus: 'past_due' },
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('pays open invoice', async () => {
    const res = await retry();
    expect(res.status).toBe(200);
    expect(mockList).toHaveBeenCalledWith(expect.objectContaining({ subscription: 'sub_test', status: 'open' }));
    expect(mockPay).toHaveBeenCalledWith(TEST_INVOICE_ID);
  });

  it('returns 404 without open invoice', async () => {
    mockList.mockResolvedValue({ data: [] });
    const res = await retry();
    expect(res.status).toBe(404);
    expect(mockPay).not.toHaveBeenCalled();
  });

  it('returns 402 when card is declined', async () => {
    mockPay.mockRejectedValue(stripeError(402, 'card_declined', 'insufficient_funds'));
    const res = await retry();
    expect(res.status).toBe(402);
    expect(res.data).toBe('PAYMENT_DECLINED');
  });

  it.each([
    [402, 'authentication_required', undefined],
    [402, 'card_declined', 'authentication_required'],
    [400, 'invoice_payment_intent_requires_action', undefined],
  ])('returns 402 when authentication is required (%i %s %s)', async (statusCode, code, declineCode) => {
    mockPay.mockRejectedValue(stripeError(statusCode, code, declineCode));
    const res = await retry();
    expect(res.status).toBe(402);
    expect(res.data).toBe('PAYMENT_AUTHENTICATION_REQUIRED');
  });

  it.each([
    ['paid', 200],
    ['void', 404],
    ['open', 500],
  ])('resolves rejected payment by latest invoice status (%s)', async (status, expected) => {
    mockPay.mockRejectedValue(stripeError(400));
    mockRetrieve.mockResolvedValue({ id: TEST_INVOICE_ID, status });
    const res = await retry();
    expect(res.status).toBe(expected);
  });

  it('keeps 500 when invoice status is unavailable', async () => {
    mockPay.mockRejectedValue(stripeError(400));
    mockRetrieve.mockRejectedValue(stripeError(500));
    const res = await retry();
    expect(res.status).toBe(500);
  });

  it.each([
    ['missing key permission', stripeError(403, 'more_permissions_required')],
    ['Stripe outage', stripeError(500)],
    ['non-Stripe error', new Error('unexpected')],
  ])('keeps 500 on %s', async (_, error) => {
    mockPay.mockRejectedValue(error);
    const res = await retry();
    expect(res.status).toBe(500);
  });
});
