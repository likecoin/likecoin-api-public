import {
  describe, it, expect, vi,
} from 'vitest';
import express from 'express';
import axiosist from 'axiosist';
import inddRouter from '../../src/routes/likernft/book/indd';
import errorHandler from '../../src/middleware/errorHandler';
import { testingWallet2, testingWallet3 } from './data';

// Test mode lifts the per-minute cap, so turn it off to exercise the real limit.
// TEST_MODE also picks the test JWT secret, hence the stubbed jwtAuth.
vi.mock('../../src/constant', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  TEST_MODE: false,
}));

vi.mock('../../src/middleware/jwt', () => ({
  jwtAuth: () => (req, _res, next) => {
    req.user = { wallet: req.get('x-test-wallet') };
    next();
  },
}));

vi.mock('../../src/util/api/likernft/book/inddPictures', () => ({
  judgeInddPictures: vi.fn(async () => ({ pictures: [], decoration: [], unsure: [] })),
  getInddPicturesModel: () => 'indd-model',
}));

const app = express();
app.use(express.json());
app.use('/indd', inddRouter);
app.use(errorHandler);
const client = axiosist(app);

const ITEM = {
  id: 'P1', kind: 'picture', place: '0,0,100,50', share: 0.5,
};

const post = (wallet: string) => client.post('/indd/pictures', { image: '/9j/AAAA', items: [ITEM] }, {
  headers: { 'x-test-wallet': wallet },
  validateStatus: () => true,
});

describe('indd pictures rate limit', () => {
  it('rejects the 61st request from one wallet within a minute', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 61; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await post(testingWallet2)).status);
    }

    expect(statuses.slice(0, 60)).toEqual(Array(60).fill(200));
    expect(statuses[60]).toBe(429);
    expect((await post(testingWallet3)).status).toBe(200);
  });
});
