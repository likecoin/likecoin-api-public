import {
  describe, it, expect, vi, beforeEach, afterEach,
} from 'vitest';
import express from 'express';
import axiosist from 'axiosist';

// The real firebase module, unlike the other tests, as they stub every collection.
vi.unmock('../../src/util/firebase');

// It would load most of the API, and a key file that is not in the repo.
vi.mock('../../src/util/ses', () => ({ sendDocxReviewEmail: vi.fn() }));

vi.mock('firebase-admin', () => {
  const firestore = Object.assign(
    () => ({ collection: (path: string) => ({ path }) }),
    { FieldValue: {}, Timestamp: {}, Filter: {} },
  );
  const admin = {
    initializeApp: vi.fn(),
    credential: { cert: vi.fn() },
    storage: () => ({ bucket: () => ({}) }),
    firestore,
  };
  return { ...admin, default: admin };
});

// Test mode lifts the per-minute cap, so turn it off to exercise the real limit.
vi.mock('../../src/constant', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  TEST_MODE: false,
}));

// What the firebase module needs to load outside CI.
const OTHER_KEYS = [
  'FIREBASE_STORAGE_BUCKET',
  'FIRESTORE_USER_ROOT',
  'FIRESTORE_TX_ROOT',
  'FIRESTORE_CONFIG_ROOT',
  'FIRESTORE_OAUTH_CLIENT_ROOT',
  'FIRESTORE_LIKER_NFT_ROOT',
  'FIRESTORE_LIKER_NFT_BOOK_CART_ROOT',
  'FIRESTORE_LIKER_NFT_BOOK_CMS_TAG_ROOT',
  'FIRESTORE_LIKER_NFT_BOOK_ROOT',
  'FIRESTORE_LIKER_NFT_BOOK_USER_ROOT',
  'FIRESTORE_LIKER_PLUS_GIFT_CART_ROOT',
  'FIRESTORE_ISCN_ARWEAVE_TX_ROOT',
];

async function createClient({ bucket = '', root = '' }) {
  vi.stubEnv('CI', '');
  OTHER_KEYS.forEach((key) => vi.stubEnv(key, 'test'));
  vi.stubEnv('DOCX_REVIEW_BUCKET', bucket);
  vi.stubEnv('FIRESTORE_DOCX_REVIEWS_ROOT', root);
  const { docxReviewCollection } = await import('../../src/util/firebase');
  const { default: router } = await import('../../src/routes/likernft/book/docxReview');
  const { default: errorHandler } = await import('../../src/middleware/errorHandler');
  const app = express();
  app.use(express.json());
  app.use('/review', router);
  app.use(errorHandler);
  return { docxReviewCollection, client: axiosist(app) };
}

describe('likernft/book/docx/review configuration', () => {
  beforeEach(() => { vi.resetModules(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    [{}, false],
    [{ bucket: 'reviews-bucket' }, false],
    [{ root: 'docx-reviews' }, false],
    [{ bucket: 'reviews-bucket', root: 'docx-reviews' }, true],
  ])('with %o set, loads and answers isEnabled: %s', async (config, isEnabled) => {
    const { client, docxReviewCollection } = await createClient(config);
    expect((await client.get('/review')).data).toEqual({ isEnabled });
    expect(docxReviewCollection).toEqual('root' in config ? { path: config.root } : null);
    if (!isEnabled) {
      const res = await client.post('/review/ABCDEFGHJK/files/0/link', { token: 'x' }, { validateStatus: () => true });
      expect([res.status, res.data]).toEqual([501, 'DOCX_REVIEW_NOT_CONFIGURED']);
    }
  });

  it('counts the openings of links by x-real-ip', async () => {
    const { client } = await createClient({ bucket: 'reviews-bucket', root: 'docx-reviews' });
    // With no token, so that each stops after the limiter.
    const open = async (ip: string) => (await client.post('/review/ABCDEFGHJK/files/0/link', {}, {
      headers: { 'x-real-ip': ip },
      validateStatus: () => true,
    })).status;
    const statuses: number[] = [];
    for (let i = 0; i < 61; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.push(await open('10.0.0.1'));
    }
    expect(statuses.slice(0, 60)).toEqual(Array(60).fill(400));
    expect(statuses[60]).toBe(429);
    expect(await open('10.0.0.2')).toBe(400);
  });
});
