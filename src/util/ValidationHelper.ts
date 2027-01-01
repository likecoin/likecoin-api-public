import bech32 from 'bech32';
import type { Response } from 'express';
import type { z } from 'zod';
import {
  BOOK_REJECTED_STATUS,
  MIN_USER_ID_LENGTH,
  MAX_USER_ID_LENGTH,
} from '../constant';
import { getBook3URL } from './liker-land';
import { getImageThumbnails, parseImageURLFromMetadata } from './misc';
import type { UserCivicLikerProperties } from '../types/user';
import type {
  UserDataFiltered,
  UserDataMin,
  UserDataScopedFiltered,
} from '../types/validation';
import type {
  LikeNFTISCNData,
  LikeNFTMetadata,
  LikeNFTMetadataFiltered,
} from '../types/nft';
import type {
  BookPurchaseData,
  BookPurchaseDataFiltered,
  BookPurchaseCommission,
  BookPurchaseCommissionFiltered,
  NFTBookPrice,
  NFTBookPriceFiltered,
  NFTBookPricesInfoFiltered,
  NFTBookListingInfo,
  NFTBookListingInfoFiltered,
  PlusGiftCartData,
  PlusGiftCartDataFiltered,
} from '../types/book';
import type {
  OAuthClientInfo,
} from '../types/firestore';

/**
 * Send `data` as a JSON response, type-checked at compile time against `schema`
 * (`data` must satisfy `z.infer<typeof schema>`) and parsed at runtime: the
 * parsed result is sent, so undeclared keys are stripped (except on
 * `.passthrough()` schemas, which keep them). A mismatch throws
 * `RESPONSE_SCHEMA_MISMATCH`, surfacing schema drift as an error in prod and
 * dev/CI alike. Pairs with the request-side validators in `middleware/validate.ts`.
 */
export function sendValidatedJSON<S extends z.ZodTypeAny>(
  res: Response,
  schema: S,
  data: z.infer<S>,
): void {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new Error(`RESPONSE_SCHEMA_MISMATCH: ${JSON.stringify(result.error.issues)}`);
  }
  res.json(result.data);
}

export function checkAddressValid(addr: string): boolean {
  return addr.length === 42 && addr.substr(0, 2) === '0x';
}

export function checkUserNameValid(user: string): boolean {
  return !!user && (/^[a-z0-9-_]+$/.test(user) && user.length >= MIN_USER_ID_LENGTH && user.length <= MAX_USER_ID_LENGTH);
}

export function normalizeLikerId(likerId: string): string {
  return likerId.startsWith('@') ? likerId.substring(1) : likerId;
}

// A link rewriter appending `?fbclid=` to a URL that already has a query
// leaves `@likerId?fbclid=…` in `from`. Truncate at the first URL delimiter,
// and drop an `@` handle that is not a valid Liker ID.
export function sanitizeFrom(from?: unknown): string | undefined {
  if (typeof from !== 'string') return undefined;
  const value = from.split(/[?&#]/, 1)[0].trim();
  if (!value) return undefined;
  if (!value.startsWith('@')) return value;
  const likerId = normalizeLikerId(value).toLowerCase();
  return checkUserNameValid(likerId) ? `@${likerId}` : undefined;
}

export function checkCosmosAddressValid(addr: string, prefix = 'cosmos'): boolean {
  if (!addr.startsWith(prefix) && addr.length === 45) {
    return false;
  }
  try {
    bech32.decode(addr);
    return true;
  } catch (err) {
    return false;
  }
}

export function filterUserData(u: UserCivicLikerProperties): UserDataFiltered {
  const {
    user,
    handle,
    bonusCooldown = 0,
    displayName,
    description,
    email,
    avatar,
    wallet,
    cosmosWallet,
    likeWallet,
    evmWallet,
    referrer,
    isEmailVerified,
    isEmailEnabled,
    isSubscribedCivicLiker,
    isCivicLikerTrial,
    isCivicLikerRenewalPeriod,
    isExpiredCivicLiker,
    civicLikerRenewalPeriodLast,
    isHonorCivicLiker,
    civicLikerSince,
    civicLikerVersion,
    likerPlusSince,
    isLikerPlus,
    isLikerPlusTrial,
    isExpiredLikerPlus,
    likerPlusPeriod,
    likerPlusTier,
    likerPlusPendingTier,
    likerPlusProvider,
    likerPlusStore,
    likerPlusSubscriptionStatus,
    plusAffiliateFrom,
    locale,
  } = u;
  return {
    user,
    handle,
    bonusCooldown: bonusCooldown > Date.now() ? bonusCooldown : undefined,
    displayName,
    description,
    email,
    avatar,
    wallet,
    cosmosWallet,
    likeWallet,
    evmWallet,
    referrer: !!referrer,
    isEmailVerified,
    isEmailEnabled,
    read: {},
    isSubscribedCivicLiker,
    isCivicLikerTrial,
    isCivicLikerRenewalPeriod,
    isExpiredCivicLiker,
    civicLikerRenewalPeriodLast,
    isHonorCivicLiker,
    civicLikerSince,
    civicLikerVersion,
    likerPlusSince,
    isLikerPlus,
    isLikerPlusTrial,
    isExpiredLikerPlus,
    likerPlusPeriod,
    likerPlusTier,
    likerPlusPendingTier,
    likerPlusProvider,
    likerPlusStore,
    likerPlusSubscriptionStatus,
    plusAffiliateFrom,
    locale,
  };
}

export function filterUserDataMin(
  userObject: UserCivicLikerProperties | UserDataMin,
  types: string[] = [],
): UserDataMin {
  const {
    user,
    handle,
    displayName,
    avatar,
    wallet,
    cosmosWallet,
    likeWallet,
    evmWallet,
    isSubscribedCivicLiker,
    isCivicLikerTrial,
    civicLikerSince,
    likerPlusSince,
    isLikerPlus,
    isLikerPlusTrial,
    isExpiredLikerPlus,
    description,
  } = userObject;
  const output: UserDataMin = {
    user,
    handle,
    displayName,
    avatar,
    wallet,
    cosmosWallet,
    likeWallet,
    evmWallet,
    isCivicLikerTrial,
    isSubscribedCivicLiker,
    civicLikerSince,
    likerPlusSince,
    isLikerPlus,
    isLikerPlusTrial,
    isExpiredLikerPlus,
    description,
  };
  if (types.includes('payment')) {
    output.paymentRedirectWhiteList = userObject.paymentRedirectWhiteList;
  }
  if (types.includes('creator')) {
    output.creatorPitch = userObject.creatorPitch;
  }
  return output;
}

export function filterUserDataScoped(
  u: UserCivicLikerProperties,
  scope: string[] = [],
): UserDataScopedFiltered {
  const user = filterUserData(u);
  let output: UserDataScopedFiltered = filterUserDataMin(u);
  if (scope.includes('read:plus')) {
    output.likerPlusPeriod = user.likerPlusPeriod;
    output.likerPlusTier = user.likerPlusTier;
    output.likerPlusPendingTier = user.likerPlusPendingTier;
    output.likerPlusProvider = user.likerPlusProvider;
    output.likerPlusStore = user.likerPlusStore;
    output.likerPlusSubscriptionStatus = user.likerPlusSubscriptionStatus;
    output.plusAffiliateFrom = user.plusAffiliateFrom;
  }
  if (scope.includes('email')) output.email = user.email;
  if (scope.includes('read:civic_liker')) {
    const {
      isSubscribedCivicLiker,
      isCivicLikerTrial,
      isCivicLikerRenewalPeriod,
      isExpiredCivicLiker,
      civicLikerRenewalPeriodLast,
      isHonorCivicLiker,
      civicLikerSince,
      civicLikerVersion,
      locale,
    } = user;
    output = {
      isSubscribedCivicLiker,
      isCivicLikerTrial,
      isCivicLikerRenewalPeriod,
      isExpiredCivicLiker,
      civicLikerRenewalPeriodLast,
      isHonorCivicLiker,
      civicLikerSince,
      civicLikerVersion,
      locale,
      ...output,
    };
  }
  if (scope.includes('read:preferences')) {
    output.creatorPitch = u.creatorPitch;
  }
  return output;
}

export function filterLikeNFTISCNData({
  iscnId,
  classId,
  nextNewNFTId,
  totalCount,
  currentPrice,
  basePrice,
  soldCount,
  classUri,
  creatorWallet,
  ownerWallet,
}: LikeNFTISCNData): LikeNFTISCNData {
  return {
    iscnId,
    classId,
    nextNewNFTId,
    totalCount,
    currentPrice,
    basePrice,
    soldCount,
    classUri,
    creatorWallet,
    ownerWallet,
  };
}

export function filterLikeNFTMetadata({
  image,
  externalUrl,
  description,
  name,
  backgroundColor,
  animationUrl,
  youtubeUrl,
  iscnOwner,
  iscnStakeholders,
  iscnId,
  iscnRecordTimestamp,
  ...data
}: LikeNFTMetadata): LikeNFTMetadataFiltered {
  // key with underscore as in https://docs.opensea.io/docs/metadata-standards
  return {

    ...data,
    image,
    external_url: externalUrl,
    description,
    name,
    background_color: backgroundColor,
    animation_url: animationUrl,
    youtube_url: youtubeUrl,
    iscn_id: iscnId,
    iscn_owner: iscnOwner,
    iscn_record_timestamp: iscnRecordTimestamp,
    iscn_stakeholders: iscnStakeholders,

  };
}

export function filterBookPurchaseData({
  id,
  email,
  status,
  sessionId,
  isPendingClaim,
  isPaid,
  errorMessage,
  wallet,
  classId,
  priceInDecimal,
  price,
  originalPrice,
  originalPriceInDecimal,
  priceIndex,
  priceName,
  coupon,
  txHash,
  message,
  from,
  giftInfo,
  timestamp,
  autoMemo,
  isAutoDeliver,
  quantity = 1,
  classIds,
  classIdsWithPrice,
  phone,
  shippingDetails,
  trackingNumber,
  shippedAt,
}: BookPurchaseData): BookPurchaseDataFiltered {
  return {
    id,
    email,
    status,
    sessionId,
    isPaid,
    isPendingClaim,
    errorMessage,
    wallet,
    classId,
    priceInDecimal,
    price,
    originalPrice,
    originalPriceInDecimal,
    priceIndex,
    priceName,
    coupon,
    txHash,
    message,
    from,
    giftInfo,
    timestamp: timestamp?.toMillis(),
    autoMemo,
    isAutoDeliver,
    quantity,
    classIds,
    classIdsWithPrice,
    phone,
    shippingDetails,
    trackingNumber,
    shippedAt: shippedAt?.toMillis(),
  };
}

export function filterBookPurchaseCommission({
  type,
  ownerWallet,
  classId,
  priceIndex,
  collectionId,
  transferId,
  stripeConnectAccountId,
  paymentId,
  amountTotal,
  amount,
  currency,
  stripeFeeAmount,
  description,
  buyerEmail,
  timestamp,
}: BookPurchaseCommission, { includeBuyerEmail = false } = {}): BookPurchaseCommissionFiltered {
  return {
    type,
    ownerWallet,
    classId,
    priceIndex,
    collectionId,
    transferId,
    stripeConnectAccountId,
    paymentId,
    amountTotal,
    amount,
    currency,
    stripeFeeAmount,
    description,
    ...(includeBuyerEmail && buyerEmail ? { buyerEmail } : {}),
    timestamp: timestamp?.toMillis(),
  };
}

export function filterPlusGiftCartData({
  id,
  email,
  status,
  sessionId,
  errorMessage,
  wallet,
  period,
  quantity,
  giftInfo,
  timestamp,
  claimTimestamp,
}: PlusGiftCartData): PlusGiftCartDataFiltered {
  return {
    id,
    email,
    status,
    sessionId,
    errorMessage,
    wallet,
    period,
    quantity,
    giftInfo,
    timestamp: timestamp?.toMillis(),
    claimTimestamp: claimTimestamp?.toMillis(),
  };
}

export function filterOAuthClientInfo({
  avatar,
  audience,
  description,
  shortName,
  displayName,
  secret,
  redirectWhiteList,
  scopeWhiteList,
  defaultScopes,
  domain,
  platform,
  isTrusted,
}: OAuthClientInfo): OAuthClientInfo {
  return {
    avatar,
    audience,
    description,
    shortName,
    displayName,
    secret,
    redirectWhiteList,
    scopeWhiteList,
    defaultScopes,
    domain,
    platform,
    isTrusted,
  };
}

// A free edition always takes tips, whatever its flag says.
export function isNFTBookPriceTippingEnabled({
  priceInDecimal,
  isTippingEnabled,
}: { priceInDecimal?: number; isTippingEnabled?: boolean }): boolean {
  return !priceInDecimal || !!isTippingEnabled;
}

export function filterNFTBookPricesInfo(
  inputPrices: NFTBookPrice[],
  isOwner = false,
): NFTBookPricesInfoFiltered {
  let sold = 0;
  let stock = 0;
  const prices: NFTBookPriceFiltered[] = [];
  inputPrices.forEach((p, i) => {
    const {
      name,
      description,
      priceInDecimal,
      priceInDecimalByCurrency,
      isAllowCustomPrice,
      isTippingEnabled,
      isUnlisted,
      sold: pSold = 0,
      stock: pStock = 0,
      isAutoDeliver,
      autoMemo,
      index = i,
      order,
      plusPriceInDecimal,
      plusPriceInDecimalByCurrency,
    } = p;
    const price = priceInDecimal / 100;
    const payload: NFTBookPriceFiltered = {
      index,
      price,
      name,
      description,
      stock: isUnlisted ? 0 : pStock,
      isSoldOut: isAutoDeliver ? false : pStock <= 0,
      isAutoDeliver,
      isUnlisted,
      autoMemo,
      isAllowCustomPrice,
      isTippingEnabled: isNFTBookPriceTippingEnabled({ priceInDecimal, isTippingEnabled }),
      order: order ?? index,
    };
    if (priceInDecimalByCurrency) payload.priceInDecimalByCurrency = priceInDecimalByCurrency;
    // Public, not owner-only: the member price is merchandising on the product page.
    if (typeof plusPriceInDecimal === 'number') payload.plusPriceInDecimal = plusPriceInDecimal;
    if (plusPriceInDecimalByCurrency) {
      payload.plusPriceInDecimalByCurrency = plusPriceInDecimalByCurrency;
    }
    if (isOwner) {
      payload.sold = pSold;
      payload.stock = pStock;
    }
    prices.push(payload);
    sold += pSold;
    stock += pStock;
  });
  prices.sort((a, b) => a.order - b.order);
  return {
    sold,
    stock,
    prices,
  };
}

// A book whose author unlisted every edition. Not a book with no editions at
// all: `NFTBookPricesSchema` requires one, so an empty set is a broken doc
// rather than a shelf decision.
export function isBookUnlisted(prices: { isUnlisted?: boolean }[] = []) {
  return prices.length > 0 && prices.every((p) => p.isUnlisted);
}

// Unlike `isBookVisibleToReaders` (listing), this gates reading: a book whose
// editions are all unlisted, or that is not approved for sale (rejected or held),
// must not stay borrowable. `undefined` approval is a legacy book, still approved.
function isBookWithdrawnFromReaders(book: {
  isApprovedForSale?: boolean;
  prices?: { isUnlisted?: boolean }[];
}) {
  return book.isApprovedForSale === false || isBookUnlisted(book.prices);
}

// Matches the reader mask in `filterNFTBookListingInfo`,
// so a withdrawn book drops out of library search and rev-share.
export function isBookInLibrary(book: {
  isPlusReadingEnabled?: boolean;
  isApprovedForSale?: boolean;
  prices?: { isUnlisted?: boolean }[];
}) {
  return !!book.isPlusReadingEnabled && !isBookWithdrawnFromReaders(book);
}

// Answered as 404 to everyone but the owner and moderators.
// Reads the stored status, so books rejected before this rule need no backfill.
export function isBookWithheldFromReaders(book: {
  isPendingReview?: boolean;
  approvalStatus?: string;
}) {
  return !!book.isPendingReview || book.approvalStatus === BOOK_REJECTED_STATUS;
}

// What the listing endpoints hide from a reader. The class endpoint applies none
// of it — a purchase link or QR code to a hidden edition has to keep working,
// though `filterNFTBookListingInfo` still masks its library and preview flags.
export function isBookVisibleToReaders(book: {
  isHidden?: boolean;
  isPendingReview?: boolean;
  approvalStatus?: string;
  prices?: { isUnlisted?: boolean }[];
}, { shouldIncludeUnlisted = false } = {}) {
  return !book.isHidden
    && !isBookWithheldFromReaders(book)
    && (shouldIncludeUnlisted || !isBookUnlisted(book.prices));
}

export function filterNFTBookListingInfo(
  bookInfo: NFTBookListingInfo,
  isOwner = false,
): NFTBookListingInfoFiltered {
  const {
    id: inputId,
    classId,
    productType,
    availableTerritories,
    maxQuantityPerOrder,
    likeClassId,
    evmClassId,
    redirectClassId,
    chain,
    prices: inputPrices = [],
    minPriceInDecimal,
    pendingNFTCount,
    pendingShipmentCount,
    ownerWallet,
    moderatorWallets = [],
    connectedWallets,
    mustClaimToView = false,
    hideDownload = false,
    hideAudio = false,
    isAudioPlusReadingOnly = false,
    hideUpsell = false,
    enableCustomMessagePage,
    tableOfContents,
    signedMessageText,
    enableSignatureImage,
    recommendedClassIds,
    inLanguage,
    datePublished,
    name,
    alternativeHeadline,
    description,
    descriptionFull,
    nameByLocale,
    descriptionByLocale,
    descriptionFullByLocale,
    previewContent,
    descriptionSummary,
    promotionalImages,
    promotionalVideos,
    reviewTitle,
    reviewURL,
    keywords,
    thumbnailUrl,
    author,
    usageInfo,
    isbn,
    publisher,
    genre,
    genres,
    contributors,
    timestamp,
    isHidden,
    isPendingReview,
    isAdultOnly,
    isLikerLandArt,
    isPublicDomain,
    hasAIGeneratedContent,
    restrictedTerritories,
    restrictedTerritoriesSetBy,
    isApprovedForSale,
    isApprovedForIndexing,
    isApprovedForAds,
    approvalStatus,
    plusPromoEnabled,
    plusPromoPeriod,
    isPlusReadingEnabled = false,
    isPreviewEnabled = false,
    previewPercentage,
  } = bookInfo;
  const { stock, sold, prices } = filterNFTBookPricesInfo(inputPrices, isOwner);
  const id = inputId || classId;
  // Never written back, so the author's opt-in survives a re-listing, and the
  // owner reads it unmasked — publish's settings form would save the mask on.
  // Read `inputPrices`: the filtered copy matches only while it keeps every edition.
  const shouldMaskReaderFlags = !isOwner
    && isBookWithdrawnFromReaders({ prices: inputPrices, isApprovedForSale });
  const productImageURL = thumbnailUrl ? parseImageURLFromMetadata(thumbnailUrl) : undefined;
  const payload: NFTBookListingInfoFiltered = {
    id,
    classId: id,
    canonicalUrl: getBook3URL(`/store/${id}`),
    productType,
    availableTerritories,
    maxQuantityPerOrder,
    likeClassId,
    evmClassId,
    redirectClassId,
    chain,
    prices,
    minPrice: Number.isFinite(minPriceInDecimal) ? (minPriceInDecimal as number) / 100 : undefined,
    isSoldOut: prices.every((p) => p.isSoldOut),
    stock,
    ownerWallet,
    mustClaimToView,
    hideDownload,
    hideAudio,
    isAudioPlusReadingOnly,
    hideUpsell,
    enableCustomMessagePage,
    tableOfContents,
    signedMessageText,
    enableSignatureImage,
    recommendedClassIds,
    inLanguage,
    datePublished,
    name,
    alternativeHeadline,
    description,
    descriptionFull,
    nameByLocale,
    descriptionByLocale,
    descriptionFullByLocale,
    previewContent,
    descriptionSummary,
    promotionalImages,
    promotionalVideos,
    reviewTitle,
    reviewURL,
    keywords,
    thumbnailUrl,
    productImageUrl: productImageURL,
    thumbnails: productImageURL ? getImageThumbnails(productImageURL) : undefined,
    author,
    usageInfo,
    isbn,
    publisher,
    genre,
    genres,
    contributors,
    timestamp: timestamp?.toMillis(),
    isHidden,
    isPendingReview,
    isAdultOnly,
    isLikerLandArt,
    isPublicDomain,
    hasAIGeneratedContent,
    restrictedTerritories,
    // Approval flags - default to true for backward compatibility with existing books
    isApprovedForSale: isApprovedForSale !== undefined ? isApprovedForSale : true,
    isApprovedForIndexing: isApprovedForIndexing !== undefined ? isApprovedForIndexing : true,
    isApprovedForAds: isApprovedForAds !== undefined ? isApprovedForAds : true,
    plusPromoEnabled,
    plusPromoPeriod,
    isPlusReadingEnabled: isPlusReadingEnabled && !shouldMaskReaderFlags,
    isPreviewEnabled: isPreviewEnabled && !shouldMaskReaderFlags,
    previewPercentage,
  };
  if (isOwner) {
    payload.sold = sold;
    payload.pendingNFTCount = pendingNFTCount;
    payload.pendingShipmentCount = pendingShipmentCount;
    payload.moderatorWallets = moderatorWallets;
    payload.connectedWallets = connectedWallets;
    payload.approvalStatus = approvalStatus || 'approved';
    payload.restrictedTerritoriesSetBy = restrictedTerritoriesSetBy;
  }
  return payload;
}
