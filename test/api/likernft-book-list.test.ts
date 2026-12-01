import {
  describe, it, expect, vi,
} from 'vitest';
import axiosist from './axiosist';
import mockEVMAddress from './address';
import { likeNFTBookCollection } from '../../src/util/firebase';
import { makeTimestampFromMillis as ts } from '../stub/firebase';

const BASE_URL = '/api/likernft/book/store';

const ID_DRM_FREE = mockEVMAddress(0x20);
const ID_DRM_HIDDEN = mockEVMAddress(0x21);
const ID_DEFAULT = mockEVMAddress(0x22);
const ID_VISIBLE = mockEVMAddress(0x30);
const ID_HIDDEN = mockEVMAddress(0x31);
const ID_REDIRECTED = mockEVMAddress(0x32);
const ID_FREE = mockEVMAddress(0x40);
const ID_PAID = mockEVMAddress(0x41);
const ID_NO_MIN_FIELD = mockEVMAddress(0x42);
const ID_SINGLE_FETCH = mockEVMAddress(0x43);
const ID_ALL_UNLISTED = mockEVMAddress(0x50);
const ID_PARTLY_UNLISTED = mockEVMAddress(0x51);

const get = (path: string) => axiosist
  .get(path)
  .catch((err: any) => err.response);

const listIds = async (query: string) => {
  const res = await get(`${BASE_URL}/list?limit=100&${query}`);
  expect(res.status).toBe(200);
  return res.data.list.map((b: any) => b.classId);
};

async function makeNFTBookStub(classId: string, overrides: Record<string, unknown> = {}) {
  await likeNFTBookCollection.doc(classId).set({
    classId,
    ownerWallet: 'wallet1',
    // `/list` defaults the chain query to 'base', and Firestore equality
    // filters skip docs missing the field — stub it so fixtures aren't dropped.
    chain: 'base',
    prices: [],
    ...overrides,
  } as any);
}

describe('GET /list/drm-free', () => {
  it('returns only books where hideDownload === false', async () => {
    await makeNFTBookStub(ID_DRM_FREE, { hideDownload: false });
    await makeNFTBookStub(ID_DRM_HIDDEN, { hideDownload: true });
    // Books with no hideDownload field are excluded:
    // the query `where('hideDownload','==',false)` skips absent-field docs.
    await makeNFTBookStub(ID_DEFAULT);

    const res = await get(`${BASE_URL}/list/drm-free?limit=10`);
    expect(res.status).toBe(200);
    const ids = res.data.list.map((b: any) => b.classId);
    expect(ids).toContain(ID_DRM_FREE);
    expect(ids).not.toContain(ID_DRM_HIDDEN);
    expect(ids).not.toContain(ID_DEFAULT);
    expect(res.data).toHaveProperty('nextKey');
  });

  it('excludes hidden and redirected books from the response', async () => {
    await makeNFTBookStub(ID_VISIBLE, { hideDownload: false });
    await makeNFTBookStub(ID_HIDDEN, { hideDownload: false, isHidden: true });
    await makeNFTBookStub(ID_REDIRECTED, { hideDownload: false, redirectClassId: ID_VISIBLE });

    const res = await get(`${BASE_URL}/list/drm-free?limit=10`);
    expect(res.status).toBe(200);
    const ids = res.data.list.map((b: any) => b.classId);
    expect(ids).toContain(ID_VISIBLE);
    expect(ids).not.toContain(ID_HIDDEN);
    expect(ids).not.toContain(ID_REDIRECTED);
  });
});

describe('GET /list/free', () => {
  it('returns only books where minPriceInDecimal === 0', async () => {
    await makeNFTBookStub(ID_FREE, { minPriceInDecimal: 0 });
    await makeNFTBookStub(ID_PAID, { minPriceInDecimal: 100 });
    // Books with no minPriceInDecimal field are excluded:
    // the query `where('minPriceInDecimal','==',0)` skips absent-field docs.
    await makeNFTBookStub(ID_NO_MIN_FIELD);

    const res = await get(`${BASE_URL}/list/free?limit=10`);
    expect(res.status).toBe(200);
    const ids = res.data.list.map((b: any) => b.classId);
    expect(ids).toContain(ID_FREE);
    expect(ids).not.toContain(ID_PAID);
    expect(ids).not.toContain(ID_NO_MIN_FIELD);
  });
});

describe('minPrice exposure on filtered listing', () => {
  it('GET /list carries minPrice (dollars) per item, omits it when absent', async () => {
    await makeNFTBookStub(ID_FREE, { minPriceInDecimal: 0 });
    await makeNFTBookStub(ID_PAID, { minPriceInDecimal: 250 });
    await makeNFTBookStub(ID_NO_MIN_FIELD);

    const res = await get(`${BASE_URL}/list?limit=100`);
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.data.list.map((b: any) => [b.classId, b]));
    expect(byId[ID_FREE]?.minPrice).toBe(0);
    expect(byId[ID_PAID]?.minPrice).toBe(2.5);
    expect(byId[ID_NO_MIN_FIELD]).toBeDefined();
    expect(byId[ID_NO_MIN_FIELD].minPrice).toBeUndefined();
  });

  it('GET /:classId carries minPrice', async () => {
    await makeNFTBookStub(ID_SINGLE_FETCH, { minPriceInDecimal: 250 });
    const res = await get(`${BASE_URL}/${ID_SINGLE_FETCH}`);
    expect(res.status).toBe(200);
    expect(res.data.minPrice).toBe(2.5);
  });
});

describe('unlisted books in the listings', () => {
  const LISTED = { priceInDecimal: 100, stock: 1, isUnlisted: false };
  const UNLISTED = { priceInDecimal: 100, stock: 1, isUnlisted: true };

  it('drops a book whose every edition is unlisted, keeps a partly unlisted one', async () => {
    await makeNFTBookStub(ID_ALL_UNLISTED, { prices: [UNLISTED, UNLISTED] });
    await makeNFTBookStub(ID_PARTLY_UNLISTED, { prices: [UNLISTED, LISTED] });

    const res = await get(`${BASE_URL}/list?limit=100`);
    expect(res.status).toBe(200);
    const ids = res.data.list.map((b: any) => b.classId);
    expect(ids).not.toContain(ID_ALL_UNLISTED);
    expect(ids).toContain(ID_PARTLY_UNLISTED);
  });

  describe('unlisted=1', () => {
    it('keeps an all-unlisted book of the given wallet, along with the listed ones', async () => {
      await makeNFTBookStub(ID_ALL_UNLISTED, { prices: [UNLISTED, UNLISTED] });
      await makeNFTBookStub(ID_PARTLY_UNLISTED, { prices: [UNLISTED, LISTED] });
      await makeNFTBookStub(ID_FREE, { prices: [UNLISTED], ownerWallet: 'wallet2' });

      expect(await listIds('wallet=wallet1')).not.toContain(ID_ALL_UNLISTED);
      const ids = await listIds('wallet=wallet1&unlisted=1');
      expect(ids).toEqual(expect.arrayContaining([ID_ALL_UNLISTED, ID_PARTLY_UNLISTED]));
      expect(ids).not.toContain(ID_FREE);
    });

    it('still drops hidden, pending and redirected books', async () => {
      await makeNFTBookStub(ID_HIDDEN, { prices: [UNLISTED], isHidden: true });
      await makeNFTBookStub(ID_VISIBLE, { prices: [UNLISTED], isPendingReview: true });
      await makeNFTBookStub(ID_REDIRECTED, { prices: [UNLISTED], redirectClassId: ID_PAID });

      const ids = await listIds('wallet=wallet1&unlisted=1');
      expect(ids).not.toContain(ID_HIDDEN);
      expect(ids).not.toContain(ID_VISIBLE);
      expect(ids).not.toContain(ID_REDIRECTED);
    });

    it.each([
      ['unlisted=1', 'without a wallet'],
      ['wallet=wallet1&unlisted=1&library=1', 'with the library filter'],
      ['wallet=wallet1&unlisted=true', 'with any other value'],
    ])('rejects %s (%s)', async (query) => {
      const res = await get(`${BASE_URL}/list?${query}`);
      expect(res.status).toBe(400);
    });
  });

  // The class endpoint is deliberately exempt: a purchase link or QR code to a
  // hidden edition has to keep working.
  it('still serves an all-unlisted book from the class endpoint', async () => {
    await makeNFTBookStub(ID_ALL_UNLISTED, { prices: [UNLISTED] });
    const res = await get(`${BASE_URL}/${ID_ALL_UNLISTED}`);
    expect(res.status).toBe(200);
    expect(res.data.classId).toBe(ID_ALL_UNLISTED);
  });

  it('reports borrowing and preview off for an all-unlisted book', async () => {
    await makeNFTBookStub(ID_ALL_UNLISTED, {
      prices: [UNLISTED],
      isPlusReadingEnabled: true,
      isPreviewEnabled: true,
    });
    const res = await get(`${BASE_URL}/${ID_ALL_UNLISTED}`);
    expect(res.status).toBe(200);
    expect(res.data.isPlusReadingEnabled).toBe(false);
    expect(res.data.isPreviewEnabled).toBe(false);
  });
});

describe('non-book merch in the listings', () => {
  const ID_BOOK = mockEVMAddress(0x60);
  const ID_MERCH = mockEVMAddress(0x61);
  const LISTED = { priceInDecimal: 100, stock: 1 };

  async function stubBookAndMerch(overrides: Record<string, unknown> = {}) {
    await makeNFTBookStub(ID_BOOK, { prices: [LISTED], ...overrides });
    await makeNFTBookStub(ID_MERCH, {
      prices: [LISTED],
      productType: 'merch',
      availableTerritories: ['HK'],
      ...overrides,
    });
  }

  it('GET /list returns books only by default, unchanged for books', async () => {
    await stubBookAndMerch();
    const res = await get(`${BASE_URL}/list?limit=100`);
    expect(res.status).toBe(200);
    const ids = res.data.list.map((b: any) => b.classId);
    expect(ids).toContain(ID_BOOK);
    expect(ids).not.toContain(ID_MERCH);
  });

  it('GET /list serves merch only when asked for them', async () => {
    await stubBookAndMerch();
    const merchRes = await get(`${BASE_URL}/list?limit=100&productType=merch`);
    const merchIds = merchRes.data.list.map((b: any) => b.classId);
    expect(merchIds).toContain(ID_MERCH);
    expect(merchIds).not.toContain(ID_BOOK);
    const merch = merchRes.data.list.find((b: any) => b.classId === ID_MERCH);
    expect(merch.productType).toBe('merch');
    expect(merch.availableTerritories).toEqual(['HK']);

    const allRes = await get(`${BASE_URL}/list?limit=100&productType=all`);
    const allIds = allRes.data.list.map((b: any) => b.classId);
    expect(allIds).toEqual(expect.arrayContaining([ID_BOOK, ID_MERCH]));
  });

  it('falls back to books on an unknown productType rather than erroring', async () => {
    await stubBookAndMerch();
    const res = await get(`${BASE_URL}/list?limit=100&productType=shoes`);
    expect(res.status).toBe(200);
    const ids = res.data.list.map((b: any) => b.classId);
    expect(ids).toContain(ID_BOOK);
    expect(ids).not.toContain(ID_MERCH);
  });

  it('keeps merch out of the derived /list/drm-free feed', async () => {
    await stubBookAndMerch({ hideDownload: false });
    const res = await get(`${BASE_URL}/list/drm-free?limit=100`);
    const ids = res.data.list.map((b: any) => b.classId);
    expect(ids).toContain(ID_BOOK);
    expect(ids).not.toContain(ID_MERCH);
  });
});

describe('timestamp cursor bounds', () => {
  const PATHS = ['/list', '/list/free', '/list/drm-free'];
  const OUT_OF_RANGE = [
    // 9.58e47 ms, the value an automated probe sent on 2026-11-20 that once threw a 500.
    '958299333740141500000000000000000000000000000000',
    String(253402300799999 + 1),
    String(-62135596800000 - 1),
  ];
  const CASES = PATHS.flatMap((path) => ['before', 'key']
    .flatMap((param) => OUT_OF_RANGE.map((value) => [path, param, value])));

  it.each(CASES)('rejects %s?%s=%s with 400', async (path, param, value) => {
    const res = await get(`${BASE_URL}${path}?${param}=${value}`);
    expect(res.status).toBe(400);
  });

  it.each(PATHS)('accepts an in-range cursor on %s', async (path) => {
    const res = await get(`${BASE_URL}${path}?before=${Date.now()}`);
    expect(res.status).toBe(200);
  });
});

describe('GET /list?keyword=', () => {
  const ID_EXACT = mockEVMAddress(0x70);
  const ID_PARTIAL = mockEVMAddress(0x71);
  const ID_NONE = mockEVMAddress(0x72);
  const ID_KEYWORD_HIDDEN = mockEVMAddress(0x73);
  const ID_KEYWORD_REDIRECTED = mockEVMAddress(0x74);
  const KEYWORD = '絕版重生';

  async function seedKeywordBooks() {
    await makeNFTBookStub(ID_EXACT, { keywords: ['小說', KEYWORD], timestamp: ts(3000) });
    await makeNFTBookStub(ID_PARTIAL, { keywords: [`${KEYWORD}計劃`], timestamp: ts(2000) });
    await makeNFTBookStub(ID_NONE, { timestamp: ts(1000) });
  }

  it('returns only books with an exact keyword match', async () => {
    await seedKeywordBooks();
    const ids = await listIds(`keyword=${encodeURIComponent(KEYWORD)}`);
    expect(ids).toEqual([ID_EXACT]);
  });

  it('trims the keyword and drops a leading #', async () => {
    await seedKeywordBooks();
    const ids = await listIds(`keyword=${encodeURIComponent(`  #${KEYWORD} `)}`);
    expect(ids).toEqual([ID_EXACT]);
  });

  it('excludes hidden and redirected books', async () => {
    await makeNFTBookStub(ID_EXACT, { keywords: [KEYWORD] });
    await makeNFTBookStub(ID_KEYWORD_HIDDEN, { keywords: [KEYWORD], isHidden: true });
    await makeNFTBookStub(ID_KEYWORD_REDIRECTED, {
      keywords: [KEYWORD],
      redirectClassId: ID_EXACT,
    });
    const ids = await listIds(`keyword=${encodeURIComponent(KEYWORD)}`);
    expect(ids).toEqual([ID_EXACT]);
  });

  it('combines the keyword with library=1', async () => {
    await makeNFTBookStub(ID_EXACT, { keywords: [KEYWORD], isPlusReadingEnabled: true });
    await makeNFTBookStub(ID_PARTIAL, { keywords: [KEYWORD], isPlusReadingEnabled: false });
    const ids = await listIds(`keyword=${encodeURIComponent(KEYWORD)}&library=1`);
    expect(ids).toEqual([ID_EXACT]);
  });

  it.each(['', 'keyword=', `keyword=${encodeURIComponent(' # ')}`])(
    'lists every book when the keyword is absent or blank (%j)',
    async (query) => {
      await seedKeywordBooks();
      const ids = await listIds(query);
      expect(ids).toEqual(expect.arrayContaining([ID_EXACT, ID_PARTIAL, ID_NONE]));
    },
  );

  it('returns the timestamp cursor of a full page', async () => {
    await seedKeywordBooks();
    const res = await get(`${BASE_URL}/list?limit=1&keyword=${encodeURIComponent(KEYWORD)}`);
    expect(res.status).toBe(200);
    expect(res.data.nextKey).toBe(3000);
  });

  it('queries a keyword page newest-first from the key', async () => {
    // The stub ignores ordering, limit and cursors, so assert on the query built instead.
    const calls: unknown[][] = [];
    const query: any = {
      where: (...args: unknown[]) => { calls.push(['where', ...args]); return query; },
      startAfter: (cursor: any) => { calls.push(['startAfter', cursor.toMillis()]); return query; },
      limit: (n: number) => { calls.push(['limit', n]); return query; },
      get: async () => ({ docs: [] }),
    };
    const spy = vi.spyOn(likeNFTBookCollection, 'orderBy').mockImplementation((...args: unknown[]) => {
      calls.push(['orderBy', ...args]);
      return query;
    });
    const res = await get(`${BASE_URL}/list?limit=20&key=1500&keyword=${encodeURIComponent(KEYWORD)}`);
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect(calls).toEqual([
      ['orderBy', 'timestamp', 'desc'],
      ['where', 'chain', '==', 'base'],
      ['where', 'keywords', 'array-contains', KEYWORD],
      ['startAfter', 1500],
      ['limit', 20],
    ]);
    expect(res.data.nextKey).toBeNull();
  });
});
