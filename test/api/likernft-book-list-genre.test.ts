import {
  describe, it, expect, vi,
} from 'vitest';
import axiosist from './axiosist';
import mockEVMAddress from './address';
import { likeNFTBookCollection } from '../../src/util/firebase';
import { makeTimestampFromMillis as ts } from '../stub/firebase';
import { listNFTBookPicksByGenres, mergeGenrePage } from '../../src/util/api/likernft/book/genre';
import { TIMESTAMP_CURSOR_MAX } from '../../src/util/api/likernft/book/schemas';

const BASE_URL = '/api/likernft/book/store';

const ID_FICTION = mockEVMAddress(0x60);
const ID_HUMOR = mockEVMAddress(0x61);
const ID_HISTORY = mockEVMAddress(0x62);
const ID_HIDDEN = mockEVMAddress(0x63);
const ID_REDIRECTED = mockEVMAddress(0x64);
const ID_PICK_FIRST = mockEVMAddress(0x65);
const ID_PICK_SECOND = mockEVMAddress(0x66);
const ID_PICK_OTHER_GENRE = mockEVMAddress(0x67);
const ID_LIBRARY = mockEVMAddress(0x68);
const ID_MIND = mockEVMAddress(0x69);

const get = (path: string) => axiosist
  .get(path)
  .catch((err: any) => err.response);

const listIds = async (query: string) => {
  const res = await get(`${BASE_URL}/list/genre?limit=100&${query}`);
  expect(res.status).toBe(200);
  return res.data.list.map((b: any) => b.classId);
};

async function makeNFTBookStub(classId: string, overrides: Record<string, unknown> = {}) {
  await likeNFTBookCollection.doc(classId).set({
    classId,
    ownerWallet: 'wallet1',
    prices: [],
    timestamp: ts(1_700_000_000_000),
    ...overrides,
  } as any);
}

describe('GET /list/genre', () => {
  it('lists books of any of the given genres, without hidden or redirected ones', async () => {
    await makeNFTBookStub(ID_FICTION, { genre: 'Fiction' });
    await makeNFTBookStub(ID_HUMOR, { genre: 'Humor' });
    await makeNFTBookStub(ID_HISTORY, { genre: 'History' });
    await makeNFTBookStub(ID_HIDDEN, { genre: 'Fiction', isHidden: true });
    await makeNFTBookStub(ID_REDIRECTED, { genre: 'Fiction', redirectClassId: ID_FICTION });

    const ids = await listIds('genre=Fiction&genre=Humor');
    expect(ids).toEqual(expect.arrayContaining([ID_FICTION, ID_HUMOR]));
    expect(ids).not.toContain(ID_HISTORY);
    expect(ids).not.toContain(ID_HIDDEN);
    expect(ids).not.toContain(ID_REDIRECTED);
  });

  it('takes a genre whose name has a comma', async () => {
    await makeNFTBookStub(ID_MIND, { genre: 'Mind, Body, Spirit' });
    expect(await listIds(`genre=${encodeURIComponent('Mind, Body, Spirit')}`)).toEqual([ID_MIND]);
  });

  it('rejects a missing or unknown genre', async () => {
    expect((await get(`${BASE_URL}/list/genre`)).status).toBe(400);
    expect((await get(`${BASE_URL}/list/genre?genre=Unknown`)).status).toBe(400);
  });

  it('leads page 1 with picks of the genres, in tag order, without repeating them', async () => {
    await makeNFTBookStub(ID_FICTION, { genre: 'Fiction' });
    await makeNFTBookStub(ID_PICK_SECOND, { genre: 'Fiction', cmsTags: { 'picks-fiction': 1 } });
    await makeNFTBookStub(ID_PICK_FIRST, { genre: 'Humor', cmsTags: { 'picks-fiction': 0 } });
    await makeNFTBookStub(ID_PICK_OTHER_GENRE, { genre: 'History', cmsTags: { 'picks-fiction': 2 } });

    const ids = await listIds('genre=Fiction&genre=Humor&pick=picks-fiction');
    expect(ids.slice(0, 2)).toEqual([ID_PICK_FIRST, ID_PICK_SECOND]);
    expect(ids).toContain(ID_FICTION);
    expect(ids).not.toContain(ID_PICK_OTHER_GENRE);
    expect(ids.filter((id: string) => id === ID_PICK_SECOND)).toHaveLength(1);
  });

  it('reads the pick tags in the order given', async () => {
    await makeNFTBookStub(ID_PICK_FIRST, { genre: 'Fiction', cmsTags: { 'picks-fiction': 0 } });
    await makeNFTBookStub(ID_PICK_SECOND, { genre: 'Fiction', cmsTags: { 'popular-literature': 0 } });

    const ids = await listIds('genre=Fiction&pick=popular-literature&pick=picks-fiction');
    expect(ids.slice(0, 2)).toEqual([ID_PICK_SECOND, ID_PICK_FIRST]);
  });

  it('caps picks at the page limit', async () => {
    await makeNFTBookStub(ID_PICK_FIRST, { genre: 'Fiction', cmsTags: { 'picks-fiction': 0 } });
    await makeNFTBookStub(ID_PICK_SECOND, { genre: 'Fiction', cmsTags: { 'picks-fiction': 1 } });

    const picks = await listNFTBookPicksByGenres({
      tagIds: ['picks-fiction'], genres: ['Fiction'], limit: 1,
    });
    expect(picks.map((b) => b.id)).toEqual([ID_PICK_FIRST]);
  });

  it('reads past the first batch of a long tag, and no further than needed', async () => {
    // The stub ignores cursors and limits, so page a fake tag of 250 books by hand.
    const books = Array.from({ length: 250 }, (_, i) => ({
      id: `${i}`,
      data: () => ({ genre: i === 120 ? 'Humor' : 'Fiction', cmsTags: { long: i } }),
    }));
    const starts: number[] = [];
    let start = 0;
    const query: any = {
      orderBy: () => query,
      startAfter: (doc: any) => { start = books.indexOf(doc) + 1; return query; },
      limit: (n: number) => ({
        get: async () => {
          starts.push(start);
          const docs = books.slice(start, start + n);
          start = 0;
          return { docs };
        },
      }),
    };
    const spy = vi.spyOn(likeNFTBookCollection, 'where').mockReturnValue(query);
    try {
      const picks = await listNFTBookPicksByGenres({ tagIds: ['long'], genres: ['Humor'], limit: 1 });
      expect(picks.map((b) => b.id)).toEqual(['120']);
      expect(starts).toEqual([0, 100]);
    } finally {
      spy.mockRestore();
    }
  });

  it('gives a hidden pick\'s slot to the next visible one', async () => {
    await makeNFTBookStub(ID_HIDDEN, { genre: 'Fiction', isHidden: true, cmsTags: { 'picks-fiction': 0 } });
    await makeNFTBookStub(ID_PICK_FIRST, { genre: 'Fiction', cmsTags: { 'picks-fiction': 1 } });

    const res = await get(`${BASE_URL}/list/genre?genre=Fiction&pick=picks-fiction&limit=1`);
    expect(res.status).toBe(200);
    expect(res.data.list.map((b: any) => b.classId)).toEqual([ID_PICK_FIRST]);
  });

  it('leaves picks off later pages', async () => {
    // The stub keeps insertion order and ignores the cursor, so a pick that
    // isn't led with shows up after the earlier book, as a plain genre match.
    await makeNFTBookStub(ID_FICTION, { genre: 'Fiction' });
    await makeNFTBookStub(ID_PICK_FIRST, { genre: 'Fiction', cmsTags: { 'picks-fiction': 0 } });

    expect(await listIds('genre=Fiction&pick=picks-fiction')).toEqual([ID_PICK_FIRST, ID_FICTION]);
    expect(await listIds('genre=Fiction&pick=picks-fiction&key=1800000000000'))
      .toEqual([ID_FICTION, ID_PICK_FIRST]);
  });

  it('scopes books and picks to the library', async () => {
    await makeNFTBookStub(ID_LIBRARY, { genre: 'Fiction', isPlusReadingEnabled: true });
    await makeNFTBookStub(ID_FICTION, { genre: 'Fiction', isPlusReadingEnabled: false });
    await makeNFTBookStub(ID_PICK_FIRST, {
      genre: 'Fiction', isPlusReadingEnabled: false, cmsTags: { 'picks-fiction': 0 },
    });

    expect(await listIds('genre=Fiction&pick=picks-fiction&library=1')).toEqual([ID_LIBRARY]);
  });
});

describe('mergeGenrePage', () => {
  const book = (id: string, millis = 0) => ({ id, timestamp: ts(millis) }) as any;
  const ids = (books: any[]) => books.map((b) => b.id);

  it('fills the page after the picks and resumes after the last genre book used', () => {
    const { books, nextKey } = mergeGenrePage(
      [book('p1')],
      [book('a', 3000), book('p1', 2000), book('b', 1000), book('c', 500)],
      3,
    );
    expect(ids(books)).toEqual(['p1', 'a', 'b']);
    expect(nextKey).toBe(1000);
  });

  it('resumes from the newest book when picks fill the page', () => {
    const { books, nextKey } = mergeGenrePage([book('p1'), book('p2')], [book('a', 3000)], 2);
    expect(ids(books)).toEqual(['p1', 'p2']);
    expect(nextKey).toBe(TIMESTAMP_CURSOR_MAX);
  });

  it('ends on a short genre page that was used up', () => {
    const { books, nextKey } = mergeGenrePage([book('p1')], [book('a', 3000)], 5);
    expect(ids(books)).toEqual(['p1', 'a']);
    expect(nextKey).toBeNull();
  });
});

describe('GET /list/genre/counts', () => {
  it('counts listings per genre and leaves empty genres out', async () => {
    await makeNFTBookStub(ID_FICTION, { genre: 'Fiction' });
    await makeNFTBookStub(ID_HUMOR, { genre: 'Fiction', isPlusReadingEnabled: true });
    await makeNFTBookStub(ID_HISTORY, { genre: 'History' });

    const res = await get(`${BASE_URL}/list/genre/counts`);
    expect(res.status).toBe(200);
    expect(res.data.counts).toEqual({ Fiction: 2, History: 1 });

    const libraryRes = await get(`${BASE_URL}/list/genre/counts?library=1`);
    expect(libraryRes.data.counts).toEqual({ Fiction: 1 });
  });
});
