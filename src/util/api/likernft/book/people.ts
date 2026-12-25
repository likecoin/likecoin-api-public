import { likeNFTBookCollection } from '../../../firebase';

export const BOOK_PEOPLE_TYPES = ['author', 'publisher'] as const;
export type BookPeopleType = typeof BOOK_PEOPLE_TYPES[number];

export interface BookPeopleEntry {
  name: string;
  // The newest description a listing gave this name, for the form to prefill.
  description: string;
  count: number;
}

const PEOPLE_SCAN_LIMIT = 2000;
const PEOPLE_CACHE_TTL_MS = 60 * 60 * 1000;

function toKey(name: string): string {
  return name.normalize('NFKC').trim().toLowerCase();
}

type BookPeopleDirectory = Record<BookPeopleType, Map<string, BookPeopleEntry>>;

let directoryCache: {
  fetchedAt: number;
  directory: Promise<BookPeopleDirectory>;
} | null = null;

function addEntity(entries: Map<string, BookPeopleEntry>, entity: unknown) {
  const isObject = !!entity && typeof entity === 'object';
  const { name: rawName, description: rawDescription } = (
    isObject ? entity : { name: entity }
  ) as Record<string, unknown>;
  if (typeof rawName !== 'string') return;
  // Several authors share one field, joined with 、; a joint description
  // belongs to none of them alone.
  const names = rawName.split('、').map((name) => name.trim()).filter(Boolean);
  const description = names.length === 1 && typeof rawDescription === 'string'
    ? rawDescription.trim()
    : '';
  names.forEach((name) => {
    const key = toKey(name);
    const entry = entries.get(key);
    if (entry) {
      entry.count += 1;
      // Listings arrive newest first, so the first description found stays.
      if (!entry.description) entry.description = description;
    } else {
      entries.set(key, { name, description, count: 1 });
    }
  });
}

// Same shape as the keyword vocabulary scan: only the newest listings are read,
// at most once per TTL per instance, and concurrent misses share one scan.
async function getBookPeopleDirectory(): Promise<BookPeopleDirectory> {
  if (directoryCache && Date.now() - directoryCache.fetchedAt < PEOPLE_CACHE_TTL_MS) {
    return directoryCache.directory;
  }
  const directory = (async () => {
    const snapshot = await likeNFTBookCollection
      .orderBy('timestamp', 'desc')
      .limit(PEOPLE_SCAN_LIMIT)
      .select(...BOOK_PEOPLE_TYPES, 'contributors')
      .get();
    const result: BookPeopleDirectory = { author: new Map(), publisher: new Map() };
    snapshot.docs.forEach((doc) => {
      const data = doc.data();
      // Newer books credit each person apiece, under any role; `author` is then their summary.
      const contributors = Array.isArray(data.contributors) ? data.contributors : [];
      (contributors.length ? contributors : [data.author])
        .forEach((entity) => addEntity(result.author, entity));
      addEntity(result.publisher, data.publisher);
    });
    return result;
  })();
  directoryCache = { fetchedAt: Date.now(), directory };
  try {
    return await directory;
  } catch (err) {
    directoryCache = null;
    throw err;
  }
}

// Names containing `q`, those starting with it first, then by how many books use them.
export async function searchBookPeople({
  type,
  q,
  limit,
}: {
  type: BookPeopleType;
  q: string;
  limit: number;
}): Promise<BookPeopleEntry[]> {
  const directory = await getBookPeopleDirectory();
  const query = toKey(q);
  const matches: { entry: BookPeopleEntry; isPrefix: boolean }[] = [];
  directory[type].forEach((entry, key) => {
    if (key.includes(query)) matches.push({ entry, isPrefix: key.startsWith(query) });
  });
  return matches
    .sort((a, b) => Number(b.isPrefix) - Number(a.isPrefix) || b.entry.count - a.entry.count)
    .slice(0, limit)
    .map(({ entry }) => entry);
}
