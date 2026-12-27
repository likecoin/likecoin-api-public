import {
  describe, it, expect, vi,
} from 'vitest';
import express from 'express';
import axiosist from 'axiosist';
import docxRouter from '../../src/routes/likernft/book/docx';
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

vi.mock('../../src/util/api/likernft/book/docxStructure', () => ({
  suggestDocxStructure: vi.fn(async () => ({ labels: [] })),
  getDocxStructureModel: () => 'docx-model',
}));

const app = express();
app.use(express.json());
app.use('/docx', docxRouter);
app.use(errorHandler);
const client = axiosist(app);

const PARAGRAPH = {
  index: 0,
  text: '內文',
  styleName: 'Normal',
  headingLevel: 0,
  fontSizePt: 12,
  bold: false,
  centered: false,
  pageBreakBefore: false,
  inTable: false,
  hasImage: false,
};

const post = (wallet: string) => client.post('/docx/structure', { paragraphs: [PARAGRAPH] }, {
  headers: { 'x-test-wallet': wallet },
  validateStatus: () => true,
});

describe('docx structure rate limit', () => {
  it('rejects the 11th request from one wallet within a minute', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await post(testingWallet2)).status);
    }

    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
    expect(statuses[10]).toBe(429);
    expect((await post(testingWallet3)).status).toBe(200);
  });
});
