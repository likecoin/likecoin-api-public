// eslint-disable-next-line import/no-extraneous-dependencies
import type { Request } from 'express';
import type { Query } from 'firebase-admin/firestore';
import { ValidationError } from '../../../ValidationError';
import {
  FieldPath,
  FieldValue,
  Timestamp,
  db,
  likeNFTBookCollection,
} from '../../../firebase';
import { LIKER_NFT_BOOK_GLOBAL_READONLY_MODERATOR_ADDRESSES } from '../../../../../config/config';
import {
  NFT_BOOK_TEXT_DEFAULT_LOCALE,
  NFT_BOOK_TEXT_LOCALES,
  NFT_BOOKSTORE_HOSTNAME,
} from '../../../../constant';
import {
  getNFTClassDataById as getEVMNftClassDataById,
  isEVMClassId,
  triggerNFTIndexerUpdate,
} from '../../../evm/nft';
import {
  getNFTClassDataById as getLikeNFTClassDataById,
} from '../../../cosmos/nft';
import { getStripeClient } from '../../../stripe';
import { parseImageURLFromMetadata } from '../metadata';
import { getBook3NFTClassPageURL } from '../../../liker-land';
import { updateAirtablePublicationRecord } from '../../../airtable';
import { isBookInLibrary } from '../../../ValidationHelper';
import { checkIsTrustedPublisher } from './user';
import { BOOK_LIST_CHAIN } from './adminList';
import { cacheBookFilesFromNFTClassMetadata } from './cache';
import { chunkISBNLookupCandidates } from './isbn';
import { updateListingWithChainMetadata } from './manualMetadata';
import { PENDING_METADATA_FIELDS, updateListingWithPendingMetadata } from './pendingMetadata';
import {
  getListingFlagOverridesForReviewAction,
  reviewBookListingContent,
} from './complianceReview';
import {
  expandRestrictedTerritories,
  getPublisherRestrictedTerritoriesUpdate,
} from './restrictedTerritories';
import type {
  BookContributor,
  BookLocalizedCopy,
  BookProductType,
  BookSignatureImage,
  NFTBookListingInfo,
  NFTBookPrice,
} from '../../../../types/book';
import type { BookListPaginationQuery, BookPopularListQuery } from './schemas';
import { getBookPriceRangeByCurrency, getStripeCurrencyOptionsFromNFTBookPrice } from '../../../pricing';

export function getNameFromMetadata(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value && typeof value === 'object') {
    const valueObj = value as Record<string, unknown>;
    if (typeof valueObj.name === 'string') {
      return valueObj.name;
    }
  }
  return '';
}

export function getAuthorNameFromMetadata(author: unknown): string {
  return getNameFromMetadata(author);
}

export function getPublisherNameFromMetadata(publisher: unknown): string {
  return getNameFromMetadata(publisher);
}

export function getStripeProductMetadata(
  classId: string,
  priceIndex: number,
  bookInfo: NFTBookListingInfo,
): Record<string, string> {
  return {
    classId,
    priceIndex: priceIndex.toString(),
    author: getAuthorNameFromMetadata(bookInfo.author),
    publisher: getPublisherNameFromMetadata(bookInfo.publisher),
    inLanguage: bookInfo.inLanguage || '',
    keywords: bookInfo.keywords ? bookInfo.keywords.join(', ') : '',
    usageInfo: bookInfo.usageInfo || '',
  };
}

export interface NFTClassDataHasPart {
  '@type'?: string;
  isAccessibleForFree?: boolean;
  text?: string;
}

export interface NFTClassData {
  '@type'?: string;
  name?: string;
  description?: string;
  descriptionFull?: string;
  alternativeHeadline?: string;
  url?: string;
  uri?: string;
  uriHash?: string;
  iscnIdPrefix?: string;
  // Metadata fields
  image?: string;
  inLanguage?: string;
  datePublished?: string;
  keywords?: string | string[];
  author?: BookContributor;
  publisher?: BookContributor;
  usageInfo?: string;
  isbn?: string;
  thumbnailUrl?: string;
  genre?: string;
  contentFingerprints?: string[];
  sameAs?: string[];
  potentialAction?: { '@type'?: string; target?: unknown[] };
  hasPart?: NFTClassDataHasPart | NFTClassDataHasPart[];
  recordNotes?: string;
  // Allow other metadata fields
  [key: string]: unknown;
}

export function getPreviewContentFromHasPart(
  hasPart?: NFTClassData['hasPart'],
): string | undefined {
  if (!hasPart) return undefined;
  const parts = Array.isArray(hasPart) ? hasPart : [hasPart];
  const previewPart = parts.find(
    (p) => p.isAccessibleForFree === true && !!p.text,
  );
  return previewPart?.text;
}

export async function getNFTClassDataById(
  classId: string,
  { skipCache = false }: { skipCache?: boolean } = {},
): Promise<NFTClassData | null> {
  if (isEVMClassId(classId)) {
    try {
      return (await getEVMNftClassDataById(classId, { skipCache })) as NFTClassData;
    } catch (error) {
      return null;
    }
  }
  const data = await getLikeNFTClassDataById(classId);
  if (!data) return null;
  const {
    name,
    description,
    uri,
    uriHash,
    data: { metadata = {}, parent } = {},
  } = data;
  return {
    name,
    description,
    uri,
    uriHash,
    ...metadata,
    iscnIdPrefix: parent?.iscnIdPrefix,
  } as NFTClassData;
}

export function getBookProductType(
  listing: Pick<NFTBookListingInfo, 'productType'>,
): BookProductType {
  return listing.productType || 'book';
}

// A non-NFT product has no chain class: every chain read, mint, ISCN sync, claim
// and book-only feed must branch on this.
export function isNonNFTProduct(listing: Pick<NFTBookListingInfo, 'productType'>): boolean {
  return getBookProductType(listing) !== 'book';
}

// Physical merch: needs an address, a despatch queue and `/ship` to complete.
export function isShippedProduct(listing: Pick<NFTBookListingInfo, 'productType'>): boolean {
  return getBookProductType(listing) === 'merch';
}

// In memory on purpose: Firestore `!=` drops every doc missing the field (all
// existing books) and would force an ordering on it, breaking the feed sorts.
export function matchesProductTypeFilter(
  listing: Pick<NFTBookListingInfo, 'productType'>,
  filter: BookListPaginationQuery['productType'],
): boolean {
  return filter === 'all' || getBookProductType(listing) === filter;
}

export function checkIsAuthorized({
  ownerWallet,
  moderatorWallets = [],
} : {
  ownerWallet: string;
  moderatorWallets?: string[];
}, req: Pick<Request, 'user'>): boolean {
  if (!req.user) return false;
  const {
    wallet,
    likeWallet,
    evmWallet,
  } = req.user;
  return [wallet, likeWallet, evmWallet]
    .some((w) => w && (w === ownerWallet || moderatorWallets.includes(w)));
}

export function getLocalizedTextWithFallback(
  field: string | Record<string, string>,
  locale: string,
): string {
  if (typeof field === 'string') {
    return field;
  }
  return field[locale] || field[NFT_BOOK_TEXT_DEFAULT_LOCALE] || '';
}

export function formatPriceInfo(price: NFTBookPrice): NFTBookPrice {
  const {
    name: nameInput,
    description: descriptionInput,
    priceInDecimal,
    priceInDecimalByCurrency,
    isAllowCustomPrice = false,
    stock,
    isAutoDeliver = false,
    isUnlisted = false,
    autoMemo = '',
    plusPriceInDecimal,
    plusPriceInDecimalByCurrency,
  } = price;
  const name: Record<string, string> = {};
  const description: Record<string, string> = {};
  NFT_BOOK_TEXT_LOCALES.forEach((locale) => {
    if (nameInput) name[locale] = nameInput[locale];
    if (descriptionInput) description[locale] = descriptionInput[locale];
  });
  const formatted: NFTBookPrice = {
    name,
    description,
    priceInDecimal,
    isAllowCustomPrice,
    stock,
    isAutoDeliver,
    isUnlisted,
    autoMemo,
  };
  if (priceInDecimalByCurrency) formatted.priceInDecimalByCurrency = priceInDecimalByCurrency;
  // Null (a clear request) is left out too; the edition PUT deletes the field.
  if (typeof plusPriceInDecimal === 'number') formatted.plusPriceInDecimal = plusPriceInDecimal;
  if (plusPriceInDecimalByCurrency) {
    formatted.plusPriceInDecimalByCurrency = plusPriceInDecimalByCurrency;
  }
  return formatted;
}

// Merged over the stored price so fields the body cannot carry survive. An
// omitted list-price override clears it, but an omitted member price is kept
// (only null clears it), so a client unaware of it cannot wipe it.
export function mergeNFTBookPriceUpdate(
  oldPriceInfo: NFTBookPrice,
  price: Omit<NFTBookPrice, 'plusPriceInDecimal' | 'plusPriceInDecimalByCurrency'> & {
    plusPriceInDecimal?: number | null;
    plusPriceInDecimalByCurrency?: NFTBookPrice['plusPriceInDecimalByCurrency'] | null;
  },
): NFTBookPrice {
  const newPriceInfo = {
    ...oldPriceInfo,
    ...formatPriceInfo(price as NFTBookPrice),
  };
  if (!price.priceInDecimalByCurrency) {
    delete newPriceInfo.priceInDecimalByCurrency;
  }
  if (price.plusPriceInDecimal === null) delete newPriceInfo.plusPriceInDecimal;
  if (price.plusPriceInDecimalByCurrency === null) {
    delete newPriceInfo.plusPriceInDecimalByCurrency;
  }
  return newPriceInfo;
}

// Cheapest customer-visible (non-unlisted) priceInDecimal across a book's prices,
// or undefined when there is no listed price.
// Denormalized onto the book doc so free books (== 0) can be queried directly.
export function getMinListedPriceInDecimal(prices: NFTBookPrice[] = []) {
  // Number.isFinite rejects NaN and ±Infinity;
  // `typeof === 'number'` lets NaN through and would poison the reducer.
  const listed = prices.filter(
    (p) => !p.isUnlisted && Number.isFinite(p.priceInDecimal),
  );
  if (!listed.length) return undefined;
  return listed.reduce((min, p) => Math.min(min, p.priceInDecimal), Infinity);
}

export async function createStripeProductFromNFTBookPrice(classId: string, priceIndex: number, {
  bookInfo,
  price,
}: {
  bookInfo: NFTBookListingInfo;
  price: NFTBookPrice;
}) {
  const {
    name,
    description,
    image,
  } = bookInfo;
  const images: string[] = [];
  if (image) images.push(parseImageURLFromMetadata(image));
  // if (thumbnailUrl) images.push(parseImageURLFromMetadata(thumbnailUrl));
  const metadata = getStripeProductMetadata(classId, priceIndex, bookInfo);
  const stripeProduct = await getStripeClient().products.create({
    name: [name, getLocalizedTextWithFallback(price.name || '', 'zh')].filter(Boolean).join(' - '),
    description: [getLocalizedTextWithFallback(price.description || '', 'zh'), description].filter(Boolean).join('\n') || undefined,
    id: `${classId}-${priceIndex}`,
    images,
    default_price_data: {
      currency: 'usd',
      unit_amount: price.priceInDecimal,
      currency_options: getStripeCurrencyOptionsFromNFTBookPrice(
        price.priceInDecimal,
        price.priceInDecimalByCurrency,
      ),
    },
    url: getBook3NFTClassPageURL({ classId, priceIndex }),
    metadata,
  });
  return {
    stripeProductId: stripeProduct.id,
    stripePriceId: stripeProduct.default_price as string,
  };
}

export async function newNftBookInfo(
  classId,
  data,
) {
  const doc = await likeNFTBookCollection.doc(classId).get();
  if (doc.exists) throw new ValidationError('CLASS_ID_ALREADY_EXISTS', 409);
  const {
    prices,
    ownerWallet,
    successUrl,
    cancelUrl,
    moderatorWallets,
    connectedWallets,
    mustClaimToView,
    hideDownload,
    hideAudio,
    isAudioPlusReadingOnly,
    hideUpsell,
    enableCustomMessagePage,
    enableSignatureImage,
    signedMessageText,
    tableOfContents,

    inLanguage,
    datePublished,
    name,
    alternativeHeadline,
    description,
    descriptionFull,
    keywords,
    thumbnailUrl,
    author,
    publisher,
    usageInfo,
    isbn,
    genre,
    hasPart,

    image,
    isAdultOnly,
    isLikerLandArt,
    isPublicDomain,
    hasAIGeneratedContent,
    isPlusReadingEnabled,
    isPreviewEnabled,
    previewPercentage,
    restrictedTerritories,

    productType,
    availableTerritories,
    maxQuantityPerOrder,
    isApprovedForSale = true,
    nameByLocale,
    descriptionByLocale,
    descriptionFullByLocale,
    promotionalImages,
  } = data;
  const previewContent = getPreviewContentFromHasPart(hasPart);
  const isNonNFT = isNonNFTProduct({ productType });

  // The AI review runs concurrently so its latency hides behind the Stripe
  // product creation round-trips.
  const [stripeProducts, isTrustedPublisher, review] = await Promise.all([
    Promise.all(prices
      .map((p, index) => createStripeProductFromNFTBookPrice(classId, index, {
        bookInfo: data,
        price: p,
      }))),
    checkIsTrustedPublisher(ownerWallet),
    // The review is a book-content check; on a staff-created SKU it could only
    // force book restrictions onto hardware.
    isNonNFT ? { status: 'skipped' as const } : reviewBookListingContent({
      name, author, publisher, inLanguage, keywords, description,
    }),
  ]);
  const newPrices = prices.map((p, order) => ({
    order,
    sold: 0,
    ...stripeProducts[order],
    ...formatPriceInfo(p),
  }));

  const timestamp = FieldValue.serverTimestamp();
  const payload: NFTBookListingInfo = {
    classId,
    pendingNFTCount: 0,
    prices: newPrices,
    ownerWallet,
    timestamp: timestamp as any,
    // Non-NFT SKUs have no chain class; file them under the storefront chain.
    chain: isNonNFT || isEVMClassId(classId) ? BOOK_LIST_CHAIN : 'like',
    // Default new listings to on-shelf: sellable and indexed, but not promoted.
    // Ads are auto-approved only for trusted publishers (never for adult content);
    // everyone else stays `pending` until an admin grants ads via `/book approve`.
    isApprovedForSale: isNonNFT ? isApprovedForSale : true,
    isApprovedForIndexing: true,
    // Non-NFT products stay out of the ad catalog feeds regardless of publisher trust.
    isApprovedForAds: (isAdultOnly || isNonNFT ? false : isTrustedPublisher),
    approvalStatus: isTrustedPublisher ? 'approved' : 'pending',
    isPendingReview: false,
    // Seed the ranking sort keys: Firestore drops documents missing an `orderBy` field,
    // so an unseeded book would never surface in those listings at all.
    plusReadingTotalMs: 0,
    plusReadingScore: 0,
    salesScore: 0,
  };
  const minPriceInDecimal = getMinListedPriceInDecimal(newPrices);
  if (minPriceInDecimal !== undefined) payload.minPriceInDecimal = minPriceInDecimal;
  if (isNonNFT) {
    payload.productType = productType;
    if (isShippedProduct({ productType })) payload.pendingShipmentCount = 0;
    if (availableTerritories) payload.availableTerritories = availableTerritories;
    if (maxQuantityPerOrder) payload.maxQuantityPerOrder = maxQuantityPerOrder;
  }
  if (image) payload.image = image;
  if (promotionalImages) payload.promotionalImages = promotionalImages;
  if (inLanguage) payload.inLanguage = inLanguage;
  // Chain JSON is untrusted, and a non-string would fail the listing response schema.
  if (typeof datePublished === 'string' && datePublished) payload.datePublished = datePublished;
  if (name) payload.name = name;
  if (typeof alternativeHeadline === 'string' && alternativeHeadline) {
    payload.alternativeHeadline = alternativeHeadline;
  }
  if (description) payload.description = description;
  if (descriptionFull) payload.descriptionFull = descriptionFull;
  if (nameByLocale) payload.nameByLocale = nameByLocale;
  if (descriptionByLocale) payload.descriptionByLocale = descriptionByLocale;
  if (descriptionFullByLocale) payload.descriptionFullByLocale = descriptionFullByLocale;
  if (previewContent) payload.previewContent = previewContent;
  if (keywords) payload.keywords = keywords;
  if (thumbnailUrl) payload.thumbnailUrl = thumbnailUrl;
  if (author) payload.author = author;
  if (publisher) payload.publisher = publisher;
  if (usageInfo) payload.usageInfo = usageInfo;
  if (isbn) payload.isbn = isbn;
  if (genre) payload.genre = genre;
  if (successUrl) payload.successUrl = successUrl;
  if (cancelUrl) payload.cancelUrl = cancelUrl;
  if (moderatorWallets) payload.moderatorWallets = moderatorWallets;
  if (connectedWallets) payload.connectedWallets = connectedWallets;
  if (mustClaimToView !== undefined) payload.mustClaimToView = mustClaimToView;
  if (hideDownload !== undefined) payload.hideDownload = hideDownload;
  if (hideAudio !== undefined) payload.hideAudio = hideAudio;
  if (isAudioPlusReadingOnly !== undefined) payload.isAudioPlusReadingOnly = isAudioPlusReadingOnly;
  if (hideUpsell !== undefined) payload.hideUpsell = hideUpsell;
  if (enableCustomMessagePage !== undefined) {
    payload.enableCustomMessagePage = enableCustomMessagePage;
  }
  if (enableSignatureImage !== undefined) payload.enableSignatureImage = enableSignatureImage;
  if (signedMessageText !== undefined) payload.signedMessageText = signedMessageText;
  if (tableOfContents) payload.tableOfContents = tableOfContents;
  if (isAdultOnly !== undefined) payload.isAdultOnly = isAdultOnly;
  if (isLikerLandArt) payload.isLikerLandArt = true;
  if (isPublicDomain !== undefined) payload.isPublicDomain = isPublicDomain;
  if (hasAIGeneratedContent !== undefined) payload.hasAIGeneratedContent = hasAIGeneratedContent;
  if (isPlusReadingEnabled !== undefined) payload.isPlusReadingEnabled = isPlusReadingEnabled;
  if (isPreviewEnabled !== undefined) payload.isPreviewEnabled = isPreviewEnabled;
  if (previewPercentage !== undefined) payload.previewPercentage = previewPercentage;
  if (restrictedTerritories?.length) {
    payload.restrictedTerritories = restrictedTerritories;
    payload.restrictedTerritoriesSetBy = 'publisher';
  }
  // Verdict overrides go last so they win over the defaults above and over
  // author-supplied fields (notably isAdultOnly). Restrict-only by design.
  if (review.status === 'completed') {
    const overrides = getListingFlagOverridesForReviewAction(review.verdict.action);
    // A review geoblock adds to the publisher's territories instead of lifting them.
    if (overrides.restrictedTerritories && payload.restrictedTerritories) {
      overrides.restrictedTerritories = expandRestrictedTerritories([
        ...payload.restrictedTerritories,
        ...overrides.restrictedTerritories,
      ]);
    }
    Object.assign(payload, overrides);
    payload.aiReview = {
      ...review.verdict,
      model: review.model,
      timestamp: Date.now(),
    };
  }
  await likeNFTBookCollection.doc(classId).create(payload);
  return {
    // Derived from the final payload (not the inputs) so callers report the
    // stored state: 'approved' only happens for trusted publishers the review
    // left untouched, and the review may have force-set isAdultOnly.
    isAutoApproved: payload.approvalStatus === 'approved',
    isAdultOnly: !!payload.isAdultOnly,
    review,
  };
}

export async function getNftBookInfo(classId: string): Promise<NFTBookListingInfo> {
  const doc = await likeNFTBookCollection.doc(classId).get();
  if (!doc.exists) throw new ValidationError('CLASS_ID_NOT_FOUND', 404);
  return doc.data()!;
}

// Names, descriptions and images are read from the arguments rather than the listing, since
// a book takes them from chain metadata while a non-NFT product owns them.
export async function updateStripeProductsFromListing(
  classId: string,
  bookInfo: NFTBookListingInfo,
  {
    name,
    description,
    image,
    thumbnailUrl,
  }: Pick<NFTBookListingInfo, 'name' | 'description' | 'image' | 'thumbnailUrl'>,
) {
  const { prices = [] } = bookInfo;
  await Promise.all(prices.map(async (p, priceIndex) => {
    if (p.stripeProductId) {
      const stripeMetadata = getStripeProductMetadata(classId, priceIndex, bookInfo);
      const images: string[] = [];
      if (image) images.push(parseImageURLFromMetadata(image));
      if (thumbnailUrl) images.push(parseImageURLFromMetadata(thumbnailUrl));
      await getStripeClient().products.update(p.stripeProductId, {
        name: [name, typeof p.name === 'object' ? getLocalizedTextWithFallback(p.name || {}, 'zh') : p.name].filter(Boolean).join(' - '),
        description: [typeof p.description === 'object' ? getLocalizedTextWithFallback(p.description || {}, 'zh') : p.description, description].filter(Boolean).join('\n'),
        images: images.length ? images : undefined,
        metadata: stripeMetadata,
      });
    }
  }));
}

export async function syncNFTBookInfoWithISCN(classId) {
  // Bypass cache: this sync runs after the user updated on-chain metadata,
  // so it must read fresh chain data to refresh the DB.
  const bookInfo = await getNftBookInfo(classId);
  if (!bookInfo) {
    throw new ValidationError('BOOK_INFO_NOT_FOUND');
  }
  // Non-NFT products have no chain class to sync from (a non-EVM id would hit
  // Cosmos). Running on would rename their Stripe products and push them into
  // the Airtable-backed search.
  if (isNonNFTProduct(bookInfo)) return;
  const classData = await getNFTClassDataById(classId, { skipCache: true });
  const metadata = {
    ...(typeof classData === 'object' && classData !== null ? classData : {}),
  };
  const {
    inLanguage,
    datePublished,
    name,
    alternativeHeadline,
    description,
    keywords: keywordString = '',
    thumbnailUrl,
    author,
    publisher,
    usageInfo,
    isbn,
    image,
    genre,
    hasPart,
    recordTimestamp,
  } = metadata as NFTClassData;
  const previewContent = getPreviewContentFromHasPart(hasPart);
  const {
    prices = [],
  } = bookInfo;
  // Both shapes get the same trim-and-drop-empties: a chain array of [''] is
  // just as empty as the string ''. Chain JSON is untrusted, so non-strings drop too.
  const rawKeywords: string[] = Array.isArray(keywordString) ? keywordString : keywordString.split(',');
  const keywords = rawKeywords.filter((k) => typeof k === 'string').map((k) => k.trim()).filter((k) => !!k);

  const payload: any = {};
  if (inLanguage) payload.inLanguage = inLanguage;
  if (typeof datePublished === 'string' && datePublished) payload.datePublished = datePublished;
  if (description) payload.description = description;
  // descriptionFull is now a listing-owned field edited via /settings; do not
  // overwrite it from on-chain metadata on refresh.
  payload.previewContent = previewContent || FieldValue.delete();
  if (thumbnailUrl) payload.thumbnailUrl = thumbnailUrl;
  if (author) payload.author = author;
  if (publisher) payload.publisher = publisher;
  if (usageInfo) payload.usageInfo = usageInfo;
  if (image) payload.image = image;
  const listingMetadata = await updateListingWithChainMetadata(
    classId,
    { name, alternativeHeadline, isbn },
    payload,
  );
  const pendingMetadata = await updateListingWithPendingMetadata(
    classId,
    { genre, keywords, recordTimestamp },
  );
  await updateStripeProductsFromListing(classId, bookInfo, {
    name: listingMetadata.name, description, image, thumbnailUrl,
  });

  try {
    await triggerNFTIndexerUpdate({ classId });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`Failed to trigger NFT indexer update for class ${classId}:`, err);
  }

  // The on-chain metadata (including file paths) may have changed; re-warm the
  // shared ebook cache bucket. Fire-and-forget: must not block the sync.
  cacheBookFilesFromNFTClassMetadata(classId, metadata).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`Failed to cache book files for class ${classId}:`, err);
  });

  try {
    const {
      ownerWallet,
      hideDownload,
      isHidden,
      isAdultOnly,
    } = bookInfo;
    const minPrice = prices.reduce((min, p) => Math.min(min, p.priceInDecimal), Infinity) / 100;
    const maxPrice = prices.reduce((max, p) => Math.max(max, p.priceInDecimal), 0) / 100;
    const priceRangeByCurrency = getBookPriceRangeByCurrency(prices);
    await updateAirtablePublicationRecord({
      id: classId,
      name: listingMetadata.name,
      alternativeHeadline: listingMetadata.alternativeHeadline,
      description,
      iscnIdPrefix: '',
      ownerWallet,
      type: 'book',
      minPrice,
      maxPrice,
      priceRangeByCurrency,
      imageURL: image,
      author: getAuthorNameFromMetadata(author),
      publisher: getPublisherNameFromMetadata(publisher),
      language: inLanguage,
      keywords: pendingMetadata.keywords,
      usageInfo,
      isbn: listingMetadata.isbn,
      genre: pendingMetadata.genre,
      datePublished,
      iscnObject: null,
      iscnContentMetadata: metadata,
      metadata: classData,
      isDRMFree: !hideDownload,
      isHidden: !!isHidden,
      isAdultOnly: !!isAdultOnly,
      isPlusReadingEnabled: isBookInLibrary(bookInfo),
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Failed to sync NFT Book info with Airtable publication record:', err);
  }
}

export async function updateNftBookInfo(classId: string, {
  prices,
  moderatorWallets,
  connectedWallets,
  mustClaimToView,
  hideDownload,
  hideAudio,
  isAudioPlusReadingOnly,
  hideUpsell,
  enableCustomMessagePage,
  enableSignatureImage,
  signedMessageText,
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
}: {
  prices?: NFTBookPrice[];
  moderatorWallets?: string[];
  connectedWallets?: string[];
  mustClaimToView?: boolean;
  hideDownload?: boolean;
  hideAudio?: boolean;
  isAudioPlusReadingOnly?: boolean;
  hideUpsell?: boolean;
  enableCustomMessagePage?: boolean;
  enableSignatureImage?: BookSignatureImage;
  signedMessageText?: string;
  tableOfContents?: string;
  descriptionFull?: string;
  isAdultOnly?: boolean;
  isLikerLandArt?: true;
  isPublicDomain?: boolean;
  hasAIGeneratedContent?: boolean;
  isPlusReadingEnabled?: boolean;
  isPreviewEnabled?: boolean;
  previewPercentage?: number;
  // Null clears the stored copy.
  nameByLocale?: BookLocalizedCopy | null;
  descriptionByLocale?: BookLocalizedCopy | null;
  descriptionFullByLocale?: BookLocalizedCopy | null;
  // Presentational fields a non-NFT product owns; a book takes them from chain metadata.
  name?: string;
  description?: string;
  thumbnailUrl?: string;
  image?: string;
  promotionalImages?: string[];
  maxQuantityPerOrder?: number;
  // Publisher-requested geoblock; an empty list clears it unless review or admin set it.
  restrictedTerritories?: string[];
  // Held over chain values by the ISCN sync until the owner next signs.
  genre?: string;
  keywords?: string[];
} = {}, {
  expectedOwnerWallet,
}: {
  // Rejects the write if the listing changed owner after the caller authorized against this wallet.
  expectedOwnerWallet?: string;
} = {}) {
  const timestamp = FieldValue.serverTimestamp();
  const payload: any = {
    lastUpdateTimestamp: timestamp,
  };
  if (prices !== undefined) {
    payload.prices = prices;
    payload.stripeProductIds = prices.map((p) => p.stripeProductId).filter(Boolean);
    payload.stripePriceIds = prices.map((p) => p.stripePriceId).filter(Boolean);
    const minPriceInDecimal = getMinListedPriceInDecimal(prices);
    payload.minPriceInDecimal = minPriceInDecimal === undefined
      ? FieldValue.delete()
      : minPriceInDecimal;
  }
  if (moderatorWallets !== undefined) { payload.moderatorWallets = moderatorWallets; }
  if (connectedWallets !== undefined) { payload.connectedWallets = connectedWallets; }
  if (mustClaimToView !== undefined) { payload.mustClaimToView = mustClaimToView; }
  if (hideDownload !== undefined) { payload.hideDownload = hideDownload; }
  if (hideAudio !== undefined) { payload.hideAudio = hideAudio; }
  if (isAudioPlusReadingOnly !== undefined) {
    payload.isAudioPlusReadingOnly = isAudioPlusReadingOnly;
  }
  if (hideUpsell !== undefined) { payload.hideUpsell = hideUpsell; }
  if (enableCustomMessagePage !== undefined) {
    payload.enableCustomMessagePage = enableCustomMessagePage;
  }
  if (enableSignatureImage !== undefined) { payload.enableSignatureImage = enableSignatureImage; }
  if (signedMessageText !== undefined) { payload.signedMessageText = signedMessageText; }
  if (tableOfContents !== undefined) { payload.tableOfContents = tableOfContents; }
  if (descriptionFull !== undefined) { payload.descriptionFull = descriptionFull; }
  if (name !== undefined) { payload.name = name; }
  if (description !== undefined) { payload.description = description; }
  if (thumbnailUrl !== undefined) { payload.thumbnailUrl = thumbnailUrl; }
  if (image !== undefined) { payload.image = image; }
  if (promotionalImages !== undefined) { payload.promotionalImages = promotionalImages; }
  if (maxQuantityPerOrder !== undefined) { payload.maxQuantityPerOrder = maxQuantityPerOrder; }
  if (isAdultOnly !== undefined) {
    payload.isAdultOnly = isAdultOnly;
    if (isAdultOnly) { payload.isApprovedForAds = false; }
  }
  if (isLikerLandArt) { payload.isLikerLandArt = true; }
  if (isPublicDomain !== undefined) { payload.isPublicDomain = isPublicDomain; }
  if (hasAIGeneratedContent !== undefined) {
    payload.hasAIGeneratedContent = hasAIGeneratedContent;
  }
  if (isPlusReadingEnabled !== undefined) { payload.isPlusReadingEnabled = isPlusReadingEnabled; }
  if (isPreviewEnabled !== undefined) { payload.isPreviewEnabled = isPreviewEnabled; }
  if (previewPercentage !== undefined) { payload.previewPercentage = previewPercentage; }
  Object.entries({ nameByLocale, descriptionByLocale, descriptionFullByLocale })
    .forEach(([key, value]) => {
      if (value !== undefined) payload[key] = value ?? FieldValue.delete();
    });
  if (genre !== undefined) payload.genre = genre;
  if (keywords !== undefined) payload.keywords = keywords.length ? keywords : FieldValue.delete();
  const pendingFields = PENDING_METADATA_FIELDS.filter((f) => payload[f] !== undefined);
  if (pendingFields.length) {
    payload.pendingMetadataFields = FieldValue.arrayUnion(...pendingFields);
    payload.pendingMetadataUpdatedAt = timestamp;
  }
  const bookRef = likeNFTBookCollection.doc(classId);
  let restrictedTerritoriesUpdate: string[] | undefined;
  if (expectedOwnerWallet === undefined && restrictedTerritories === undefined) {
    await bookRef.update(payload);
  } else {
    // One transaction, so a rejected request writes nothing
    // and a review or admin geoblock landing mid-request is never lifted.
    await db.runTransaction(async (t) => {
      const doc = await t.get(bookRef);
      const data = (doc.data() || {}) as Partial<NFTBookListingInfo>;
      if (expectedOwnerWallet !== undefined && data.ownerWallet !== expectedOwnerWallet) {
        throw new ValidationError('NOT_OWNER_OF_NFT_CLASS', 403);
      }
      restrictedTerritoriesUpdate = restrictedTerritories === undefined
        ? undefined
        : getPublisherRestrictedTerritoriesUpdate(data, restrictedTerritories);
      const geoblockPayload: any = {};
      if (restrictedTerritoriesUpdate !== undefined) {
        const hasTerritories = restrictedTerritoriesUpdate.length > 0;
        geoblockPayload.restrictedTerritories = hasTerritories
          ? restrictedTerritoriesUpdate
          : FieldValue.delete();
        geoblockPayload.restrictedTerritoriesSetBy = hasTerritories ? 'publisher' : FieldValue.delete();
      }
      t.update(bookRef, { ...payload, ...geoblockPayload });
    });
  }
  await syncNFTBookInfoWithISCN(classId);
  // The sync above skips non-NFT products, so their Stripe products follow the listing here.
  if ([name, description, thumbnailUrl, image].some((v) => v !== undefined)) {
    const bookInfo = await getNftBookInfo(classId);
    if (isNonNFTProduct(bookInfo)) {
      await updateStripeProductsFromListing(classId, bookInfo, bookInfo);
    }
  }
  return { restrictedTerritories: restrictedTerritoriesUpdate };
}

export async function listLatestNFTBookInfo({
  ownerWallet,
  chain,
  isPlusReadingEnabled,
  keyword,
  before,
  limit,
  key,
}: {
  ownerWallet?: string;
  chain?: string;
  isPlusReadingEnabled?: boolean;
  keyword?: string;
  before?: number;
  limit?: number;
  key?: number;
} = {}) {
  let snapshot = likeNFTBookCollection.orderBy('timestamp', 'desc');
  if (ownerWallet) snapshot = snapshot.where('ownerWallet', '==', ownerWallet);
  if (chain) snapshot = snapshot.where('chain', '==', chain);
  if (isPlusReadingEnabled !== undefined) {
    snapshot = snapshot.where('isPlusReadingEnabled', '==', isPlusReadingEnabled);
  }
  if (keyword) snapshot = snapshot.where('keywords', 'array-contains', keyword);
  // `??` (not `||`) so a legitimate cursor of 0 is preserved; routes are
  // expected to reject NaN/array inputs before reaching this function.
  const tsNumber = before ?? key;
  if (tsNumber !== undefined) {
    snapshot = snapshot.startAfter(Timestamp.fromMillis(tsNumber));
  }
  if (limit !== undefined) {
    snapshot = snapshot.limit(limit);
  }
  const query = await snapshot.get();
  return query.docs.map((doc) => {
    const docData = doc.data();
    return { id: doc.id, ...docData };
  });
}

// Cursor off the unfiltered Firestore page: filtered-out docs (hidden / redirected)
// must not end pagination early. Null on a short page or a doc missing its timestamp.
export function getTimestampNextKey(
  bookInfos: { timestamp?: { toMillis(): number } }[],
  limit: number,
): number | null {
  if (bookInfos.length < limit) return null;
  return bookInfos[bookInfos.length - 1]?.timestamp?.toMillis() ?? null;
}

export async function listFilteredNFTBookInfo({
  filter,
  isPlusReadingEnabled,
  before,
  limit,
  key,
}: {
  // A genre filter needs composite indexes (genre, timestamp desc)
  // and (genre, isPlusReadingEnabled, timestamp desc).
  filter: 'free' | 'drm-free' | { genres: string[] };
  isPlusReadingEnabled?: boolean;
  before?: number;
  limit?: number;
  key?: number;
}) {
  let snapshot;
  if (typeof filter === 'object') {
    snapshot = likeNFTBookCollection.where('genre', 'in', filter.genres);
  } else if (filter === 'free') {
    snapshot = likeNFTBookCollection.where('minPriceInDecimal', '==', 0);
  } else {
    snapshot = likeNFTBookCollection.where('hideDownload', '==', false);
  }
  if (isPlusReadingEnabled !== undefined) {
    snapshot = snapshot.where('isPlusReadingEnabled', '==', isPlusReadingEnabled);
  }
  snapshot = snapshot.orderBy('timestamp', 'desc');
  const tsNumber = before ?? key;
  if (tsNumber !== undefined) {
    snapshot = snapshot.startAfter(Timestamp.fromMillis(tsNumber));
  }
  if (limit !== undefined) {
    snapshot = snapshot.limit(limit);
  }
  const query = await snapshot.get();
  return query.docs.map((doc) => {
    const docData = doc.data();
    return { id: doc.id, ...docData };
  });
}

// Books whose stored `datePublished` falls in the year, latest first.
// `library` needs a composite index: (isPlusReadingEnabled asc, datePublished desc).
// Dates are author-entered text that may be a bare `YYYY` or carry a time,
// so the year is matched as a string prefix.
export async function listNFTBookInfoByYear({
  year,
  isPlusReadingEnabled,
  limit,
  key,
}: {
  year: string;
  isPlusReadingEnabled?: boolean;
  limit: number;
  key?: string;
}): Promise<{ list: (NFTBookListingInfo & { id: string })[]; nextKey: string | null }> {
  let snapshot = likeNFTBookCollection
    .where('datePublished', '>=', year)
    .where('datePublished', '<', `${year}\uf8ff`);
  if (isPlusReadingEnabled !== undefined) {
    snapshot = snapshot.where('isPlusReadingEnabled', '==', isPlusReadingEnabled);
  }
  // Many books share a date, so the class id breaks ties and is part of the cursor.
  snapshot = snapshot
    .orderBy('datePublished', 'desc')
    .orderBy(FieldPath.documentId(), 'desc');
  if (key) {
    const separatorIndex = key.lastIndexOf('_');
    snapshot = snapshot.startAfter(key.slice(0, separatorIndex), key.slice(separatorIndex + 1));
  }
  const { docs } = await snapshot.limit(limit).get();
  const list = docs.map((doc) => ({ ...doc.data(), id: doc.id }));
  const lastBookInfo = list[list.length - 1];
  return {
    list,
    nextKey: list.length < limit ? null : `${lastBookInfo.datePublished}_${lastBookInfo.id}`,
  };
}

// Match a listing by ISBN without scanning the collection. Stored values keep
// their original hyphens and ISBN-10/13 form, so this is an `in` over the
// standard groupings of that number, chunked at the disjunction limit.
export async function listNFTBookInfoByISBN(isbn: string): Promise<NFTBookListingInfo[]> {
  const chunks = chunkISBNLookupCandidates(isbn);
  if (!chunks.length) return [];
  const snapshots = await Promise.all(chunks.map((chunk) => (
    likeNFTBookCollection.where('isbn', 'in', chunk).get()
  )));
  const byId = new Map<string, NFTBookListingInfo>();
  snapshots.forEach((snapshot) => {
    snapshot.docs.forEach((doc) => {
      if (byId.has(doc.id)) return;
      const docData = doc.data();
      byId.set(doc.id, { id: doc.id, ...docData });
    });
  });
  return [...byId.values()];
}

/**
 * Books ranked by recency-weighted reading + TTS time (`plusReadingScore`, maintained by
 * `recordPlusReadingUsage`), so the list reflects what is being read now. The score decays
 * but never reaches zero, so a book read long ago still outranks one never read at all;
 * only the never-read tail ties, and it is zero-seeded and browses newest-first.
 *
 * `filter: 'free'` narrows the same ranking to free books, which is how the library serves
 * its free tab. It is served by its own composite index, so the pairs of equalities this
 * runs under are fixed by what the routes allow, not open-ended.
 */
export async function listPopularNFTBookInfo({
  filter,
  isPlusReadingEnabled,
  limit,
  key,
}: {
  filter?: BookPopularListQuery['filter'];
  isPlusReadingEnabled?: boolean;
  limit?: number;
  key?: string;
} = {}) {
  let snapshot = likeNFTBookCollection
    .orderBy('plusReadingScore', 'desc')
    .orderBy('timestamp', 'desc');
  if (filter === 'free') {
    snapshot = snapshot.where('minPriceInDecimal', '==', 0);
  }
  if (isPlusReadingEnabled !== undefined) {
    snapshot = snapshot.where('isPlusReadingEnabled', '==', isPlusReadingEnabled);
  }
  // A document cursor, not a value cursor: it resumes exactly, including the implicit
  // `__name__` tiebreak, so the huge block of books tied at 0 ms can page without gaps.
  if (key) {
    const cursorDoc = await likeNFTBookCollection.doc(key.toLowerCase()).get();
    if (!cursorDoc.exists) throw new ValidationError('INVALID_KEY', 400);
    snapshot = snapshot.startAfter(cursorDoc);
  }
  if (limit !== undefined) {
    snapshot = snapshot.limit(limit);
  }
  const query = await snapshot.get();
  return query.docs.map((doc) => {
    const docData = doc.data();
    return { id: doc.id, ...docData };
  });
}

/**
 * Global read-only moderators see every book, so their list pages newest-first by timestamp.
 * Other moderators keep the unordered `array-contains` query and its fixed cap,
 * since ordering it would need a new composite index; their `nextKey` is always null.
 */
export async function listNftBookInfoByModeratorWallet(
  moderatorWallet: string,
  { chain = '', limit = 100, key }: { chain?: string; limit?: number; key?: number } = {},
): Promise<{ list: (NFTBookListingInfo & { id: string })[]; nextKey: number | null }> {
  if (LIKER_NFT_BOOK_GLOBAL_READONLY_MODERATOR_ADDRESSES.includes(moderatorWallet)) {
    const list = await listLatestNFTBookInfo({ chain, limit, key }) as
      (NFTBookListingInfo & { id: string })[];
    const last = list[list.length - 1];
    const nextKey = list.length < limit ? null : (last?.timestamp?.toMillis() ?? null);
    return { list, nextKey };
  }
  const MAX_BOOK_ITEMS_LIMIT = 256;
  let queryRef: Query = likeNFTBookCollection
    .where('moderatorWallets', 'array-contains', moderatorWallet);
  if (chain) {
    queryRef = queryRef.where('chain', '==', chain);
  }
  const query = await queryRef.limit(MAX_BOOK_ITEMS_LIMIT).get();
  const list = query.docs.map((doc) => {
    const docData = doc.data() as NFTBookListingInfo;
    return { id: doc.id, ...docData };
  });
  return { list, nextKey: null };
}

export function getNFTBookStoreClassPageURL(classId: string) {
  return `https://${NFT_BOOKSTORE_HOSTNAME}/my-books/status/${classId}`;
}

export function getNFTBookStoreSendPageURL(classId: string, paymentId: string) {
  return `https://${NFT_BOOKSTORE_HOSTNAME}/my-books/send/${classId}/?payment_id=${paymentId}`;
}
