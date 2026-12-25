import { Router } from 'express';
import type { z } from 'zod';
import type { NextFunction, Request, Response } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import multer from 'multer';
import {
  formatPriceInfo,
  getNftBookInfo,
  getTimestampNextKey,
  listLatestNFTBookInfo,
  listFilteredNFTBookInfo,
  listNFTBookInfoByISBN,
  listNFTBookInfoByYear,
  listPopularNFTBookInfo,
  listNftBookInfoByModeratorWallet,
  newNftBookInfo,
  updateNftBookInfo,
  getLocalizedTextWithFallback,
  createStripeProductFromNFTBookPrice,
  checkIsAuthorized,
  syncNFTBookInfoWithISCN,
  getStripeProductMetadata,
  getAuthorNameFromMetadata,
  getPublisherNameFromMetadata,
  isNonNFTProduct,
  matchesProductTypeFilter,
  mergeNFTBookPriceUpdate,
} from '../../../util/api/likernft/book';
import {
  syncNFTBookCMSTagEntries,
  bulkSetNFTBookCMSTagOrder,
  listNFTBookInfoByCMSTag,
  upsertNFTBookCMSTag,
  listNFTBookCMSTags,
  getNFTBookCMSTag,
  getBookTimestampMillis,
} from '../../../util/api/likernft/book/cms';
import { listBestsellingNFTBookInfo } from '../../../util/api/likernft/book/sales';
import {
  countNFTBookInfoByGenre,
  listNFTBookPicksByGenres,
  mergeGenrePage,
} from '../../../util/api/likernft/book/genre';
import transferNFTBookOwnership from '../../../util/api/likernft/book/ownership';
import {
  ImageUploadBodySchema,
  ListingSettingsBodySchema,
  NewListingBodySchema,
  PriceMutationBodySchema,
  PriceReorderBodySchema,
  BookClassIdParamsSchema,
  BookClassIdPriceIndexParamsSchema,
  BookSearchQuerySchema,
  BookListQuerySchema,
  BookCatalogQuerySchema,
  BookCatalogMetaResponseSchema,
  BookCatalogStripeResponseSchema,
  BookListResponseSchema,
  BookPopularListQuerySchema,
  type BookPopularListQuery,
  BookPopularListResponseSchema,
  BookBestsellingListQuerySchema,
  type BookBestsellingListQuery,
  BookBestsellingListResponseSchema,
  BookYearListQuerySchema,
  type BookYearListQuery,
  BookYearListResponseSchema,
  BookListModeratedQuerySchema,
  type BookListModeratedQuery,
  BookListModeratedResponseSchema,
  BookSearchResponseSchema,
  BookInfoResponseSchema,
  BookPriceInfoResponseSchema,
  PriceCreateResponseSchema,
  ImageUploadResponseSchema,
  NewListingResponseSchema,
  ListingSettingsResponseSchema,
  OwnershipTransferBodySchema,
  OwnershipTransferResponseSchema,
  type BookListQuery,
  BookListPaginationQuerySchema,
  type BookListPaginationQuery,
  BOOK_CMS_LIST_OFFSET_MAX,
  BookCMSTagSyncBodySchema,
  BookCMSTagBulkBodySchema,
  BookCMSTagUpsertBodySchema,
  BookCMSTagIdParamsSchema,
  BookCMSTagListQuerySchema,
  type BookCMSTagListQuery,
  BookCMSTagResponseSchema,
  BookCMSTagListResponseSchema,
  BookCMSTagBulkResponseSchema,
  BookCMSTagBookListResponseSchema,
  BookGenreListQuerySchema,
  type BookGenreListQuery,
  BookGenreCountQuerySchema,
  type BookGenreCountQuery,
  BookGenreCountResponseSchema,
} from '../../../util/api/likernft/book/schemas';
import { validateBody, validateParams, validateQuery } from '../../../middleware/validate';
import { airtableAutomationAuth } from '../../../middleware/airtable-automation-auth';
import {
  getNFTClassDataById as getEVMNFTClassDataById,
  getNFTClassOwner as getEVMNFTClassOwner,
  triggerNFTIndexerUpdate,
} from '../../../util/evm/nft';
import { ValidationError } from '../../../util/ValidationError';
import { jwtAuth, jwtOptionalAuth } from '../../../middleware/jwt';
import { validateConnectedWallets } from '../../../util/api/likernft/book/user';
import publisher from '../../../util/gcloudPub';
import { sendNFTBookListingEmail } from '../../../util/ses';
import { sendNFTBookNewListingSlackNotification } from '../../../util/slack';
import {
  API_HOSTNAME, ARWEAVE_GATEWAY, BOOK_PENDING_REVIEW_ERROR, ONE_DAY_IN_S, ONE_HOUR_IN_S,
  PUBSUB_TOPIC_MISC, MAX_PNG_FILE_SIZE,
} from '../../../constant';
import { getArweaveTxAccessToken } from '../../../util/api/arweave/tx';
import { createAirtablePublicationRecord, queryAirtableForPublication } from '../../../util/airtable';
import { getStripeClient } from '../../../util/stripe';
import {
  filterNFTBookListingInfo,
  filterNFTBookPricesInfo,
  isBookInLibrary,
  isBookVisibleToReaders,
  isBookWithheldFromReaders,
  sendValidatedJSON,
} from '../../../util/ValidationHelper';
import type { NFTBookListingInfo, NFTBookPrice } from '../../../types/book';
import { uploadImageBufferToCache } from '../../../util/fileupload';
import {
  BOOK_PRICE_OVERRIDE_CURRENCIES,
  getBookPriceRangeByCurrency,
  getStripeCurrencyOptionsFromNFTBookPrice,
} from '../../../util/pricing';
import { cacheBookFilesFromNFTClassMetadata } from '../../../util/api/likernft/book/cache';
import { getMetaProductCatalogItems, formatMetaProductCatalogCSV } from '../../../util/api/likernft/book/metaCatalog';
import { getStripeFeedItems, formatStripeFeedCSV } from '../../../util/api/likernft/book/stripeCatalog';
import { normalizeClassIdParam } from '../../../middleware/likernft';
import { NFT_BOOK_MERCH_OWNER_WALLETS } from '../../../../config/config';

const router = Router();

// Request whose query has been narrowed by a validateQuery zod schema
type QueryRequest<Q> = Request<ParamsDictionary, unknown, unknown, Q>;

router.param('classId', normalizeClassIdParam);

const pngUpload = multer({
  limits: {
    fileSize: MAX_PNG_FILE_SIZE,
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'image/png') {
      cb(null, true);
    } else {
      cb(new Error('Only PNG files are allowed'), false);
    }
  },
});

// ISBN → listing is stable, so cache it past the 60s list endpoints.
// `q` stays uncached: Airtable search is a different, slower path.
const BOOK_ISBN_SEARCH_CACHE_CONTROL = `public, max-age=${ONE_DAY_IN_S}, s-maxage=${ONE_DAY_IN_S}, stale-while-revalidate=${ONE_DAY_IN_S}, stale-if-error=${ONE_DAY_IN_S}`;

// Public search has no viewer, so hidden, pending, redirected and fully
// unlisted books stay out — the same rule as the list endpoints. Limit 1
// after that filter, so a hidden duplicate cannot crowd out a visible one.
function toPublicISBNSearchList(books: NFTBookListingInfo[]) {
  return books
    .filter((book) => !book.redirectClassId && isBookVisibleToReaders(book))
    .sort((a, b) => {
      const byTime = getBookTimestampMillis(b) - getBookTimestampMillis(a);
      if (byTime !== 0) return byTime;
      return (b.classId || '').localeCompare(a.classId || '');
    })
    .slice(0, 1)
    .map((book) => filterNFTBookListingInfo(book, false));
}

router.get('/search', validateQuery(BookSearchQuerySchema), async (req, res, next) => {
  try {
    const {
      q,
      isbn,
      fields: fieldsString,
    } = req.query;
    // `isbn` is the Firestore lookup. It wins when `q` is also present.
    if (typeof isbn === 'string') {
      const books = await listNFTBookInfoByISBN(isbn);
      const list = toPublicISBNSearchList(books);
      res.set('Cache-Control', BOOK_ISBN_SEARCH_CACHE_CONTROL);
      sendValidatedJSON(res, BookSearchResponseSchema, { list });
      return;
    }
    let fields;
    if (Array.isArray(fieldsString)) {
      fields = fieldsString;
    } else if (typeof fieldsString === 'string') {
      fields = fieldsString.split(',').map((f) => f.trim());
    }
    if (!q) throw new ValidationError('INVALID_SEARCH_QUERY');
    const list = await queryAirtableForPublication({ query: q, fields });
    sendValidatedJSON(res, BookSearchResponseSchema, { list });
  } catch (err) {
    next(err);
  }
});

router.get('/catalog/meta', validateQuery(BookCatalogQuerySchema), async (req, res, next) => {
  try {
    const items = await getMetaProductCatalogItems();
    res.set('Cache-Control', `public, max-age=${ONE_HOUR_IN_S}, s-maxage=${ONE_HOUR_IN_S}, stale-while-revalidate=${ONE_DAY_IN_S}, stale-if-error=${ONE_DAY_IN_S}`);
    if (req.query.format === 'csv') {
      res.type('text/csv; charset=utf-8');
      res.set('Content-Disposition', 'attachment; filename="meta-catalog.csv"');
      res.send(formatMetaProductCatalogCSV(items));
      return;
    }
    sendValidatedJSON(res, BookCatalogMetaResponseSchema, { items });
  } catch (err) {
    next(err);
  }
});

// Stripe Agentic Commerce product feed (Google-Shopping field dialect, uploaded
// via Stripe's product_catalog import API). Mirrors the Meta route: default
// JSON, `csv` returns the upload file.
router.get('/catalog/stripe', validateQuery(BookCatalogQuerySchema), async (req, res, next) => {
  try {
    const items = await getStripeFeedItems();
    res.set('Cache-Control', `public, max-age=${ONE_HOUR_IN_S}, s-maxage=${ONE_HOUR_IN_S}, stale-while-revalidate=${ONE_DAY_IN_S}, stale-if-error=${ONE_DAY_IN_S}`);
    if (req.query.format === 'csv') {
      res.type('text/csv; charset=utf-8');
      res.set('Content-Disposition', 'attachment; filename="stripe-catalog.csv"');
      res.send(formatStripeFeedCSV(items));
      return;
    }
    sendValidatedJSON(res, BookCatalogStripeResponseSchema, { products: items });
  } catch (err) {
    next(err);
  }
});

// The list endpoints differ in how the page was queried, not in what a viewer may see,
// so the visibility rule lives here rather than in each of them.
// The exception is a publisher's storefront, which may ask for unlisted books.
// A redirected book is dropped from every list, owner or not,
// and so is any product type the caller did not ask for.
function toVisibleListingInfos(
  bookInfos: NFTBookListingInfo[],
  req: Pick<Request, 'user'>,
  productType: BookListPaginationQuery['productType'],
  visibilityOptions?: Parameters<typeof isBookVisibleToReaders>[1],
) {
  return bookInfos.flatMap((b: NFTBookListingInfo) => {
    const { redirectClassId, moderatorWallets = [], ownerWallet } = b;
    if (redirectClassId || !matchesProductTypeFilter(b, productType)) return [];
    const isAuthorized = checkIsAuthorized({ ownerWallet, moderatorWallets }, req);
    if (!isAuthorized && !isBookVisibleToReaders(b, visibilityOptions)) return [];
    return [filterNFTBookListingInfo(b, isAuthorized)];
  });
}

function sendBookListResponse(
  req: Pick<Request, 'user'>,
  res: Response,
  { list, nextKey }: {
    list: z.infer<typeof BookListResponseSchema>['list'];
    nextKey: number | null;
  },
) {
  res.set('Cache-Control', req.user ? 'no-store' : `public, max-age=60, s-maxage=60, stale-while-revalidate=${ONE_DAY_IN_S}, stale-if-error=${ONE_DAY_IN_S}`);
  sendValidatedJSON(res, BookListResponseSchema, { list, nextKey });
}

router.get('/list', jwtOptionalAuth('read:nftbook'), validateQuery(BookListQuerySchema), async (req: QueryRequest<BookListQuery>, res, next) => {
  try {
    const {
      wallet,
      chain,
      library,
      keyword,
      before,
      limit,
      key,
      productType,
      unlisted,
    } = req.query;
    const conditions = {
      ownerWallet: wallet,
      chain,
      isPlusReadingEnabled: library === '1' || undefined,
      keyword,
      before,
      limit,
      key,
    };

    const ownedBookInfos = await listLatestNFTBookInfo(conditions);
    const list = toVisibleListingInfos(ownedBookInfos, req, productType, {
      shouldIncludeUnlisted: unlisted === '1',
    });
    sendBookListResponse(req, res, { list, nextKey: getTimestampNextKey(ownedBookInfos, limit) });
  } catch (err) {
    next(err);
  }
});

function createDerivedListHandler(filter: 'free' | 'drm-free') {
  return async (
    req: QueryRequest<BookListPaginationQuery>,
    res: Response,
    next: NextFunction,
  ) => {
    try {
      const {
        library,
        before,
        limit,
        key,
        productType,
      } = req.query;
      const conditions = {
        filter,
        isPlusReadingEnabled: library === '1' || undefined,
        before,
        limit,
        key,
      };

      const bookInfos = await listFilteredNFTBookInfo(conditions);
      const list = toVisibleListingInfos(bookInfos, req, productType);
      sendBookListResponse(req, res, { list, nextKey: getTimestampNextKey(bookInfos, limit) });
    } catch (err) {
      next(err);
    }
  };
}

router.get('/list/free', jwtOptionalAuth('read:nftbook'), validateQuery(BookListPaginationQuerySchema), createDerivedListHandler('free'));
router.get('/list/drm-free', jwtOptionalAuth('read:nftbook'), validateQuery(BookListPaginationQuerySchema), createDerivedListHandler('drm-free'));

router.get('/list/year', jwtOptionalAuth('read:nftbook'), validateQuery(BookYearListQuerySchema), async (req: QueryRequest<BookYearListQuery>, res, next) => {
  try {
    const {
      year,
      library,
      limit,
      key,
      productType,
    } = req.query;
    const { list: bookInfos, nextKey } = await listNFTBookInfoByYear({
      year,
      isPlusReadingEnabled: library === '1' || undefined,
      limit,
      key,
    });
    // Migration copies the date onto the Base listing, so drop the old one it leaves behind.
    // The stored library opt-in outlives a withdrawal, so recheck it for `library`.
    const currentBookInfos = bookInfos.filter((b) => (
      (!b.evmClassId || b.evmClassId === b.id)
      && (library !== '1' || isBookInLibrary(b))
    ));
    const list = toVisibleListingInfos(currentBookInfos, req, productType);
    if (req.user) {
      res.set('Cache-Control', 'no-store');
    } else {
      res.set('Cache-Control', `public, max-age=60, s-maxage=60, stale-while-revalidate=${ONE_DAY_IN_S}, stale-if-error=${ONE_DAY_IN_S}`);
    }
    sendValidatedJSON(res, BookYearListResponseSchema, { list, nextKey });
  } catch (err) {
    next(err);
  }
});

// Books ranked by lifetime reading + TTS time; `library=1` scopes it to Plus-reading titles
// and `filter=free` to free ones, which is how the library serves its free tab.
// Separate from createDerivedListHandler because it paginates by class-id cursor rather
// than by timestamp key, so its `nextKey` is a string.
router.get('/list/popular', jwtOptionalAuth('read:nftbook'), validateQuery(BookPopularListQuerySchema), async (req: QueryRequest<BookPopularListQuery>, res, next) => {
  try {
    const {
      filter,
      library,
      limit,
      key,
      productType,
    } = req.query;
    const bookInfos = await listPopularNFTBookInfo({
      filter,
      isPlusReadingEnabled: library === '1' || undefined,
      limit,
      key,
    });
    const list = toVisibleListingInfos(bookInfos, req, productType);
    // Cursor off the unfiltered Firestore result: filtered-out docs (hidden / redirected)
    // must not end pagination early, and the next page resumes from the last doc read.
    const lastBookInfo = bookInfos[bookInfos.length - 1];
    const nextKey = bookInfos.length < limit ? null : (lastBookInfo?.id ?? null);
    if (req.user) {
      res.set('Cache-Control', 'no-store');
    } else {
      res.set('Cache-Control', `public, max-age=60, s-maxage=60, stale-while-revalidate=${ONE_DAY_IN_S}, stale-if-error=${ONE_DAY_IN_S}`);
    }
    sendValidatedJSON(res, BookPopularListResponseSchema, { list, nextKey });
  } catch (err) {
    next(err);
  }
});

router.get(
  '/list/bestselling',
  jwtOptionalAuth('read:nftbook'),
  validateQuery(BookBestsellingListQuerySchema),
  async (req: QueryRequest<BookBestsellingListQuery>, res, next) => {
    try {
      const {
        library, limit, key, productType,
      } = req.query;
      const bookInfos = await listBestsellingNFTBookInfo({
        isPlusReadingEnabled: library === '1' || undefined,
        limit,
        key,
      });
      const list = toVisibleListingInfos(bookInfos, req, productType);
      // Cursor off the unfiltered result so hidden/redirected docs don't end pagination early.
      const lastBookInfo = bookInfos[bookInfos.length - 1];
      const nextKey = bookInfos.length < limit ? null : (lastBookInfo?.id ?? null);
      if (req.user) {
        res.set('Cache-Control', 'no-store');
      } else {
        res.set('Cache-Control', `public, max-age=60, s-maxage=60, stale-while-revalidate=${ONE_DAY_IN_S}, stale-if-error=${ONE_DAY_IN_S}`);
      }
      sendValidatedJSON(res, BookBestsellingListResponseSchema, { list, nextKey });
    } catch (err) {
      next(err);
    }
  },
);

// Books of any of the given genres, newest first. Page 1 leads with the matching books
// of the `pick` CMS tags; later pages may repeat them, so clients dedupe.
router.get('/list/genre', jwtOptionalAuth('read:nftbook'), validateQuery(BookGenreListQuerySchema), async (req: QueryRequest<BookGenreListQuery>, res, next) => {
  try {
    const {
      genre: genres,
      pick: pickTagIds,
      library,
      before,
      key,
      limit,
      productType,
    } = req.query;
    const isPlusReadingEnabled = library === '1' || undefined;
    const [bookInfos, picks] = await Promise.all([
      listFilteredNFTBookInfo({
        filter: { genres }, isPlusReadingEnabled, limit, before, key,
      }),
      before === undefined && key === undefined && pickTagIds.length
        ? listNFTBookPicksByGenres({
          tagIds: pickTagIds,
          genres,
          isPlusReadingEnabled,
          limit,
          isEligible: (book) => toVisibleListingInfos([book], req, productType).length > 0,
        })
        : [],
    ]);
    const { books, nextKey } = mergeGenrePage(picks, bookInfos, limit);
    const list = toVisibleListingInfos(books, req, productType);
    sendBookListResponse(req, res, { list, nextKey });
  } catch (err) {
    next(err);
  }
});

router.get('/list/genre/counts', validateQuery(BookGenreCountQuerySchema), async (req: QueryRequest<BookGenreCountQuery>, res, next) => {
  try {
    const counts = await countNFTBookInfoByGenre({
      isPlusReadingEnabled: req.query.library === '1' || undefined,
    });
    res.set('Cache-Control', `public, max-age=${ONE_HOUR_IN_S}, s-maxage=${ONE_HOUR_IN_S}, stale-while-revalidate=${ONE_DAY_IN_S}, stale-if-error=${ONE_DAY_IN_S}`);
    sendValidatedJSON(res, BookGenreCountResponseSchema, { counts });
  } catch (err) {
    next(err);
  }
});

router.get('/list/moderated', jwtAuth('read:nftbook'), validateQuery(BookListModeratedQuerySchema), async (req: QueryRequest<BookListModeratedQuery>, res, next) => {
  try {
    const { chain, limit, key } = req.query;
    const { list: moderatedBookInfos, nextKey } = await listNftBookInfoByModeratorWallet(
      req.user.wallet,
      { chain, limit, key },
    );
    const list = moderatedBookInfos
      .filter((b) => !b.redirectClassId)
      .map((b) => {
        const {
          prices: docPrices = [],
          pendingNFTCount,
          pendingShipmentCount,
          id,
          ownerWallet,
          name,
          productType,
        } = b;
        const { stock, sold, prices } = filterNFTBookPricesInfo(docPrices, true);
        return {
          classId: id,
          prices,
          pendingNFTCount,
          pendingShipmentCount,
          stock,
          sold,
          ownerWallet,
          name,
          productType,
        };
      });
    sendValidatedJSON(res, BookListModeratedResponseSchema, { list, nextKey });
  } catch (err) {
    next(err);
  }
});

router.put('/:classId/cms/tags', airtableAutomationAuth, validateParams(BookClassIdParamsSchema), validateBody(BookCMSTagSyncBodySchema), async (req, res, next) => {
  try {
    const { classId } = req.params as Record<string, string>;
    const { tagIds } = req.body;
    await syncNFTBookCMSTagEntries(classId, tagIds);
    res.sendStatus(200);
  } catch (err) {
    next(err);
  }
});

router.post('/bulk/cms/tags', airtableAutomationAuth, validateBody(BookCMSTagBulkBodySchema), async (req, res, next) => {
  try {
    const { entries, replaceTagIds } = req.body;
    const result = await bulkSetNFTBookCMSTagOrder(entries, replaceTagIds);
    sendValidatedJSON(res, BookCMSTagBulkResponseSchema, result);
  } catch (err) {
    next(err);
  }
});

router.post('/cms/tags/:tagId', airtableAutomationAuth, validateParams(BookCMSTagIdParamsSchema), validateBody(BookCMSTagUpsertBodySchema), async (req, res, next) => {
  try {
    const { tagId } = req.params as Record<string, string>;
    await upsertNFTBookCMSTag(tagId, req.body);
    res.sendStatus(200);
  } catch (err) {
    next(err);
  }
});

router.get('/cms/tags', async (_, res, next) => {
  try {
    const tags = await listNFTBookCMSTags();
    res.set('Cache-Control', `public, max-age=60, s-maxage=60, stale-while-revalidate=${ONE_DAY_IN_S}, stale-if-error=${ONE_DAY_IN_S}`);
    sendValidatedJSON(res, BookCMSTagListResponseSchema, { list: tags });
  } catch (err) {
    next(err);
  }
});

router.get('/cms/tags/:tagId', validateParams(BookCMSTagIdParamsSchema), async (req, res, next) => {
  try {
    const { tagId } = req.params as Record<string, string>;
    const tag = await getNFTBookCMSTag(tagId);
    if (!tag) {
      res.status(404).send('TAG_NOT_FOUND');
      return;
    }
    res.set('Cache-Control', `public, max-age=60, s-maxage=60, stale-while-revalidate=${ONE_DAY_IN_S}, stale-if-error=${ONE_DAY_IN_S}`);
    sendValidatedJSON(res, BookCMSTagResponseSchema, tag);
  } catch (err) {
    next(err);
  }
});

router.get('/cms/list', validateQuery(BookCMSTagListQuerySchema), async (req: QueryRequest<BookCMSTagListQuery>, res, next) => {
  try {
    const {
      tag,
      library,
      offset,
      limit,
    } = req.query;
    const tagDoc = await getNFTBookCMSTag(tag);
    if (!tagDoc) throw new ValidationError('TAG_NOT_FOUND', 404);
    const books = await listNFTBookInfoByCMSTag(tag, {
      offset,
      limit,
      conditions: tagDoc.conditions,
    });
    const isLibraryOnly = library === '1';
    const list = books
      .filter((b) => (
        !b.redirectClassId
        && isBookVisibleToReaders(b)
        && (!isLibraryOnly || b.isPlusReadingEnabled)))
      .map((b) => filterNFTBookListingInfo(b, false));

    res.set('Cache-Control', `public, max-age=60, s-maxage=60, stale-while-revalidate=${ONE_DAY_IN_S}, stale-if-error=${ONE_DAY_IN_S}`);
    sendValidatedJSON(res, BookCMSTagBookListResponseSchema, {
      list,
      nextOffset: books.length < limit || offset + limit > BOOK_CMS_LIST_OFFSET_MAX
        ? null
        : offset + limit,
    });
  } catch (err) {
    next(err);
  }
});

router.get(['/:classId', '/class/:classId'], jwtOptionalAuth('read:nftbook'), validateParams(BookClassIdParamsSchema), async (req, res, next) => {
  try {
    const { classId } = req.params as Record<string, string>;
    let bookInfo;
    try {
      bookInfo = await getNftBookInfo(classId);
    } catch (err) {
      if ((err as Error).message !== 'CLASS_ID_NOT_FOUND') throw err;
    }
    if (!bookInfo) {
      res.status(404).send('BOOK_NOT_FOUND');
      return;
    }
    const {
      ownerWallet,
      moderatorWallets = [],
    } = bookInfo;
    const isAuthorized = checkIsAuthorized({ ownerWallet, moderatorWallets }, req);
    if (!isAuthorized && isBookWithheldFromReaders(bookInfo)) {
      res.status(404).send(BOOK_PENDING_REVIEW_ERROR);
      return;
    }
    const payload = filterNFTBookListingInfo(bookInfo, isAuthorized);
    sendValidatedJSON(res, BookInfoResponseSchema, payload);
  } catch (err) {
    next(err);
  }
});

router.get(['/:classId/price/:priceIndex', '/class/:classId/price/:priceIndex'], jwtOptionalAuth('read:nftbook'), validateParams(BookClassIdPriceIndexParamsSchema), async (req, res, next) => {
  try {
    const { classId, priceIndex: priceIndexString } = req.params as Record<string, string>;
    const priceIndex = Number(priceIndexString);
    const bookInfo = await getNftBookInfo(classId);
    const {
      prices = [],
      ownerWallet,
      moderatorWallets = [],
    } = bookInfo;
    const isAuthorized = checkIsAuthorized({ ownerWallet, moderatorWallets }, req);
    if (!isAuthorized && isBookWithheldFromReaders(bookInfo)) {
      res.status(404).send(BOOK_PENDING_REVIEW_ERROR);
      return;
    }
    const priceInfo = prices[priceIndex];
    if (!priceInfo) throw new ValidationError('PRICE_NOT_FOUND', 404);
    const { prices: [price] } = filterNFTBookPricesInfo([{
      ...priceInfo,
      index: priceIndex,
    }], isAuthorized);
    sendValidatedJSON(res, BookPriceInfoResponseSchema, {
      ownerWallet,
      ...price,
    });
  } catch (err) {
    next(err);
  }
});

router.post(['/:classId/price/:priceIndex', '/class/:classId/price/:priceIndex'], jwtAuth('write:nftbook'), validateParams(BookClassIdPriceIndexParamsSchema), validateBody(PriceMutationBodySchema), async (req, res, next) => {
  try {
    const { classId, priceIndex: priceIndexString } = req.params as Record<string, string>;
    const priceIndex = Number(priceIndexString);
    const { price } = req.body;

    const bookInfo = await getNftBookInfo(classId);
    const {
      ownerWallet,
      moderatorWallets = [],
      enableCustomMessagePage: docEnableCustomMessagePage,
      enableSignatureImage,
      signedMessageText,
    } = bookInfo;
    const isAuthorized = checkIsAuthorized({ ownerWallet, moderatorWallets }, req);
    if (!isAuthorized) throw new ValidationError('NOT_OWNER_OF_NFT_CLASS', 403);
    const {
      prices = [],
    } = bookInfo;
    if (priceIndex !== prices.length) {
      throw new ValidationError('INVALID_PRICE_INDEX', 400);
    }
    // Auto-deliver skips the stock check at payment, so a non-NFT product would oversell.
    if (isNonNFTProduct(bookInfo) && price.isAutoDeliver) {
      throw new ValidationError('NON_NFT_CANNOT_AUTO_DELIVER', 400);
    }
    const {
      stripeProductId,
      stripePriceId,
    } = await createStripeProductFromNFTBookPrice(classId, priceIndex, {
      bookInfo,
      price,
    });

    const newPrice: NFTBookPrice = {
      stripeProductId,
      stripePriceId,
      order: prices.length,
      sold: 0,
      ...formatPriceInfo(price),
    };
    prices.push(newPrice);

    const enableCustomMessagePage = docEnableCustomMessagePage
      || !!enableSignatureImage
      || !!signedMessageText
      || prices.some((p) => !p.isAutoDeliver);
    await updateNftBookInfo(
      classId,
      { prices, enableCustomMessagePage },
    );

    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'BookNFTPriceCreate',
      wallet: req.user.wallet,
      classId,
      priceIndex: prices.length - 1,
      priceInDecimal: price.priceInDecimal,
      amountUSD: price.priceInDecimal / 100,
      stock: price.stock,
      isAutoDeliver: price.isAutoDeliver,
    });

    sendValidatedJSON(res, PriceCreateResponseSchema, {
      index: prices.length - 1,
    });
  } catch (err) {
    next(err);
  }
});

router.put(['/:classId/price/:priceIndex', '/class/:classId/price/:priceIndex'], jwtAuth('write:nftbook'), validateParams(BookClassIdPriceIndexParamsSchema), validateBody(PriceMutationBodySchema), async (req, res, next) => {
  try {
    const { classId, priceIndex: priceIndexString } = req.params as Record<string, string>;
    const { price } = req.body;

    const priceIndex = Number(priceIndexString);
    const bookInfo = await getNftBookInfo(classId);
    const {
      prices = [],
      name,
      description,
      ownerWallet,
      moderatorWallets = [],
      enableCustomMessagePage: docEnableCustomMessagePage,
      enableSignatureImage,
      signedMessageText,
    } = bookInfo;
    const isAuthorized = checkIsAuthorized({ ownerWallet, moderatorWallets }, req);
    if (!isAuthorized) throw new ValidationError('NOT_OWNER_OF_NFT_CLASS', 403);
    const oldPriceInfo = prices[priceIndex];
    if (!oldPriceInfo) throw new ValidationError('PRICE_NOT_FOUND', 404);

    if (oldPriceInfo.isAutoDeliver && !price.isAutoDeliver) {
      throw new ValidationError('CANNOT_CHANGE_DELIVERY_METHOD_OF_AUTO_DELIVER_PRICE', 403);
    }
    if (isNonNFTProduct(bookInfo) && price.isAutoDeliver) {
      throw new ValidationError('NON_NFT_CANNOT_AUTO_DELIVER', 400);
    }

    const newPriceInfo = mergeNFTBookPriceUpdate(oldPriceInfo, price);

    if (oldPriceInfo.stripeProductId) {
      const stripe = getStripeClient();
      const metadata = getStripeProductMetadata(classId, priceIndex, bookInfo);
      await stripe.products.update(oldPriceInfo.stripeProductId, {
        name: [name, typeof newPriceInfo.name === 'object' ? getLocalizedTextWithFallback(newPriceInfo.name || {}, 'zh') : newPriceInfo.name].filter(Boolean).join(' - '),
        description: [typeof newPriceInfo.description === 'object' ? getLocalizedTextWithFallback(newPriceInfo.description || {}, 'zh') : newPriceInfo.description, description].filter(Boolean).join('\n'),
        metadata,
      });
      if (oldPriceInfo.stripePriceId) {
        const oldCurrencyOverride = oldPriceInfo.priceInDecimalByCurrency || {};
        const newCurrencyOverride = newPriceInfo.priceInDecimalByCurrency || {};
        const isCurrencyOverrideChanged = BOOK_PRICE_OVERRIDE_CURRENCIES.some(
          (currency) => oldCurrencyOverride[currency] !== newCurrencyOverride[currency],
        );
        if (
          oldPriceInfo.priceInDecimal !== newPriceInfo.priceInDecimal
          || isCurrencyOverrideChanged
        ) {
          const newStripePrice = await stripe.prices.create({
            product: oldPriceInfo.stripeProductId,
            currency: 'usd',
            unit_amount: price.priceInDecimal,
            currency_options: getStripeCurrencyOptionsFromNFTBookPrice(
              price.priceInDecimal,
              newPriceInfo.priceInDecimalByCurrency,
            ),
          });
          await stripe.products.update(
            oldPriceInfo.stripeProductId,
            { default_price: newStripePrice.id },
          );
          await stripe.prices.update(
            oldPriceInfo.stripePriceId,
            { active: false },
          );
          newPriceInfo.stripePriceId = newStripePrice.id;
        }
      }
    }

    prices[priceIndex] = newPriceInfo;
    const enableCustomMessagePage = docEnableCustomMessagePage
      || !!enableSignatureImage
      || !!signedMessageText
      || prices.some((p) => !p.isAutoDeliver);
    await updateNftBookInfo(
      classId,
      { prices, enableCustomMessagePage },
    );

    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'BookNFTPriceUpdate',
      wallet: req.user.wallet,
      classId,
      priceIndex,
      priceInDecimal: price.priceInDecimal,
      amountUSD: price.priceInDecimal / 100,
      stock: price.stock,
      isAutoDeliver: price.isAutoDeliver,
      stockChanged: price.stock !== oldPriceInfo.stock,
      priceChanged: price.priceInDecimal !== oldPriceInfo.priceInDecimal,
    });

    res.sendStatus(200);
  } catch (err) {
    next(err);
  }
});

router.put(['/:classId/price/:priceIndex/order', '/class/:classId/price/:priceIndex/order'], jwtAuth('write:nftbook'), validateParams(BookClassIdPriceIndexParamsSchema), validateBody(PriceReorderBodySchema), async (req, res, next) => {
  try {
    const { classId } = req.params as Record<string, string>;
    const bookInfo = await getNftBookInfo(classId);

    const priceIndex = Number(req.params.priceIndex);
    const {
      prices = [],
      ownerWallet,
      moderatorWallets = [],
    } = bookInfo;
    const priceInfo = prices[priceIndex];
    if (!priceInfo) throw new ValidationError('PRICE_NOT_FOUND', 404);

    const isAuthorized = checkIsAuthorized({ ownerWallet, moderatorWallets }, req);
    if (!isAuthorized) throw new ValidationError('NOT_OWNER_OF_NFT_CLASS', 403);

    const { order: newOrder } = req.body;
    if (newOrder >= prices.length) {
      throw new ValidationError('INVALID_NEW_PRICE_ORDER', 400);
    }
    const oldOrder = priceInfo.order;

    const reorderedPrices = prices.map((p) => {
      let { order = 0 } = p;
      if (order === oldOrder) {
        order = newOrder;
      } else if (order < (oldOrder ?? 0) && order >= newOrder) {
        order += 1;
      } else if (order > (oldOrder ?? 0) && order <= newOrder) {
        order -= 1;
      }
      return {
        ...p,
        order,
      };
    });

    await updateNftBookInfo(classId, { prices: reorderedPrices });

    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'BookNFTPriceReorder',
      wallet: req.user.wallet,
      classId,
      priceIndex,
      newOrder,
      totalPrices: prices.length,
    });

    res.sendStatus(200);
  } catch (err) {
    next(err);
  }
});

router.post('/class/:classId/refresh', jwtAuth('write:nftbook'), validateParams(BookClassIdParamsSchema), async (req, res, next) => {
  try {
    const { classId } = req.params as Record<string, string>;
    const bookInfo = await getNftBookInfo(classId);
    const {
      ownerWallet,
      moderatorWallets = [],
    } = bookInfo;
    const isAuthorized = checkIsAuthorized({ ownerWallet, moderatorWallets }, req);
    if (!isAuthorized) throw new ValidationError('NOT_OWNER_OF_NFT_CLASS', 403);
    await syncNFTBookInfoWithISCN(classId);

    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'BookNFTRefresh',
      wallet: req.user.wallet,
      classId,
    });

    res.sendStatus(200);
  } catch (err) {
    next(err);
  }
});

router.post(['/:classId/new', '/class/:classId/new'], jwtAuth('write:nftbook'), validateParams(BookClassIdParamsSchema), validateBody(NewListingBodySchema), async (req, res, next) => {
  try {
    const { classId } = req.params as Record<string, string>;
    const {
      successUrl,
      cancelUrl,
      prices,
      moderatorWallets = [],
      connectedWallets,
      mustClaimToView = false,
      hideDownload = false,
      hideAudio = false,
      isAudioPlusReadingOnly = false,
      hideUpsell = false,
      enableCustomMessagePage = false,
      tableOfContents,
      descriptionFull,
      isAdultOnly = false,
      isLikerLandArt,
      isPublicDomain,
      hasAIGeneratedContent,
      isPlusReadingEnabled = false,
      isPreviewEnabled = false,
      previewPercentage,
      restrictedTerritories,
      productType,
    } = req.body;

    if (productType === 'merch') {
      // eslint-disable-next-line no-use-before-define
      await createMerchListing(classId, req);
      sendValidatedJSON(res, NewListingResponseSchema, { classId });
      return;
    }

    let ownerWallet = '';

    // Bypass cache: a stale owner could let a prior owner pass the
    // authorization check below for up to 10 min after a transfer.
    const [classData, classOwner] = await Promise.all([
      getEVMNFTClassDataById(classId, { skipCache: true }),
      getEVMNFTClassOwner(classId, { skipCache: true }),
    ]);
    const metadata = classData;
    ownerWallet = classOwner;

    const isAuthorized = checkIsAuthorized({ ownerWallet, moderatorWallets: [] }, req);
    if (!isAuthorized) throw new ValidationError('NOT_OWNER_OF_NFT_CLASS', 403);

    let autoDeliverTotalStock = 0;
    let manualDeliverTotalStock = 0;
    for (const p of prices) {
      if (p.isAutoDeliver) autoDeliverTotalStock += p.stock;
      else manualDeliverTotalStock += p.stock;
    }

    if (connectedWallets) await validateConnectedWallets(connectedWallets);
    const {
      inLanguage,
      datePublished,
      name,
      alternativeHeadline,
      description,
      descriptionFull: iscnDescriptionFull,
      keywords: keywordString = '',
      thumbnailUrl,
      author,
      publisher: iscnPublisher,
      usageInfo,
      isbn,
      image,
      genre,
      hasPart,
    } = metadata;
    const keywords = Array.isArray(keywordString) ? keywordString : keywordString.split(',').map((k: string) => k.trim()).filter((k: string) => !!k);

    const {
      isAutoApproved,
      review,
      // The stored flag, not the request's: the AI review may have force-set it.
      isAdultOnly: effectiveIsAdultOnly,
    } = await newNftBookInfo(classId, {
      iscnIdPrefix: metadata.iscnIdPrefix,
      ownerWallet,
      successUrl,
      cancelUrl,
      prices,
      moderatorWallets,
      connectedWallets,
      mustClaimToView,
      enableCustomMessagePage,
      tableOfContents,
      // descriptionFull is listing-owned now; fall back to on-chain metadata
      // for legacy classes that still carry it.
      descriptionFull: descriptionFull ?? iscnDescriptionFull,
      hideDownload,
      hideAudio,
      isAudioPlusReadingOnly,
      hideUpsell,
      isAdultOnly,
      isLikerLandArt,
      isPublicDomain,
      hasAIGeneratedContent,
      isPlusReadingEnabled,
      isPreviewEnabled,
      previewPercentage,
      restrictedTerritories,

      // From ISCN content metadata
      inLanguage,
      datePublished,
      name,
      alternativeHeadline,
      description,
      hasPart,
      keywords,
      thumbnailUrl,
      author,
      publisher: iscnPublisher,
      usageInfo,
      isbn,
      image,
      genre,
    });

    const { potentialAction, contentFingerprints } = metadata as any;
    const targets = potentialAction?.target || [];
    const fileRecords = (await Promise.all(targets.map(async (t) => {
      const originalUrl = t.url || '';
      let url = originalUrl;
      if (originalUrl) {
        try {
          const parsed = new URL(originalUrl);
          if (
            parsed.protocol === 'https:'
            && parsed.hostname === API_HOSTNAME
            && parsed.pathname.startsWith('/arweave/v2/link/')
          ) {
            const txHash = parsed.pathname.split('/arweave/v2/link/')[1];
            if (txHash) {
              const docAccessToken = await getArweaveTxAccessToken(txHash);
              if (docAccessToken) {
                parsed.searchParams.set('token', docAccessToken);
                url = parsed.toString();
              }
            }
          }
        } catch {
          // non-URL value, fall through
        }
      }
      if (url.startsWith('ar://')) {
        url = url.replace('ar://', `${ARWEAVE_GATEWAY}/`);
      }
      return {
        url,
        name: t.name,
        contentType: t.contentType,
        isEncrypted: !!t.encodingType,
      };
    }))).filter((r) => r.url);

    const className = metadata?.name || classId;
    await Promise.all([
      sendNFTBookListingEmail({ classId, bookName: className }),
      sendNFTBookNewListingSlackNotification({
        wallet: ownerWallet,
        classId,
        className,
        prices,
        isAutoApproved,
        isAdultOnly: effectiveIsAdultOnly,
        fileRecords,
        contentFingerprints,
        aiReview: review,
      }),
      createAirtablePublicationRecord({
        id: classId,
        timestamp: new Date(),
        name: className,
        alternativeHeadline,
        description: metadata?.description || '',
        iscnIdPrefix: metadata.iscnIdPrefix,
        iscnObject: null,
        iscnContentMetadata: metadata,
        metadata,
        ownerWallet,
        type: metadata?.data?.metadata?.nft_meta_collection_id,
        minPrice: prices.reduce((min, p) => Math.min(min, p.priceInDecimal), Infinity) / 100,
        maxPrice: prices.reduce((max, p) => Math.max(max, p.priceInDecimal), 0) / 100,
        priceRangeByCurrency: getBookPriceRangeByCurrency(prices),
        imageURL: image,
        language: inLanguage,
        keywords,
        author: getAuthorNameFromMetadata(author),
        publisher: getPublisherNameFromMetadata(iscnPublisher),
        usageInfo,
        isbn,
        genre,
        datePublished,
        isDRMFree: !hideDownload,
        isHidden: false, // Don't hide new listing until hidden
        isAdultOnly: effectiveIsAdultOnly,
        isPlusReadingEnabled: isBookInLibrary({ isPlusReadingEnabled, prices }),
      }),
    ]);

    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'BookNFTListingCreate',
      wallet: ownerWallet,
      classId,
      mustClaimToView,
      hideDownload,
      hideAudio,
      isAudioPlusReadingOnly,
      hideUpsell,
      enableCustomMessagePage,
      isAdultOnly,
      isPlusReadingEnabled,
      totalPrices: prices.length,
      autoDeliverTotalStock,
      manualDeliverTotalStock,
    });

    try {
      await triggerNFTIndexerUpdate();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`Failed to trigger NFT indexer update for class ${classId}:`, err);
    }

    // Pre-warm the shared ebook cache bucket (read by the ebook-cors service)
    // with the listing's files. Fire-and-forget: must not block the response.
    cacheBookFilesFromNFTClassMetadata(classId, metadata).catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`Failed to cache book files for class ${classId}:`, err);
    });

    sendValidatedJSON(res, NewListingResponseSchema, {
      classId,
    });
  } catch (err) {
    next(err);
  }
});

// Merch has no chain class, so nothing on chain names an owner: the caller
// must be a configured store wallet, and every chain side effect is skipped.
async function createMerchListing(classId: string, req: Request) {
  const {
    successUrl,
    cancelUrl,
    prices,
    moderatorWallets = [],
    connectedWallets,
    descriptionFull,
    availableTerritories,
    maxQuantityPerOrder,
    isApprovedForSale,
    name,
    description,
    thumbnailUrl,
    image,
    nameByLocale,
    descriptionByLocale,
    descriptionFullByLocale,
    promotionalImages,
    restrictedTerritories,
  } = req.body;
  // EVM casing is an EIP-55 checksum, not identity, so compare lowercased. The
  // session's own casing is kept as owner: checkIsAuthorized matches it exactly.
  const merchOwnerWallets = (NFT_BOOK_MERCH_OWNER_WALLETS || [] as string[])
    .map((w: string) => w.toLowerCase());
  const ownerWallet = [req.user?.evmWallet, req.user?.wallet]
    .find((w) => w && merchOwnerWallets.includes(w.toLowerCase()));
  if (!ownerWallet) throw new ValidationError('NOT_MERCH_OWNER_WALLET', 403);
  // The SKU is interpolated into storefront and email URLs, so keep it URL-safe.
  if (!/^[A-Za-z0-9_-]+$/.test(classId)) throw new ValidationError('INVALID_MERCH_ID', 400);
  if (!name) throw new ValidationError('MERCH_NAME_REQUIRED', 400);
  // Stripe's `allowed_countries` needs an explicit list; there is no "anywhere".
  if (!availableTerritories?.length) {
    throw new ValidationError('MERCH_TERRITORIES_REQUIRED', 400);
  }
  if (connectedWallets) await validateConnectedWallets(connectedWallets);
  // Merch is always fulfilled by hand; auto-deliver would try to mint.
  const merchPrices = prices.map((p: NFTBookPrice) => ({ ...p, isAutoDeliver: false }));

  const { isAutoApproved } = await newNftBookInfo(classId, {
    ownerWallet,
    successUrl,
    cancelUrl,
    prices: merchPrices,
    moderatorWallets,
    connectedWallets,
    descriptionFull,
    // Book-only reader features; `hideDownload` also keeps the DRM-free badge off.
    mustClaimToView: false,
    hideDownload: true,
    hideAudio: true,
    isPlusReadingEnabled: false,
    isPreviewEnabled: false,
    productType: 'merch',
    availableTerritories,
    maxQuantityPerOrder,
    isApprovedForSale,
    name,
    description,
    thumbnailUrl,
    image,
    nameByLocale,
    descriptionByLocale,
    descriptionFullByLocale,
    promotionalImages,
    restrictedTerritories,
  });

  await sendNFTBookNewListingSlackNotification({
    wallet: ownerWallet,
    classId,
    className: name,
    prices: merchPrices,
    isAutoApproved,
    isAdultOnly: false,
  });

  publisher.publish(PUBSUB_TOPIC_MISC, req, {
    logType: 'BookNFTListingCreate',
    wallet: ownerWallet,
    classId,
    productType: 'merch',
    totalPrices: merchPrices.length,
    manualDeliverTotalStock: merchPrices.reduce((sum, p) => sum + p.stock, 0),
  });
}

router.post(['/:classId/settings', '/class/:classId/settings'], jwtAuth('write:nftbook'), validateParams(BookClassIdParamsSchema), validateBody(ListingSettingsBodySchema), async (req, res, next) => {
  try {
    const { classId } = req.params as Record<string, string>;
    const {
      moderatorWallets,
      connectedWallets,
      mustClaimToView,
      hideDownload,
      hideAudio,
      isAudioPlusReadingOnly,
      hideUpsell,
      enableCustomMessagePage,
      tableOfContents,
      descriptionFull,
      isAdultOnly,
      isLikerLandArt,
      isPublicDomain,
      hasAIGeneratedContent,
      isPlusReadingEnabled,
      isPreviewEnabled,
      previewPercentage,
      nameByLocale,
      descriptionByLocale,
      descriptionFullByLocale,
      name,
      description,
      thumbnailUrl,
      image,
      promotionalImages,
      maxQuantityPerOrder,
      restrictedTerritories,
      genre,
      keywords,
    } = req.body;
    const merchFields = {
      name, description, thumbnailUrl, image, promotionalImages, maxQuantityPerOrder,
    };
    const bookInfo = await getNftBookInfo(classId);
    const {
      ownerWallet,
      moderatorWallets: existingModeratorWallets = [],
    } = bookInfo;
    const isAuthorized = checkIsAuthorized(
      { ownerWallet, moderatorWallets: existingModeratorWallets },
      req,
    );
    if (!isAuthorized) throw new ValidationError('NOT_OWNER_OF_NFT_CLASS', 403);
    // A book keeps these on chain, where the ISCN sync would overwrite whatever is set here.
    if (!isNonNFTProduct(bookInfo) && Object.values(merchFields).some((v) => v !== undefined)) {
      throw new ValidationError('MERCH_ONLY_FIELDS', 400);
    }
    // A non-NFT product has no chain metadata for the owner to sign these into.
    if (isNonNFTProduct(bookInfo) && (genre !== undefined || keywords !== undefined)) {
      throw new ValidationError('BOOK_ONLY_FIELDS', 400);
    }
    if (connectedWallets) await validateConnectedWallets(connectedWallets);
    const {
      restrictedTerritories: restrictedTerritoriesUpdate,
    } = await updateNftBookInfo(classId, {
      moderatorWallets,
      connectedWallets,
      mustClaimToView,
      hideDownload,
      hideAudio,
      isAudioPlusReadingOnly,
      hideUpsell,
      enableCustomMessagePage,
      tableOfContents,
      descriptionFull,
      isAdultOnly,
      isLikerLandArt,
      isPublicDomain,
      hasAIGeneratedContent,
      isPlusReadingEnabled,
      isPreviewEnabled,
      previewPercentage,
      nameByLocale,
      descriptionByLocale,
      descriptionFullByLocale,
      restrictedTerritories,
      genre,
      keywords,
      ...merchFields,
    }, { expectedOwnerWallet: ownerWallet });

    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'BookNFTListingUpdate',
      wallet: ownerWallet,
      classId,
      mustClaimToView,
      hideDownload,
      hideAudio,
      isAudioPlusReadingOnly,
      hideUpsell,
      enableCustomMessagePage,
      isAdultOnly,
      isLikerLandArt,
      isPublicDomain,
      hasAIGeneratedContent,
      isPlusReadingEnabled,
      restrictedTerritories: restrictedTerritoriesUpdate,
      moderatorWalletCount: moderatorWallets ? moderatorWallets.length : 0,
      connectedWalletCount: connectedWallets ? connectedWallets.length : 0,
    });

    if (genre !== undefined || keywords !== undefined) {
      publisher.publish(PUBSUB_TOPIC_MISC, req, {
        logType: 'BookNFTListingPendingMetadataUpdate',
        wallet: req.user.wallet,
        ownerWallet,
        classId,
        genre,
        keywords,
      });
    }

    sendValidatedJSON(res, ListingSettingsResponseSchema, {
      classId,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:classId/ownership', jwtAuth('write:nftbook'), validateParams(BookClassIdParamsSchema), validateBody(OwnershipTransferBodySchema), async (req, res, next) => {
  try {
    const { classId } = req.params as Record<string, string>;
    const { newOwnerWallet, txHash } = req.body;
    const { fromWallet, toWallet } = await transferNFTBookOwnership(
      classId,
      { newOwnerWallet, txHash },
      req,
    );

    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'BookNFTOwnershipTransfer',
      wallet: fromWallet,
      newOwnerWallet: toWallet,
      classId,
      txHash,
    });

    sendValidatedJSON(res, OwnershipTransferResponseSchema, {
      classId,
      ownerWallet: toWallet,
    });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/:classId/image/upload',
  jwtAuth('write:nftbook'),
  validateParams(BookClassIdParamsSchema),
  pngUpload.fields([
    { name: 'signImage', maxCount: 1 },
    { name: 'memoImage', maxCount: 1 },
  ]),
  validateBody(ImageUploadBodySchema),
  async (req, res, next) => {
    try {
      const { classId } = req.params as Record<string, string>;
      const bookInfo = await getNftBookInfo(classId);
      const {
        ownerWallet,
        moderatorWallets = [],
      } = bookInfo;
      const isAuthorized = checkIsAuthorized({ ownerWallet, moderatorWallets }, req);
      if (!isAuthorized) throw new ValidationError('NOT_OWNER_OF_NFT_CLASS', 403);
      const signedMessageText = req.body.signedMessageText || '';
      const files = req.files as unknown as { [fieldname: string]: any[] };
      const signFile = files?.signImage?.[0];
      const memoFile = files?.memoImage?.[0];

      if (!signFile && !memoFile) {
        throw new ValidationError('NO_IMAGE_PROVIDED', 400);
      }

      let enableSignatureImage = false;
      let signedTextToSave = '';

      const [signResult, memoResult] = await Promise.all([
        signFile
          ? uploadImageBufferToCache({
            buffer: signFile.buffer,
            path: `${classId}/sign.png`,
          })
          : Promise.resolve(false),
        memoFile
          ? uploadImageBufferToCache({
            buffer: memoFile.buffer,
            path: `${classId}/memo.png`,
          })
          : Promise.resolve(false),
      ]);

      if (signResult) enableSignatureImage = true;
      if (memoResult && signedMessageText) {
        signedTextToSave = signedMessageText;
      }

      await updateNftBookInfo(classId, {
        enableSignatureImage,
        signedMessageText: signedTextToSave,
        enableCustomMessagePage: enableSignatureImage || !!signedMessageText,
      });

      publisher.publish(PUBSUB_TOPIC_MISC, req, {
        logType: 'BookNFTImageUpload',
        wallet: req.user.wallet,
        classId,
        enableSignatureImage,
        hasSignedMessageText: !!signedTextToSave,
        signImageUploaded: !!signResult,
        memoImageUploaded: !!memoResult,
      });

      sendValidatedJSON(res, ImageUploadResponseSchema, {
        enableSignatureImage,
        signedMessageText: signedTextToSave,
      });
    } catch (err) {
      next(err);
    }
  },
);

export default router;
