import {
  describe, it, expect, vi, beforeEach, afterEach,
} from 'vitest';
import express from 'express';
import axiosist from 'axiosist';

// Test mode lifts both caps, so turn it off to exercise the real limits.
vi.mock('../../src/constant', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  TEST_MODE: false,
}));

const ONE_HOUR_MS = 60 * 60 * 1000;

// The limiters keep their counts in module state, so each test loads a fresh copy.
async function createClient() {
  vi.resetModules();
  const { default: checkoutRateLimit } = await import('../../src/middleware/checkoutRateLimit');
  const app = express();
  app.use((req, _res, next) => {
    const user = req.get('x-test-user');
    const wallet = req.get('x-test-wallet');
    if (user || wallet) req.user = { user, wallet };
    next();
  });
  app.post('/checkout', checkoutRateLimit, (_req, res) => { res.sendStatus(200); });
  const client = axiosist(app);
  return (user: string | null, ip: string, wallet?: string) => client.post('/checkout', {}, {
    headers: {
      'x-real-ip': ip,
      ...(user && { 'x-test-user': user }),
      ...(wallet && { 'x-test-wallet': wallet }),
    },
    validateStatus: () => true,
  });
}

async function sendMany(count: number, send: (i: number) => Promise<{ status: number }>) {
  const statuses: number[] = [];
  for (let i = 0; i < count; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    statuses.push((await send(i)).status);
  }
  return statuses;
}

describe('checkoutRateLimit', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects the 21st checkout from one account across IPs', async () => {
    const post = await createClient();
    const statuses = await sendMany(21, (i) => post('alice', `10.0.0.${i}`));
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
    expect((await post('bob', '10.0.1.1')).status).toBe(200);
  });

  it('limits a wallet token without a user claim by its wallet', async () => {
    const post = await createClient();
    const statuses = await sendMany(21, (i) => post(null, `10.0.0.${i}`, '0xabc'));
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  it('rejects the 61st checkout from one IP across accounts', async () => {
    const post = await createClient();
    const statuses = await sendMany(61, (i) => post(`user-${i}`, '10.0.0.1'));
    expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
  });

  it('limits anonymous checkouts by IP only', async () => {
    const post = await createClient();
    const statuses = await sendMany(61, () => post(null, '10.0.0.1'));
    expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
    expect((await post(null, '10.0.0.2')).status).toBe(200);
  });

  it('lets an account check out again once the window passes', async () => {
    const post = await createClient();
    await sendMany(20, (i) => post('alice', `10.0.0.${i}`));
    expect((await post('alice', '10.0.1.1')).status).toBe(429);
    vi.advanceTimersByTime(ONE_HOUR_MS + 1);
    expect((await post('alice', '10.0.1.2')).status).toBe(200);
  });
});
