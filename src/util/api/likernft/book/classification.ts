// Keep in sync with BOOK_CATEGORIES in publish-3ook-com app/constant/index.ts;
// values are the stored genre strings, so drift breaks the author-facing dropdown.
export const BOOK_CATEGORY_VALUES = [
  'Antiques & Collectibles', 'Architecture', 'Art', 'Bibles',
  'Biography & Autobiography', 'Business & Economics', 'Comics & Graphic Novels',
  'Computers', 'Cooking', 'Crafts & Hobbies', 'Design', 'Drama', 'Education',
  'Family & Relationships', 'Fiction', 'Games & Activities', 'Gardening',
  'Health & Fitness', 'History', 'House & Home', 'Humor', 'Juvenile Fiction',
  'Juvenile Nonfiction', 'Language Arts & Disciplines', 'Language Study', 'Law',
  'Literary Collections', 'Literary Criticism', 'Mathematics', 'Medical',
  'Mind, Body, Spirit', 'Music', 'Nature', 'Performing Arts', 'Pets',
  'Philosophy', 'Photography', 'Poetry', 'Political Science', 'Psychology',
  'Reference', 'Religion', 'Science', 'Self-Help', 'Social Science',
  'Sports & Recreation', 'Study Aids', 'Technology & Engineering',
  'Transportation', 'Travel', 'True Crime', 'Young Adult Fiction',
  'Young Adult Nonfiction', 'Other',
] as const;

export const MAX_BOOK_GENRES = 3;
const MAX_BOOK_CONTRIBUTORS = 50;

export interface BookContributorEntry {
  name: string;
  role: string;
  description?: string;
}

const toText = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

// `genres` lists every category with the primary first; older books carry only `genre`.
// Chain JSON is untrusted, so anything outside the category list drops.
export function getGenresFromMetadata(
  { genre, genres }: { genre?: unknown; genres?: unknown },
): string[] {
  const candidates: unknown[] = [genre, ...(Array.isArray(genres) ? genres : [])];
  const valid = candidates.filter((value): value is string => (
    (BOOK_CATEGORY_VALUES as readonly unknown[]).includes(value)
  ));
  return [...new Set(valid)].slice(0, MAX_BOOK_GENRES);
}

// A genre held pending by `/settings` replaces the chain list until the owner signs.
export function resolveListingGenres(chainGenres: string[], genre?: string | null): string[] {
  if (!genre || chainGenres[0] === genre) return chainGenres;
  return [genre];
}

export function getContributorsFromMetadata(contributors: unknown): BookContributorEntry[] {
  if (!Array.isArray(contributors)) return [];
  return contributors.flatMap((entry) => {
    const name = toText(entry?.name);
    if (!name) return [];
    const description = toText(entry.description);
    return [{
      name,
      role: toText(entry.role) || 'other',
      ...(description && { description }),
    }];
  }).slice(0, MAX_BOOK_CONTRIBUTORS);
}
