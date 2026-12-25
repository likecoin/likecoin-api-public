import {
  afterEach, describe, it, expect, vi,
} from 'vitest';
import axiosist from './axiosist';
import mockEVMAddress from './address';
import { likeNFTBookCollection } from '../../src/util/firebase';

const PATH = '/api/likernft/book/store/list/year';
const OWNER = mockEVMAddress(0x33);

type Book = { classId: string; [key: string]: unknown };

const makeBook = (classId: string, data: Record<string, unknown> = {}): Book => ({
  classId,
  ownerWallet: OWNER,
  prices: [],
  isPlusReadingEnabled: true,
  ...data,
});

const get = (query: string) => axiosist
  .get(`${PATH}?${query}`)
  .catch((err) => (err as any).response);

const getClassIds = (res: any): string[] => res.data.list.map((b: any) => b.classId);

// The shared stub no-ops orderBy/startAfter/limit,
// so this runs them for real to cover order and paging.
function mockOrderedQuery(books: Book[]) {
  const getField = (book: Book, field: string) => (
    field === '__name__' ? book.classId : book[field]
  ) as any;
  const operators: Record<string, (a: any, b: any) => boolean> = {
    '==': (a, b) => a === b,
    '>=': (a, b) => a >= b,
    '<': (a, b) => a < b,
  };
  let rows = books;
  let cursor: unknown[] | undefined;
  let size = Infinity;
  const orders: { field: string; sign: number }[] = [];
  const compare = (book: Book, values: unknown[]) => orders.reduce((result, { field, sign }, i) => {
    if (result) return result;
    const a = getField(book, field);
    const b = values[i] as any;
    if (a === b) return 0;
    return a > b ? sign : -sign;
  }, 0);
  const query: any = {
    where: (field: string, op: string, value: unknown) => {
      rows = rows.filter((b) => (
        getField(b, field) !== undefined
        && operators[op](getField(b, field), value)
      ));
      return query;
    },
    orderBy: (field: string, direction = 'asc') => {
      orders.push({ field, sign: direction === 'desc' ? -1 : 1 });
      return query;
    },
    startAfter: (...values: unknown[]) => { cursor = values; return query; },
    limit: (n: number) => { size = n; return query; },
    get: async () => ({
      docs: rows
        .filter((b) => !cursor || compare(b, cursor) > 0)
        .sort((a, b) => compare(a, orders.map(({ field }) => getField(b, field))))
        .slice(0, size)
        .map((b) => ({ id: b.classId, data: () => b })),
    }),
  };
  return query;
}

function useBooks(books: Book[]) {
  vi.spyOn(likeNFTBookCollection, 'where').mockImplementation(
    (...args: any[]) => mockOrderedQuery(books).where(...args),
  );
}

async function getAllPages(query: string) {
  const pages: string[][] = [];
  let key: string | null = null;
  do {
    // eslint-disable-next-line no-await-in-loop
    const res: any = await get(`${query}${key ? `&key=${encodeURIComponent(key)}` : ''}`);
    expect(res.status).toBe(200);
    pages.push(getClassIds(res));
    key = res.data.nextKey;
  } while (key && pages.length < 20);
  expect(key).toBeNull();
  return pages;
}

describe('GET /likernft/book/store/list/year', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists only books of the year, latest first', async () => {
    const [first, middle, last, timed, yearOnly, before, after, undated] = Array.from(
      { length: 8 },
      (_, i) => mockEVMAddress(0xa0 + i),
    );
    useBooks([
      makeBook(first, { datePublished: '2023-01-01' }),
      makeBook(last, { datePublished: '2023-12-31' }),
      makeBook(middle, { datePublished: '2023-07-01' }),
      makeBook(timed, { datePublished: '2023-12-31T15:00:00.000Z' }),
      makeBook(yearOnly, { datePublished: '2023' }),
      makeBook(before, { datePublished: '2022-12-31' }),
      makeBook(after, { datePublished: '2024-01-01' }),
      makeBook(undated),
    ]);

    const res = await get('year=2023');
    expect(res.status).toBe(200);
    expect(getClassIds(res)).toEqual([timed, last, middle, first, yearOnly]);
    expect(res.data.nextKey).toBeNull();
  });

  it('pages through books sharing a date without repeating or skipping any', async () => {
    const ids = Array.from({ length: 7 }, (_, i) => mockEVMAddress(0xb0 + i));
    useBooks(ids.map((id, i) => makeBook(id, {
      id: 'not-doc-id',
      datePublished: i < 5 ? '2023-07-01' : '2023-03-01',
    })));

    const pages = await getAllPages('year=2023&limit=2');
    expect(pages.map((page) => page.length)).toEqual([2, 2, 2, 1]);
    expect(pages.flat()).toEqual([
      ...ids.slice(0, 5).reverse(),
      ...ids.slice(5).reverse(),
    ]);
  });

  it('leaves out hidden and redirected books without ending paging early', async () => {
    const visible = mockEVMAddress(0xc1);
    const hidden = mockEVMAddress(0xc2);
    const redirected = mockEVMAddress(0xc3);
    useBooks([
      makeBook(visible, { datePublished: '2023-01-01' }),
      makeBook(hidden, { datePublished: '2023-02-01', isHidden: true }),
      makeBook(redirected, { datePublished: '2023-02-02', redirectClassId: visible }),
    ]);

    expect(await getAllPages('year=2023&limit=2')).toEqual([[], [visible]]);
  });

  it('lists a migrated book once, under its new class id', async () => {
    const migrated = mockEVMAddress(0xc4);
    const likeClassId = 'likenft1migrated';
    useBooks([
      makeBook(likeClassId, { datePublished: '2023-01-01', evmClassId: migrated }),
      makeBook(migrated, { datePublished: '2023-01-01', likeClassId }),
    ]);

    expect((await getAllPages('year=2023&limit=1')).flat()).toEqual([migrated]);
  });

  it('scopes to Plus-reading books with library=1', async () => {
    const inLibrary = mockEVMAddress(0xd1);
    const notInLibrary = mockEVMAddress(0xd2);
    useBooks([
      makeBook(inLibrary, { datePublished: '2023-01-01' }),
      makeBook(notInLibrary, { datePublished: '2023-01-02', isPlusReadingEnabled: false }),
    ]);

    expect(getClassIds(await get('year=2023&library=1'))).toEqual([inLibrary]);
    expect(getClassIds(await get('year=2023'))).toEqual([notInLibrary, inLibrary]);
  });

  it('leaves withdrawn books out of library=1', async () => {
    const borrowable = mockEVMAddress(0xd3);
    const withdrawn = mockEVMAddress(0xd4);
    useBooks([
      makeBook(borrowable, { datePublished: '2023-01-01' }),
      makeBook(withdrawn, { datePublished: '2023-01-02', isApprovedForSale: false }),
    ]);

    expect(await getAllPages('year=2023&library=1&limit=1')).toEqual([[], [borrowable], []]);
    expect(getClassIds(await get('year=2023'))).toEqual([withdrawn, borrowable]);
  });

  it.each([
    ['no year', ''],
    ['a short year', 'year=23'],
    ['a year with a month', 'year=2023-01'],
    ['a non-numeric year', 'year=abcd'],
    ['repeated years', 'year=2023&year=2024'],
    ['a cursor without class id', 'year=2023&key=2023-07-01'],
    ['a cursor with a path in its class id', 'year=2023&key=2023-07-01_a%2Fb'],
    ['a cursor of another year', `year=2023&key=2024-07-01_${mockEVMAddress(0xe1)}`],
  ])('rejects %s', async (_, query) => {
    expect((await get(query)).status).toBe(400);
  });
});
