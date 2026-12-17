import type { NFTBookListingInfo } from '../../../../types/book';
import { likeNFTBookCollection } from '../../../firebase';
import { listHandpickedNFTBookInfo } from './cms';
import { BOOK_CATEGORY_VALUES } from './suggest';

const PICK_TAG_BATCH_SIZE = 100;

type ListingWithId = NFTBookListingInfo & { id: string };

// Reads the tag in batches until `limit` books match or the tag runs out.
// Matched in memory, since each `cmsTags.<tag>` would need its own composite index.
async function listMatchingHandpickedBooks(
  tagId: string,
  isMatch: (book: ListingWithId) => boolean,
  limit: number,
): Promise<ListingWithId[]> {
  const matches: ListingWithId[] = [];
  for (let offset = 0; matches.length < limit; offset += PICK_TAG_BATCH_SIZE) {
    // eslint-disable-next-line no-await-in-loop
    const books = await listHandpickedNFTBookInfo(tagId, { offset, limit: PICK_TAG_BATCH_SIZE });
    matches.push(...books.filter(isMatch));
    if (books.length < PICK_TAG_BATCH_SIZE) break;
  }
  return matches;
}

// Up to `limit` books on the pick tags that are of these genres, in tag order;
// the first tag wins a tie. One query per tag, since Firestore can't sort
// picks by tag order and the rest by time in one query.
export async function listNFTBookPicksByGenres({
  tagIds,
  genres,
  isPlusReadingEnabled,
  limit,
}: {
  tagIds: string[];
  genres: string[];
  isPlusReadingEnabled?: boolean;
  limit: number;
}): Promise<ListingWithId[]> {
  const isMatch = (book: ListingWithId) => !!book.genre && genres.includes(book.genre)
    && (isPlusReadingEnabled === undefined || book.isPlusReadingEnabled === isPlusReadingEnabled);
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
