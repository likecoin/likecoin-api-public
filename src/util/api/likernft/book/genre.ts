import type { NFTBookListingInfo } from '../../../../types/book';
import { likeNFTBookCollection } from '../../../firebase';
import { listHandpickedNFTBookInfo } from './cms';
import { BOOK_CATEGORY_VALUES } from './suggest';

// Enough to cover a pick tag's whole list, so picks of other genres can't crowd out matches.
// Genre and library are filtered in memory: a `cmsTags.<tag>` order can't share an index.
const PICK_TAG_BOOK_LIMIT = 200;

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
}): Promise<(NFTBookListingInfo & { id: string })[]> {
  const tagBooks = await Promise.all(tagIds.map(
    (tagId) => listHandpickedNFTBookInfo(tagId, { limit: PICK_TAG_BOOK_LIMIT }),
  ));
  const genreSet = new Set(genres);
  const seenIds = new Set<string>();
  return tagBooks.flat().filter((book) => {
    if (seenIds.has(book.id) || !book.genre || !genreSet.has(book.genre)) return false;
    const isOutOfScope = isPlusReadingEnabled !== undefined
      && book.isPlusReadingEnabled !== isPlusReadingEnabled;
    if (isOutOfScope) return false;
    seenIds.add(book.id);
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
