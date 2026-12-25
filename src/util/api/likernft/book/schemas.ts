import { z } from 'zod';
import { isAddress, isHash } from 'viem';
import {
  FIRESTORE_QUERY_DISJUNCTION_LIMIT,
  ISO_ALPHA2_COUNTRY_CODES,
  MIN_BOOK_PRICE_DECIMAL,
  NFT_BOOK_TEXT_DEFAULT_LOCALE,
  STRIPE_SHIPPING_COUNTRY_CODES,
  SUPPORTED_PLUS_CURRENCIES,
} from '../../../../constant';
import { BOOK_PRICE_OVERRIDE_CURRENCIES } from '../../../pricing';
import { expandRestrictedTerritories, RESTRICTED_TERRITORIES_SOURCES } from './restrictedTerritories';
import { BOOK_CATEGORY_VALUES } from './suggest';

// Keep in sync with MAX_BOOK_KEYWORDS in publish-3ook-com app/constant/index.ts.
const MAX_BOOK_KEYWORDS = 20;

const LocalizedTextMap = z.record(z.string(), z.string())
  .refine(
    (m) => typeof m[NFT_BOOK_TEXT_DEFAULT_LOCALE] === 'string',
    { message: `default locale "${NFT_BOOK_TEXT_DEFAULT_LOCALE}" is required` },
  );

// EVM auto-deliver books use a numeric placeholder (0); Cosmos NFTs use string ids.
const NFTIdSchema = z.union([z.string(), z.number()]).optional();

export const PriceInDecimalByCurrencySchema = z.record(
  z.enum(BOOK_PRICE_OVERRIDE_CURRENCIES),
  z.number().int().min(0),
);

export const BOOK_PRODUCT_TYPES = ['book', 'merch'] as const;

export const BookProductTypeSchema = z.enum(BOOK_PRODUCT_TYPES);

// Only codes Stripe accepts in `allowed_countries`: a listing stored with any
// other code would be accepted here and then fail at every checkout.
const TerritoryCodeSchema = z.string().refine(
  (c) => STRIPE_SHIPPING_COUNTRY_CODES.has(c),
  { message: 'INVALID_TERRITORY_CODE' },
);

// The listing feeds default to books: a non-book SKU must never leak into a
// feed that did not ask for one. `all` is the explicit mixed opt-in.
export const BookProductTypeFilterSchema = z
  .enum([...BOOK_PRODUCT_TYPES, 'all'])
  .default('book')
  .catch('book');

const PriceInDecimalSchema = z.number()
  .int()
  .min(0)
  .refine(
    (v) => v === 0 || v >= MIN_BOOK_PRICE_DECIMAL,
    { message: `priceInDecimal must be 0 or >= ${MIN_BOOK_PRICE_DECIMAL}` },
  );

export const NFTBookPriceSchema = z.object({
  priceInDecimal: PriceInDecimalSchema,
  priceInDecimalByCurrency: PriceInDecimalByCurrencySchema.optional(),
  stock: z.number().int().min(0),
  name: LocalizedTextMap,
  description: LocalizedTextMap,
  isAllowCustomPrice: z.boolean().optional(),
  isAutoDeliver: z.boolean().optional(),
  isUnlisted: z.boolean().optional(),
  autoMemo: z.string().optional(),
  order: z.number().int().optional(),
  // Omitted keeps the stored member price on an edit; null clears it. A client
  // that rebuilds the price from a fixed field list must not wipe it silently.
  plusPriceInDecimal: PriceInDecimalSchema.nullish(),
  plusPriceInDecimalByCurrency: PriceInDecimalByCurrencySchema.nullish(),
});

export const NFTBookPricesSchema = z.array(NFTBookPriceSchema).min(1);

export const PriceMutationBodySchema = z.object({
  price: NFTBookPriceSchema,
});

export const PriceReorderBodySchema = z.object({
  order: z.coerce.number().int().min(0),
});

const ConnectedWalletsSchema = z.record(z.string(), z.number().int().min(0));

// Optional per-locale copy beside a plain listing string, which stays the
// fallback every consumer reads. `zh` is one bucket, as in the CMS tags.
export const BookLocalizedCopySchema = z.object({
  en: z.string().optional(),
  zh: z.string().optional(),
});

export const ListingSettingsBodySchema = z.object({
  moderatorWallets: z.array(z.string()).optional(),
  connectedWallets: ConnectedWalletsSchema.nullish(),
  mustClaimToView: z.boolean().optional(),
  hideDownload: z.boolean().optional(),
  hideAudio: z.boolean().optional(),
  isAudioPlusReadingOnly: z.boolean().optional(),
  hideUpsell: z.boolean().optional(),
  enableCustomMessagePage: z.boolean().optional(),
  tableOfContents: z.string().optional(),
  descriptionFull: z.string().optional(),
  isAdultOnly: z.boolean().optional(),
  // One-way: only `true` is accepted, so a listing cannot be switched back.
  isLikerLandArt: z.literal(true).optional(),
  isPublicDomain: z.boolean().optional(),
  hasAIGeneratedContent: z.boolean().optional(),
  isPlusReadingEnabled: z.boolean().optional(),
  isPreviewEnabled: z.boolean().optional(),
  previewPercentage: z.number().int().min(1).max(50)
    .optional(),
  // Omitted keeps the stored copy; null clears it.
  nameByLocale: BookLocalizedCopySchema.nullish(),
  descriptionByLocale: BookLocalizedCopySchema.nullish(),
  descriptionFullByLocale: BookLocalizedCopySchema.nullish(),
  // Presentational fields of a non-NFT product, which has no chain metadata to carry them.
  // A book keeps these on chain, so the settings route rejects them there.
  name: z.string().optional(),
  description: z.string().optional(),
  thumbnailUrl: z.string().optional(),
  image: z.string().optional(),
  promotionalImages: z.array(z.string()).optional(),
  maxQuantityPerOrder: z.number().int().min(1).optional(),
  // Validated and expanded as in the Slack `/book approve geoblock` lever; empty clears it.
  restrictedTerritories: z.array(z.string().toUpperCase().refine(
    (c) => ISO_ALPHA2_COUNTRY_CODES.has(c),
    { message: 'INVALID_TERRITORY_CODE' },
  )).transform(expandRestrictedTerritories).optional(),
  // Book only; each replaces the listing value and stays pending until the owner signs it to chain.
  genre: z.enum(BOOK_CATEGORY_VALUES).optional(),
  keywords: z.array(z.string())
    .transform((keywords) => [...new Set(keywords.map((k) => k.trim()).filter(Boolean))])
    .refine((keywords) => keywords.length <= MAX_BOOK_KEYWORDS, { message: 'TOO_MANY_KEYWORDS' })
    .optional(),
});

// A new listing takes genre and keywords from chain metadata.
export const NewListingBodySchema = ListingSettingsBodySchema.omit({
  genre: true, keywords: true,
}).extend({
  successUrl: z.string().optional(),
  cancelUrl: z.string().optional(),
  prices: NFTBookPricesSchema,
  productType: BookProductTypeSchema.optional(),
  // Read for non-NFT products only, which carry no chain class. Territories and the sale
  // switch are not in the settings body: they are managed from the Slack book command.
  availableTerritories: z.array(TerritoryCodeSchema).min(1).optional(),
  // Lets a SKU be created unbuyable; books are always created on sale.
  isApprovedForSale: z.boolean().optional(),
});

export const ImageUploadBodySchema = z.object({
  signedMessageText: z.string().optional(),
});

export const STRIPE_CONNECT_SITES = ['press', 'store'] as const;
export type StripeConnectSite = typeof STRIPE_CONNECT_SITES[number];

export const StripeConnectNewBodySchema = z.object({
  site: z.enum(STRIPE_CONNECT_SITES).optional(),
});

export const NFTBookShipBodySchema = z.object({
  // May be empty: a hand-delivered order is still shipped.
  trackingNumber: z.string().trim().max(200).default(''),
});

export const NFTBookSentBodySchema = z.object({
  txHash: z.string().nullish(),
  quantity: z.coerce.number().int().positive().default(1),
});

export const TrackingFieldsSchema = z.object({
  gaClientId: z.string().optional(),
  gaSessionId: z.string().optional(),
  gadClickId: z.string().optional(),
  gadSource: z.string().optional(),
  fbClickId: z.string().optional(),
  fbp: z.string().optional(),
  fbc: z.string().optional(),
  posthogDistinctId: z.string().optional(),
  utmCampaign: z.string().optional(),
  utmSource: z.string().optional(),
  utmMedium: z.string().optional(),
  utmContent: z.string().optional(),
  utmTerm: z.string().optional(),
  referrer: z.string().optional(),
  ipCountry: z.string().optional(),
  isApp: z.boolean().optional(),
  language: z.string().optional(),
});

export const BookGiftInfoBodySchema = z.object({
  fromName: z.string().optional(),
  toName: z.string().optional(),
  toEmail: z.string().email(),
  message: z.string().optional(),
}).passthrough();

// Auto-delivered books skip the stock check and mint one NFT per unit after payment,
// so listings without maxQuantityPerOrder still need a hard ceiling.
export const MAX_PURCHASE_QUANTITY = 100;

const PurchaseQuantitySchema = z.coerce.number().int().positive()
  .max(MAX_PURCHASE_QUANTITY)
  .default(1);

export const BookPurchaseNewBodySchema = TrackingFieldsSchema.extend({
  email: z.string().email().optional(),
  giftInfo: BookGiftInfoBodySchema.optional(),
  coupon: z.string().optional(),
  currency: z.enum(SUPPORTED_PLUS_CURRENCIES).optional(),
  customPriceInDecimal: z.coerce.number().int().min(0).optional(),
  quantity: PurchaseQuantitySchema,
});

export const BookCartItemSchema = z.object({
  classId: z.string().min(1),
  priceIndex: z.coerce.number().int().min(0),
  customPriceInDecimal: z.coerce.number().int().min(0).optional(),
  quantity: PurchaseQuantitySchema,
  from: z.string().optional(),
});

export const BookCartNewBodySchema = TrackingFieldsSchema.extend({
  items: z.array(BookCartItemSchema).min(1),
  email: z.string().email().optional(),
  giftInfo: BookGiftInfoBodySchema.optional(),
  coupon: z.string().optional(),
  currency: z.enum(SUPPORTED_PLUS_CURRENCIES).optional(),
  cancelPage: z.string().optional(),
});

export const BookCartClaimBodySchema = z.object({
  wallet: z.string().min(1),
  message: z.string().optional(),
  loginMethod: z.string().optional(),
});

export const BookMessageBodySchema = z.object({
  wallet: z.string().min(1),
  message: z.string().min(1),
});

export const BookFreeClaimBodySchema = z.object({
  classId: z.string().min(1),
});

export const BookClassIdParamsSchema = z.object({
  classId: z.string().min(1),
});

export const BookClassIdPriceIndexParamsSchema = z.object({
  classId: z.string().min(1),
  priceIndex: z.coerce.number().int().min(0),
});

export const BookClassIdPaymentIdParamsSchema = z.object({
  classId: z.string().min(1),
  paymentId: z.string().min(1),
});

export const BookCartIdParamsSchema = z.object({
  cartId: z.string().min(1),
});

export const BookIdParamsSchema = z.object({
  id: z.string().min(1),
});

export const BookSearchQuerySchema = z.object({
  q: z.string().optional(),
  // Separate from `q`. When set, the route looks the listing up in Firestore.
  isbn: z.string().trim().min(1).optional(),
  fields: z.union([z.string(), z.array(z.string())]).optional(),
}).passthrough();

// Timestamp cursor in ms, bounded to what Firestore's Timestamp can hold (years 0001–9999)
// so an out-of-range value is a 400 here rather than a throw in `Timestamp.fromMillis`.
export const TIMESTAMP_CURSOR_MAX = 253402300799999;
const TimestampCursorSchema = z.coerce.number().int()
  .min(-62135596800000)
  .max(TIMESTAMP_CURSOR_MAX)
  .optional();

export const BookListPaginationQuerySchema = z.object({
  productType: BookProductTypeFilterSchema,
  library: z.literal('1').optional(),
  before: TimestampCursorSchema,
  key: TimestampCursorSchema,
  limit: z.coerce.number().int().min(1).max(100)
    .default(10),
});
export type BookListPaginationQuery = z.infer<typeof BookListPaginationQuerySchema>;

export const BookListQuerySchema = BookListPaginationQuerySchema.extend({
  wallet: z.string().optional(),
  // Adds fully unlisted books rather than narrowing to them, for a publisher's storefront.
  unlisted: z.literal('1').optional(),
  chain: z.string().default('base'),
  // Book pages show keywords as hashtags, so a copied `#絕版重生` should still match.
  keyword: z.string()
    .transform((v) => v.trim().replace(/^#+/, '').trim() || undefined)
    .optional(),
}).refine(
  ({ unlisted, wallet }) => !unlisted || !!wallet,
  { message: 'UNLISTED_REQUIRES_WALLET', path: ['unlisted'] },
).refine(
  // An unlisted book can't be borrowed, so it never belongs in the library.
  ({ unlisted, library }) => !unlisted || !library,
  { message: 'UNLISTED_EXCLUDES_LIBRARY', path: ['unlisted'] },
);
export type BookListQuery = z.infer<typeof BookListQuerySchema>;

export const BookListModeratedQuerySchema = z.object({
  wallet: z.string().min(1),
  chain: z.string().optional(),
  key: TimestampCursorSchema,
  limit: z.coerce.number().int().min(1).max(100)
    .default(100),
});
export type BookListModeratedQuery = z.infer<typeof BookListModeratedQuerySchema>;

// Scopes and paginates like its `/list*` siblings, except the cursor is the previous page's
// last class id rather than a timestamp — ranking ties can't be resumed from a value alone.
const BookRankedListQuerySchema = BookListPaginationQuerySchema
  .omit({ before: true, key: true })
  .extend({
    // Cursor is a class id (EVM `0x…` or legacy Cosmos `likenft1…`); restrict to an
    // alphanumeric charset so a stray `/` can't make Firestore's `.doc()` throw a 500.
    key: z.string().regex(/^[a-zA-Z0-9]+$/).optional(),
  });

export const BookPopularListQuerySchema = BookRankedListQuerySchema.extend({
  // Narrows the ranking to free books. A literal rather than an enum over the `/list/*`
  // filters: each one costs its own composite index, and only free has a caller.
  filter: z.literal('free').optional(),
}).refine(
  (query) => !query.filter || query.library === '1',
  // Every equality the ranking is narrowed by needs its own composite index, and every
  // such index is rewritten on each reading-usage increment. Only the library asks for a
  // free ranking, so the store-wide shape is refused rather than indexed for no caller.
  { message: 'FILTER_REQUIRES_LIBRARY', path: ['filter'] },
);
export type BookPopularListQuery = z.infer<typeof BookPopularListQuerySchema>;

// Same class-id-cursor dialect as `/list/popular`, but no filter: a free bestselling list
// would rank books by sales they cannot make. `filter` is named only to be rejected —
// unknown keys are stripped, so aliasing the base schema answered `?filter=free` unfiltered.
export const BookBestsellingListQuerySchema = BookRankedListQuerySchema.extend({
  filter: z.undefined({ invalid_type_error: 'FILTER_NOT_SUPPORTED' }),
});
export type BookBestsellingListQuery = z.infer<typeof BookBestsellingListQuerySchema>;

// Shared by the Meta and Stripe catalog routes — output is selected via `format`.
export const BookCatalogQuerySchema = z.object({
  format: z.string().optional(),
}).passthrough();

export const BookConnectStatusQuerySchema = z.object({
  wallet: z.string().optional(),
}).passthrough();

export const BookCMSTagIdSchema = z.string().regex(/^[a-z][a-z0-9-]*$/);

const BookCMSLocalizedStringSchema = z.object({
  zh: z.string(),
  en: z.string(),
});

export const BookCMSTagSyncBodySchema = z.object({
  tagIds: z.array(BookCMSTagIdSchema),
});

export const BookCMSTagBulkBodySchema = z.object({
  entries: z.array(z.object({
    classId: z.string().min(1),
    tagId: BookCMSTagIdSchema,
    // Non-negative integer (matches the `>= 0` filter on cmsTags.<tagId> in /cms/list);
    // null means delete the entry.
    order: z.number().int().min(0).nullable(),
  })),
  // Tags whose book list `entries` is complete: books holding one of these tags
  // but absent from its entries are removed, so unlinked books don't linger.
  replaceTagIds: z.array(BookCMSTagIdSchema).default([]),
});

// Disjunction cost per name: publisher/author 2 (string | { name } shapes), genre/keyword 1.
const BookCMSTagConditionsSchema = z.object({
  publishers: z.array(z.string().trim().min(1)).default([]),
  authors: z.array(z.string().trim().min(1)).default([]),
  genres: z.array(z.string().trim().min(1)).default([]),
  keywords: z.array(z.string().trim().min(1)).default([]),
}).refine(
  (c) => (
    (
      c.publishers.length
      + c.authors.length
    ) * 2
      + c.genres.length
      + c.keywords.length
  ) <= FIRESTORE_QUERY_DISJUNCTION_LIMIT,
  {
    message: `conditions exceed the ${FIRESTORE_QUERY_DISJUNCTION_LIMIT}-disjunction budget `
      + '(2 per publisher/author, 1 per genre/keyword)',
  },
);

export const BookCMSTagUpsertBodySchema = z.object({
  name: BookCMSLocalizedStringSchema,
  description: BookCMSLocalizedStringSchema,
  order: z.string(),
  isPublic: z.boolean(),
  isForLibrary: z.boolean().default(false),
  isForStore: z.boolean().default(false),
  conditions: BookCMSTagConditionsSchema.optional(),
});

export const BookCMSTagIdParamsSchema = z.object({
  tagId: BookCMSTagIdSchema,
});

export const BOOK_CMS_LIST_OFFSET_MAX = 10000;

export const BookCMSTagListQuerySchema = z.object({
  tag: BookCMSTagIdSchema,
  library: z.literal('1').optional(),
  offset: z.coerce.number().int().min(0).max(BOOK_CMS_LIST_OFFSET_MAX)
    .default(0),
  limit: z.coerce.number().int().min(1).max(100)
    .default(10),
});
export type BookCMSTagListQuery = z.infer<typeof BookCMSTagListQuerySchema>;

export const BookYearListQuerySchema = BookListPaginationQuerySchema
  .omit({ before: true, key: true })
  .extend({
    year: z.string().regex(/^\d{4}$/, 'INVALID_YEAR'),
    // `<datePublished>_<classId>`, taken from the previous page's `nextKey`.
    key: z.string().regex(/_[a-zA-Z0-9]+$/).optional(),
  })
  .refine(
    ({ key, year }) => !key || key.startsWith(year),
    { message: 'KEY_YEAR_MISMATCH', path: ['key'] },
  );
export type BookYearListQuery = z.infer<typeof BookYearListQuerySchema>;

// Repeated params (`genre=A&genre=B`) rather than a comma list: 'Mind, Body, Spirit' has a comma.
const toArray = (value: unknown) => (value === undefined || Array.isArray(value) ? value : [value]);

// Firestore caps an `in` filter at 30 values.
const BOOK_GENRE_LIST_GENRE_MAX = 30;
const BOOK_GENRE_LIST_PICK_TAG_MAX = 5;

export const BookGenreListQuerySchema = BookListPaginationQuerySchema.extend({
  genre: z.preprocess(
    toArray,
    z.array(z.enum(BOOK_CATEGORY_VALUES)).min(1).max(BOOK_GENRE_LIST_GENRE_MAX),
  ),
  // CMS tags whose books lead page 1, in tag order, if they are of these genres.
  pick: z.preprocess(
    toArray,
    z.array(BookCMSTagIdSchema).max(BOOK_GENRE_LIST_PICK_TAG_MAX).default([]),
  ),
});
export type BookGenreListQuery = z.infer<typeof BookGenreListQuerySchema>;

export const BookGenreCountQuerySchema = z.object({
  library: z.literal('1').optional(),
});
export type BookGenreCountQuery = z.infer<typeof BookGenreCountQuerySchema>;

export const ClassIdResponseSchema = z.object({
  classId: z.string(),
});

export const NewListingResponseSchema = ClassIdResponseSchema;

export const OwnershipTransferBodySchema = z.object({
  newOwnerWallet: z.string().refine((v) => isAddress(v), { message: 'invalid EVM address' }),
  txHash: z.string().refine((v) => isHash(v), { message: 'invalid tx hash' }).optional(),
});

export const OwnershipTransferResponseSchema = ClassIdResponseSchema.extend({
  ownerWallet: z.string(),
});
export const ListingSettingsResponseSchema = ClassIdResponseSchema;

export const StripeCheckoutResponseSchema = z.object({
  paymentId: z.string(),
  url: z.string().url().nullable(),
});

export const BookPurchaseNewResponseSchema = StripeCheckoutResponseSchema;
export const BookCartNewResponseSchema = StripeCheckoutResponseSchema;

export const BookCartClaimResponseSchema = z.object({
  classIds: z.array(z.string()),
  newClaimedNFTs: z.array(z.object({
    classId: z.string(),
    nftId: NFTIdSchema,
  })),
  allItemsAutoClaimed: z.boolean(),
  errors: z.array(z.object({
    classId: z.string(),
    error: z.string(),
  })),
});

export const BookFreeClaimResponseSchema = z.object({
  classIds: z.array(z.string()),
  cartId: z.string(),
  paymentId: z.string(),
  claimToken: z.string(),
});

export const PriceCreateResponseSchema = z.object({
  index: z.number().int().min(0),
});

export const ImageUploadResponseSchema = z.object({
  enableSignatureImage: z.boolean(),
  signedMessageText: z.string(),
});

export const StripeConnectNewResponseSchema = z.object({
  url: z.string().url(),
});

const LocalizedOrPlainTextSchema = z.union([
  z.string(),
  z.record(z.string(), z.string()),
]);

export const NFTBookPriceFilteredSchema = z.object({
  index: z.number().int().min(0),
  price: z.number(),
  priceInDecimalByCurrency: PriceInDecimalByCurrencySchema.optional(),
  name: LocalizedOrPlainTextSchema.optional(),
  description: LocalizedOrPlainTextSchema.optional(),
  stock: z.number().int(),
  isSoldOut: z.boolean(),
  isAutoDeliver: z.boolean().optional(),
  isUnlisted: z.boolean().optional(),
  autoMemo: z.string().optional(),
  isAllowCustomPrice: z.boolean().optional(),
  isTippingEnabled: z.boolean().optional(),
  order: z.number().int(),
  sold: z.number().int().optional(),
  plusPriceInDecimal: z.number().int().optional(),
  plusPriceInDecimalByCurrency: PriceInDecimalByCurrencySchema.optional(),
});

export const NFTBookPricesInfoFilteredSchema = z.object({
  sold: z.number().int(),
  stock: z.number().int(),
  prices: z.array(NFTBookPriceFilteredSchema),
});

// author/publisher are stored as a plain string on legacy docs, an object on newer ones.
export const BookContributorSchema = z.union([
  z.string(),
  z.object({
    name: z.string().optional(),
    description: z.string().optional(),
    url: z.string().optional(),
  }).passthrough(),
]);

// `true` once a signature image is attached; the literal 'signed' marks docs whose
// signature was applied without an uploaded image. Shared so the response schema and
// the NFTBookListingInfo source type can't drift apart.
export const BookSignatureImageSchema = z.union([z.boolean(), z.literal('signed')]);

const ImageThumbnailSchema = z.object({
  url: z.string(),
  width: z.number(),
});

export const NFTBookListingInfoFilteredSchema = z.object({
  id: z.string(),
  classId: z.string(),
  // Absent means 'book'; clients must treat it that way rather than requiring it.
  productType: BookProductTypeSchema.optional(),
  availableTerritories: z.array(z.string()).optional(),
  maxQuantityPerOrder: z.number().int().optional(),
  likeClassId: z.string().optional(),
  evmClassId: z.string().optional(),
  redirectClassId: z.string().optional(),
  chain: z.string().optional(),
  prices: z.array(NFTBookPriceFilteredSchema),
  minPrice: z.number().optional(),
  isSoldOut: z.boolean(),
  stock: z.number().int(),
  ownerWallet: z.string(),
  mustClaimToView: z.boolean().optional(),
  hideDownload: z.boolean().optional(),
  hideAudio: z.boolean().optional(),
  isAudioPlusReadingOnly: z.boolean().optional(),
  hideUpsell: z.boolean().optional(),
  enableCustomMessagePage: z.boolean().optional(),
  tableOfContents: z.unknown().optional(),
  signedMessageText: z.string().optional(),
  enableSignatureImage: BookSignatureImageSchema.optional(),
  recommendedClassIds: z.array(z.string()).optional(),
  inLanguage: z.string().optional(),
  datePublished: z.string().optional(),
  name: z.string().optional(),
  alternativeHeadline: z.string().optional(),
  description: z.string().optional(),
  descriptionFull: z.string().optional(),
  nameByLocale: BookLocalizedCopySchema.optional(),
  descriptionByLocale: BookLocalizedCopySchema.optional(),
  descriptionFullByLocale: BookLocalizedCopySchema.optional(),
  previewContent: z.string().optional(),
  descriptionSummary: z.string().optional(),
  promotionalImages: z.array(z.string()).optional(),
  promotionalVideos: z.array(z.string()).optional(),
  reviewTitle: z.string().optional(),
  reviewURL: z.string().optional(),
  keywords: z.array(z.string()).optional(),
  thumbnailUrl: z.string().optional(),
  // `thumbnailUrl` resolved to an https URL, for clients that can't open ar:// or ipfs://.
  productImageUrl: z.string().optional(),
  // `productImageUrl` resized for grids and lists.
  // `thumbnailUrl` is the original image, not one of these.
  thumbnails: z.object({
    small: ImageThumbnailSchema,
    medium: ImageThumbnailSchema,
  }).optional(),
  canonicalUrl: z.string().optional(),
  author: BookContributorSchema.optional(),
  usageInfo: z.string().optional(),
  isbn: z.string().optional(),
  publisher: BookContributorSchema.optional(),
  genre: z.string().optional(),
  timestamp: z.number().optional(),
  isHidden: z.boolean().optional(),
  isPendingReview: z.boolean().optional(),
  isAdultOnly: z.boolean().optional(),
  isLikerLandArt: z.boolean().optional(),
  isPublicDomain: z.boolean().optional(),
  hasAIGeneratedContent: z.boolean().optional(),
  restrictedTerritories: z.array(z.string()).optional(),
  // Owner-only; 'review' and 'admin' lock the territories against owner edits.
  restrictedTerritoriesSetBy: z.enum(RESTRICTED_TERRITORIES_SOURCES).optional(),
  sold: z.number().int().optional(),
  pendingNFTCount: z.number().int().optional(),
  pendingShipmentCount: z.number().int().optional(),
  moderatorWallets: z.array(z.string()).optional(),
  connectedWallets: z.unknown().optional(),
  isApprovedForSale: z.boolean(),
  isApprovedForIndexing: z.boolean(),
  isApprovedForAds: z.boolean(),
  approvalStatus: z.string().optional(),
  plusPromoEnabled: z.boolean().optional(),
  plusPromoPeriod: z.enum(['month', 'year']).optional(),
  isPlusReadingEnabled: z.boolean().optional(),
  isPreviewEnabled: z.boolean().optional(),
  previewPercentage: z.number().int().min(1).max(50)
    .optional(),
});

export const BookGiftInfoSchema = z.object({
  fromName: z.string(),
  toName: z.string(),
  toEmail: z.string(),
  message: z.string().optional(),
}).passthrough();

// Stripe returns null, not undefined, for an address part the buyer left blank.
export const BookShippingDetailsSchema = z.object({
  name: z.string().nullish(),
  phone: z.string().nullish(),
  address: z.object({
    line1: z.string().nullish(),
    line2: z.string().nullish(),
    city: z.string().nullish(),
    state: z.string().nullish(),
    postal_code: z.string().nullish(),
    country: z.string().nullish(),
  }).optional(),
});

export const BookPurchaseDataFilteredSchema = z.object({
  id: z.string().optional(),
  email: z.string().optional(),
  status: z.string().optional(),
  sessionId: z.string().optional(),
  isPendingClaim: z.boolean().optional(),
  isPaid: z.boolean().optional(),
  errorMessage: z.string().optional(),
  wallet: z.string().optional(),
  classId: z.string().optional(),
  priceInDecimal: z.number().optional(),
  price: z.number().optional(),
  originalPrice: z.number().optional(),
  originalPriceInDecimal: z.number().optional(),
  priceIndex: z.number().int().optional(),
  priceName: z.string().optional(),
  coupon: z.string().optional(),
  txHash: z.string().nullish(),
  message: z.string().optional(),
  from: z.string().optional(),
  giftInfo: BookGiftInfoSchema.optional(),
  timestamp: z.number().optional(),
  autoMemo: z.string().optional(),
  isAutoDeliver: z.boolean().optional(),
  quantity: z.number().int(),
  classIds: z.array(z.string()).optional(),
  classIdsWithPrice: z.array(z.unknown()).optional(),
  phone: z.string().optional(),
  shippingDetails: BookShippingDetailsSchema.optional(),
  trackingNumber: z.string().optional(),
  shippedAt: z.number().optional(),
});

export const BookPurchaseCommissionFilteredSchema = z.object({
  type: z.string(),
  // Legacy commission docs predate the ownerWallet field.
  ownerWallet: z.string().optional(),
  classId: z.string().optional(),
  priceIndex: z.number().int().optional(),
  collectionId: z.string().optional(),
  transferId: z.string().optional(),
  stripeConnectAccountId: z.string().optional(),
  paymentId: z.string(),
  amountTotal: z.number(),
  amount: z.number(),
  currency: z.string(),
  stripeFeeAmount: z.number().optional(),
  // Backfilled commission docs may have no classId, only a description.
  description: z.string().optional(),
  buyerEmail: z.string().optional(),
  timestamp: z.number().optional(),
});

export const BookSearchResponseSchema = z.object({
  // queryAirtableForPublication returns null when the Airtable lookup errors.
  // The isbn= path returns an array, empty when nothing public matches.
  list: z.array(z.unknown()).nullable(),
});

export const BookListResponseSchema = z.object({
  list: z.array(NFTBookListingInfoFilteredSchema),
  nextKey: z.number().nullable(),
});

export const BookPopularListResponseSchema = BookListResponseSchema.extend({
  nextKey: z.string().nullable(),
});

export const BookBestsellingListResponseSchema = BookPopularListResponseSchema;

export const BookYearListResponseSchema = BookPopularListResponseSchema;

export const BookGenreCountResponseSchema = z.object({
  counts: z.record(z.string(), z.number().int().min(0)),
});

export const BookListModeratedResponseSchema = z.object({
  list: z.array(z.object({
    classId: z.string(),
    prices: z.array(NFTBookPriceFilteredSchema),
    pendingNFTCount: z.number().int().optional(),
    pendingShipmentCount: z.number().int().optional(),
    stock: z.number().int(),
    sold: z.number().int(),
    ownerWallet: z.string(),
    name: z.string().optional(),
    // Absent means 'book'; clients must treat it that way rather than requiring it.
    productType: BookProductTypeSchema.optional(),
  })),
  nextKey: z.number().nullable(),
});

// Response mirrors the upsert body plus the server-assigned id and timestamps.
export const BookCMSTagResponseSchema = BookCMSTagUpsertBodySchema.extend({
  id: BookCMSTagIdSchema,
  // true when any condition is set.
  isConditional: z.boolean(),
  // serializeCMSTagDoc converts Firestore Timestamps to millis; absent on legacy docs.
  timestamp: z.number().optional(),
  lastUpdateTimestamp: z.number().optional(),
});

export const BookCMSTagListResponseSchema = z.object({
  list: z.array(BookCMSTagResponseSchema),
});

export const BookCMSTagBulkResponseSchema = z.object({
  updated: z.number().int().min(0),
  // Per-classId failure map, only present when at least one update failed.
  errors: z.record(z.string(), z.string()).optional(),
});

export const BookCMSTagBookListResponseSchema = z.object({
  list: z.array(NFTBookListingInfoFilteredSchema),
  nextOffset: z.number().nullable(),
});

export const BookInfoResponseSchema = NFTBookListingInfoFilteredSchema;

export const BookPriceInfoResponseSchema = NFTBookPriceFilteredSchema.extend({
  ownerWallet: z.string(),
});

export const BookOrdersResponseSchema = z.object({
  orders: z.array(BookPurchaseDataFilteredSchema),
});

export const BookStatusResponseSchema = BookPurchaseDataFilteredSchema;

export const BookCartStatusResponseSchema = BookPurchaseDataFilteredSchema;

export const BookFreeClaimableListResponseSchema = z.array(z.string());

export const BookPurchaseMessagesResponseSchema = z.object({
  messages: z.array(BookPurchaseDataFilteredSchema.pick({
    wallet: true,
    txHash: true,
    timestamp: true,
    message: true,
  })),
});

export const BookUserProfileResponseSchema = z.object({
  stripeConnectAccountId: z.string().optional(),
  isStripeConnectReady: z.boolean().optional(),
  notificationEmail: z.string().nullable(),
  isEmailVerified: z.boolean(),
});

export const BookUserConnectStatusResponseSchema = z.object({
  hasAccount: z.boolean(),
  isReady: z.boolean().optional(),
  stripeConnectAccountId: z.string().optional(),
  email: z.string().nullable().optional(),
});
export type BookUserConnectStatusResponse = z.infer<typeof BookUserConnectStatusResponseSchema>;

export const BookUserCommissionsResponseSchema = z.object({
  commissions: z.array(BookPurchaseCommissionFilteredSchema),
});

// Stripe Connect onboarding-refresh returns only the readiness flag.
export const BookUserConnectRefreshResponseSchema = z.object({
  isReady: z.boolean(),
});

// Mirrors MetaCatalogItem (src/util/api/likernft/book/metaCatalog.ts); Meta feed
// field names are snake_case per spec.
export const BookCatalogMetaResponseSchema = z.object({
  items: z.array(z.object({
    id: z.string(),
    title: z.string(),
    description: z.string(),
    availability: z.enum(['in stock', 'out of stock']),
    condition: z.literal('new'),
    price: z.string(),
    link: z.string(),
    image_link: z.string(),
    brand: z.string(),
    item_group_id: z.string(),
    google_product_category: z.string(),
    fb_product_category: z.string(),
    gtin: z.string().optional(),
    custom_label_0: z.string().optional(),
    custom_label_1: z.string().optional(),
    custom_label_2: z.string().optional(),
  })),
});

// Mirrors StripeFeedItem (stripeCatalog.ts) — the Stripe Agentic Commerce feed.
// Google-Shopping field dialect; boolean fields are strings so one item
// serializes to CSV or JSON.
export const BookCatalogStripeResponseSchema = z.object({
  products: z.array(z.object({
    id: z.string(),
    title: z.string(),
    description: z.string(),
    link: z.string(),
    image_link: z.string(),
    price: z.string(),
    availability: z.enum(['in_stock', 'out_of_stock']),
    inventory_not_tracked: z.string(),
    condition: z.string(),
    brand: z.string(),
    google_product_category: z.string(),
    item_group_id: z.string(),
    item_group_title: z.string(),
    disable_checkout: z.string(),
    gtin: z.string().optional(),
    stripe_product_tax_code: z.string().optional(),
  })),
});

const StripePayoutSummarySchema = z.object({
  amount: z.number(),
  currency: z.string(),
  id: z.string(),
  status: z.string(),
  arrivalTs: z.number(),
  createdTs: z.number(),
});

export const BookUserPayoutsListResponseSchema = z.object({
  payouts: z.array(StripePayoutSummarySchema),
});

export const BookUserPayoutResponseSchema = StripePayoutSummarySchema.extend({
  items: z.array(z.object({
    amount: z.number(),
    currency: z.string(),
    status: z.string(),
    createdTs: z.number(),
    description: z.string().nullable(),
    commissionId: z.string().nullable(),
    metadata: z.record(z.string(), z.string()).optional(),
  })),
});

const BookUserSubscriptionAffiliateEntrySchema = z.object({
  subscriptionId: z.string(),
  transferId: z.string(),
  interval: z.enum(['month', 'year']),
  commissionRate: z.number(),
  balanceTxCents: z.number(),
  feeCents: z.number(),
  payoutCents: z.number(),
  currency: z.string(),
  invoiceId: z.string().optional(),
  subscribedAt: z.number().optional(),
  payoutAt: z.number(),
});

export const BookUserSubscriptionAffiliateResponseSchema = z.object({
  payouts: z.array(BookUserSubscriptionAffiliateEntrySchema),
  summary: z.object({
    totalCents: z.number(),
    subscriptionCount: z.number(),
  }),
});

const BookUserDistributionRoyaltySchema = z.object({
  period: z.string(),
  periodStart: z.number(),
  grossUsd: z.number(),
  feeUsd: z.number(),
  payableUsd: z.number(),
  status: z.enum(['unpaid', 'paid']),
  payments: z.array(z.object({
    paymentId: z.string(),
    transferId: z.string(),
    paidAt: z.number(),
    amountUsd: z.number(),
    payoutId: z.string().optional(),
  })),
  updatedAt: z.number().optional(),
});

export type BookUserDistributionRoyalty = z.infer<typeof BookUserDistributionRoyaltySchema>;

export const BookUserDistributionRoyaltiesResponseSchema = z.object({
  royalties: z.array(BookUserDistributionRoyaltySchema),
});

// Shared with the frontend's excerpt extraction cap; the schema enforces it
// so the suggestion prompt never silently truncates.
export const MAX_CONTENT_EXCERPT_CHARS = 20000;

export const BookMetadataSuggestBodySchema = z.object({
  title: z.string().min(1).max(500),
  description: z.string().max(10000).optional(),
  language: z.string().max(20).optional(),
  tableOfContents: z.string().max(10000).optional(),
  contentExcerpt: z.string().max(MAX_CONTENT_EXCERPT_CHARS).optional(),
  existingKeywords: z.array(z.string().max(100)).max(50).optional(),
});

export type BookMetadataSuggestBody = z.infer<typeof BookMetadataSuggestBodySchema>;

// Each request is one batch of a manuscript; the frontend splits it and truncates the text.
export const DocxStructureBodySchema = z.object({
  paragraphs: z.array(z.object({
    index: z.number().int().nonnegative(),
    // Counted in code points, as toPromptLines cuts, so a CJK Extension B character counts once.
    text: z.string().refine((s) => Array.from(s).length <= 80, 'Too long'),
    styleName: z.string().max(100),
    headingLevel: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
    fontSizePt: z.number().positive().nullable(),
    bold: z.boolean(),
    centered: z.boolean(),
    pageBreakBefore: z.boolean(),
    inTable: z.boolean(),
    hasImage: z.boolean(),
  })).min(1).max(450),
  // The whole manuscript's styled headings, so a batch is judged knowing how chapters are named.
  headings: z.array(z.object({
    index: z.number().int().nonnegative(),
    level: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    text: z.string().refine((s) => Array.from(s).length <= 80, 'Too long'),
  })).max(200).optional(),
});

export type DocxStructureBody = z.infer<typeof DocxStructureBodySchema>;

const MB = 1024 * 1024;
const countOf = (files: { kind: string }[], kind: string) => files
  .filter((file) => file.kind === kind).length;

// What an author hands over for a manual check; the names are only shown, never used as paths.
export const DocxReviewBodySchema = z.object({
  title: z.string().trim().min(1).max(300),
  author: z.string().trim().max(300),
  email: z.string().trim().email().max(254),
  message: z.string().trim().min(1).max(5000),
  files: z.array(z.object({
    kind: z.enum(['docx', 'cover', 'pdf', 'epub', 'details']),
    name: z.string().min(1).max(255),
    size: z.number().int().min(1).max(300 * MB),
  }))
    .max(130)
    .refine((files) => files.reduce((sum, { size }) => sum + size, 0) <= 600 * MB, 'Too large in total')
    .refine((files) => countOf(files, 'docx') >= 1 && countOf(files, 'docx') <= 60, 'Needs 1 to 60 docx files')
    .refine((files) => countOf(files, 'pdf') <= 60, 'Too many PDFs')
    .refine((files) => countOf(files, 'cover') <= 1 && countOf(files, 'epub') <= 1, 'Takes one cover and one EPUB')
    .refine((files) => countOf(files, 'details') === 1, 'Needs the details'),
});

export type DocxReviewBody = z.infer<typeof DocxReviewBodySchema>;

export const DocxReviewLinkBodySchema = z.object({ token: z.string().min(1).max(100) });

// One page of a book: its picture with a number on each item, and the items by those numbers.
export const InddPicturesBodySchema = z.object({
  // A JPEG in base64, whose first bytes are always these.
  image: z.string().max(900 * 1024).regex(/^\/9j\/[A-Za-z0-9+/]+={0,2}$/)
    .refine((s) => s.length % 4 === 0, 'Incomplete base64'),
  items: z.array(z.object({
    id: z.string().regex(/^[PT]\d{1,3}$/),
    kind: z.enum(['picture', 'drawing', 'table', 'text']),
    place: z.string().regex(/^-?\d{1,3}(,-?\d{1,3}){3}$/),
    share: z.number().min(0).max(2),
    repeats: z.number().int().positive().optional(),
    text: z.string().refine((s) => Array.from(s).length <= 200, 'Too long').optional(),
  })).min(1).max(200)
    .refine((items) => new Set(items.map(({ id }) => id)).size === items.length, 'Duplicated id'),
});

export type InddPicturesBody = z.infer<typeof InddPicturesBodySchema>;
