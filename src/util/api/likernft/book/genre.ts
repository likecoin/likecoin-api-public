import type { NFTBookListingInfo } from '../../../../types/book';
import { likeNFTBookCollection } from '../../../firebase';
import { listHandpickedNFTBookInfoBatch } from './cms';
import { getTimestampNextKey } from './index';
import { TIMESTAMP_CURSOR_MAX } from './schemas';
import { BOOK_CATEGORY_VALUES } from './suggest';

const PICK_TAG_BATCH_SIZE = 100;
// The bulk tag API sets up to 500 books per call, so this covers a full tag.
const PICK_TAG_MAX_BATCHES = 5;

type ListingWithId = NFTBookListingInfo & { id: string };

// Reads the tag in batches until `limit` books match, the tag runs out or the batch cap hits.
// Matched in memory, since each `cmsTags.<tag>` would need its own composite index.
async function listMatchingHandpickedBooks(
  tagId: string,
  isMatch: (book: ListingWithId) => boolean,
  limit: number,
): Promise<ListingWithId[]> {
  const matches: ListingWithId[] = [];
  let cursor: FirebaseFirestore.DocumentSnapshot | undefined;
  for (let batch = 0; batch < PICK_TAG_MAX_BATCHES && matches.length < limit; batch += 1) {
    // eslint-disable-next-line no-await-in-loop
    const result = await listHandpickedNFTBookInfoBatch(tagId, {
      limit: PICK_TAG_BATCH_SIZE,
      cursor,
    });
    matches.push(...result.books.filter(isMatch));
    if (result.books.length < PICK_TAG_BATCH_SIZE) break;
    ({ cursor } = result);
  }
  return matches;
}

// Up to `limit` books on the pick tags that are of these genres, in tag order;
// the first tag wins a tie. One query per tag, since Firestore can't sort
// picks by tag order and the rest by time in one query. `isEligible` drops books
// the viewer can't see before they take a slot.
export async function listNFTBookPicksByGenres({
  tagIds,
  genres,
  isPlusReadingEnabled,
  limit,
  isEligible = () => true,
}: {
  tagIds: string[];
  genres: string[];
  isPlusReadingEnabled?: boolean;
  limit: number;
  isEligible?: (book: ListingWithId) => boolean;
}): Promise<ListingWithId[]> {
  const isMatch = (book: ListingWithId) => !!book.genre && genres.includes(book.genre)
    && (isPlusReadingEnabled === undefined || book.isPlusReadingEnabled === isPlusReadingEnabled)
    && isEligible(book);
  const tagBooks = await Promise.all(tagIds.map(
    (tagId) => listMatchingHandpickedBooks(tagId, isMatch, limit),
  ));
  const seenIds = new Set<string>();
  return tagBooks.flat().filter(({ id }) => {
    if (seenIds.has(id)) return false;
    seenIds.add(id);
    return true;
  }).slice(0, limit);
}

// Picks lead, then the genre page fills the rest of `limit`. The cursor resumes after the
// last genre book used, or from the newest book when picks fill the whole page.
export function mergeGenrePage<T extends ListingWithId>(
  picks: T[],
  bookInfos: T[],
  limit: number,
): { books: T[]; nextKey: number | null } {
  const pickIds = new Set(picks.map((b) => b.id));
  const books = [...picks];
  let usedCount = 0;
  while (books.length < limit && usedCount < bookInfos.length) {
    const book = bookInfos[usedCount];
    usedCount += 1;
    if (!pickIds.has(book.id)) books.push(book);
  }
  if (usedCount === bookInfos.length) {
    return { books, nextKey: getTimestampNextKey(bookInfos, limit) };
  }
  const nextKey = usedCount
    ? (bookInfos[usedCount - 1].timestamp?.toMillis() ?? null)
    : TIMESTAMP_CURSOR_MAX;
  return { books, nextKey };
}

// Listing counts per genre, zeros left out. Counts include hidden and redirected
// listings, so they only rank genres, not promise a page length.
export async function countNFTBookInfoByGenre({
  isPlusReadingEnabled,
}: { isPlusReadingEnabled?: boolean } = {}): Promise<Record<string, number>> {
  const entries = await Promise.all(BOOK_CATEGORY_VALUES.map(async (genre) => {
    let query = likeNFTBookCollection.where('genre', '==', genre);
    if (isPlusReadingEnabled !== undefined) {
      query = query.where('isPlusReadingEnabled', '==', isPlusReadingEnabled);
    }
    const snapshot = await query.count().get();
    return [genre, snapshot.data().count] as const;
  }));
  return Object.fromEntries(entries.filter(([, count]) => count > 0));
}
