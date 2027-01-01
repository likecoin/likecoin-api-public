import {
  describe, it, expect, beforeEach,
} from 'vitest';

import { likeNFTBookCollection } from '../../src/util/firebase';
import { searchBookPeople } from '../../src/util/api/likernft/book/people';

const BOOKS = [
  {
    id: '0xaaa', timestamp: 5, author: { name: '黃欣儀', description: '新簡介' }, publisher: '義守書店',
  },
  {
    id: '0xbbb', timestamp: 4, author: { name: '黃欣儀', description: '舊簡介' }, publisher: { name: '義守書店', description: '因為義，所以守。' },
  },
  {
    id: '0xccc', timestamp: 3, author: '黃牛山人、陳大文', publisher: 'ckx Press',
  },
  { id: '0xddd', timestamp: 2, author: { name: '陳大文、黃欣儀', description: '合著簡介' } },
  {
    id: '0xeee', timestamp: 1, author: 42, publisher: null,
  },
  { id: '0xfff', timestamp: 0, author: '阿黃' },
  {
    id: '0xggg',
    timestamp: 9,
    author: '周一、周二',
    contributors: [
      { name: '周一', role: 'author', description: '周一簡介' },
      { name: '周二', role: 'translator' },
    ],
  },
];

const search = (type: 'author' | 'publisher', q: string, limit = 8) => (
  searchBookPeople({ type, q, limit })
);

describe('book people suggestion', () => {
  beforeEach(async () => {
    // Reseeded every test because setup.ts clears the stub; the directory
    // cache in people.ts is module-level, so the data must stay identical.
    await Promise.all(BOOKS.map(({ id, ...data }) => (
      likeNFTBookCollection.doc(id).set({ classId: id, ...data } as any)
    )));
  });

  it('counts a name across listings and keeps its newest description', async () => {
    expect(await search('author', '黃欣')).toEqual([
      { name: '黃欣儀', description: '新簡介', count: 3 },
    ]);
  });

  it('splits jointly credited authors and drops their joint description', async () => {
    expect(await search('author', '陳大文')).toEqual([
      { name: '陳大文', description: '', count: 2 },
    ]);
  });

  it('lists names starting with the query before those containing it', async () => {
    const names = (await search('author', '黃')).map(({ name }) => name);
    expect(names).toEqual(['黃欣儀', '黃牛山人', '阿黃']);
  });

  it('fills a description from an older listing when the newest has none', async () => {
    expect(await search('publisher', '義')).toEqual([
      { name: '義守書店', description: '因為義，所以守。', count: 2 },
    ]);
  });

  it('reads each credited person from contributors when a book lists them', async () => {
    expect(await search('author', '周')).toEqual([
      { name: '周一', description: '周一簡介', count: 1 },
      { name: '周二', description: '', count: 1 },
    ]);
  });

  it('matches case-insensitively and honours the limit', async () => {
    expect((await search('publisher', 'CKX')).map(({ name }) => name)).toEqual(['ckx Press']);
    expect(await search('author', '黃', 1)).toHaveLength(1);
  });
});
