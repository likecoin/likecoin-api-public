import Airtable, { FieldSet } from 'airtable';
import Stripe from 'stripe';

import { IS_TESTNET, TEST_MODE } from '../constant';
import {
  AIRTABLE_API_KEY,
  AIRTABLE_BASE_ID,
  NFT_BOOK_LIKER_LAND_FEE_RATIO,
} from '../../config/config';

import { getUserWithCivicLikerPropertiesByWallet } from './api/users';
import { parseImageURLFromMetadata } from './api/likernft/metadata';
import { TransactionFeeInfo } from './api/likernft/book/type';
import { ValidationError } from './ValidationError';

interface AirtablePublicationRecordParams {
  name?: string | { zh: string, en: string };
  alternativeHeadline?: string;
  description?: string | { zh: string, en: string };
  iscnIdPrefix?: string;
  ownerWallet?: string;
  type?: string;
  minPrice?: number;
  maxPrice?: number;
  priceRangeByCurrency?: Record<string, { min: number; max: number }>;
  imageURL?: string;
  author?: string;
  publisher?: string;
  language?: string;
  keywords?: string[];
  usageInfo?: string;
  isbn?: string;
  genre?: string;
  datePublished?: string;
  iscnObject?: any;
  iscnContentMetadata?: any;
  metadata?: any;
  isDRMFree?: boolean;
  isHidden?: boolean;
  isPendingReview?: boolean;
  isAdultOnly?: boolean;
  isPlusReadingEnabled?: boolean;
}

interface CreateAirtablePublicationRecordParams extends AirtablePublicationRecordParams {
  timestamp: Date;
  id: string;
  name: string | { zh: string, en: string };
  description: string | { zh: string, en: string };
  ownerWallet: string;
  type: string;
  minPrice: number;
  maxPrice: number;
  imageURL: string;
}

interface UpdateAirtablePublicationRecordParams extends Omit<AirtablePublicationRecordParams, 'keywords' | 'genre'> {
  id: string;
  // Null clears the field; absent or empty leaves the stored value.
  keywords?: string[] | null;
  genre?: string | null;
}

const BOOK_SALES_TABLE_ID = IS_TESTNET ? 'tblrSSj45M6frGRdM' : 'tblZT0hgK3VYOiHpE';
const MERCH_SALES_TABLE_ID = IS_TESTNET ? 'tblxdambGNlYsrFOv' : 'tblnlo0s0XuBr41H5';
const PUBLICATIONS_TABLE_ID = IS_TESTNET ? 'tblIWidWunE26KkyE' : 'tblgXqb89EtLtmaKw';
const SUBSCRIPTION_PAYMENT_TABLE_ID = IS_TESTNET ? 'tblZ5AOkEi2M2IUSf' : 'tbllIHPWRWXYz2BqQ';
const PLUS_GIFT_SALES_TABLE_ID = IS_TESTNET ? 'tblPVeqCSQYr548XJ' : 'tblknxyekyZ9k4JrU';
// Only the production base rolls payment rows up into a Subscriptions table;
// the testnet base has none, so status writes there are a no-op.
const SUBSCRIPTIONS_TABLE_ID = IS_TESTNET ? '' : 'tbl2SOxYxMU4no8Xx';

// `Published Date` is a date field, so keep only a leading YYYY-MM-DD that is a real day.
// Chain metadata is author-entered, and Airtable rejects the whole write on an impossible date.
export function toAirtablePublishedDate(datePublished: unknown): string | undefined {
  if (typeof datePublished !== 'string') return undefined;
  const date = datePublished.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  if (!date) return undefined;
  // Date.parse rolls 2023-02-30 over to March, so round-trip to catch it.
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString().startsWith(date) ? date : undefined;
}

// For updates: an omitted or empty date leaves the cell alone, matching the Firestore guard,
// but a supplied date that cannot be stored clears it,
// so a book changed from 2023-07-01 to 2023 does not keep the stale full date.
export function toAirtablePublishedDateUpdate(datePublished: unknown): string | null | undefined {
  if (typeof datePublished !== 'string' || !datePublished) return undefined;
  return toAirtablePublishedDate(datePublished) ?? null;
}

let base: Airtable.Base | undefined;

if (!process.env.CI && !TEST_MODE) {
  const airtable = new Airtable({ apiKey: AIRTABLE_API_KEY });
  base = airtable.base(AIRTABLE_BASE_ID);
}

export async function createAirtablePublicationRecord({
  timestamp,
  id,
  name,
  alternativeHeadline,
  description,
  iscnIdPrefix,
  ownerWallet,
  type,
  minPrice,
  maxPrice,
  priceRangeByCurrency,
  imageURL,
  author,
  publisher,
  language,
  keywords = [],
  usageInfo,
  isbn,
  genre,
  datePublished,
  iscnObject,
  iscnContentMetadata,
  metadata,
  isDRMFree = false,
  isHidden = false,
  isPendingReview = false,
  isAdultOnly = false,
  isPlusReadingEnabled = false,
}: CreateAirtablePublicationRecordParams): Promise<void> {
  const normalizedImageURL = parseImageURLFromMetadata(imageURL);

  try {
    if (!base) throw new Error('Airtable base is not initialized');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fields: any = {
      Timestamp: (!Number.isNaN(timestamp.getTime()) ? timestamp : new Date()).toISOString(),
      'Owner Wallet': ownerWallet,
      Type: type,
      ID: id,
      Name: typeof name === 'string' ? name : name.zh,
      Description: typeof description === 'string' ? description : description.zh,
      'Min Price': minPrice,
      'Max Price': maxPrice,
      'DRM-free': isDRMFree,
      'In Library': isPlusReadingEnabled,
    };

    if (normalizedImageURL) {
      fields.Image = [{ url: normalizedImageURL }];
      fields['Image URL'] = normalizedImageURL;
    }

    if (priceRangeByCurrency) {
      for (const [currency, range] of Object.entries(priceRangeByCurrency)) {
        const code = currency.toUpperCase();
        fields[`Min Price ${code}`] = range.min;
        fields[`Max Price ${code}`] = range.max;
      }
    }

    if (author) fields.Author = author;
    if (publisher) fields.Publisher = publisher;
    if (language) fields.Language = language;
    if (keywords?.length) fields.Keywords = keywords;
    if (usageInfo) fields['Usage Info'] = usageInfo;
    if (isbn) fields.ISBN = isbn;
    if (genre) fields.Genre = genre;
    if (typeof alternativeHeadline === 'string' && alternativeHeadline) {
      fields.Subtitle = alternativeHeadline;
    }
    const publishedDate = toAirtablePublishedDate(datePublished);
    if (publishedDate) fields['Published Date'] = publishedDate;

    if (iscnIdPrefix) {
      fields['ISCN Id Prefix'] = iscnIdPrefix;
    }

    if (iscnObject) {
      try {
        fields['ISCN Object'] = JSON.stringify(iscnObject);
      } catch {
        // No-op
      }
    }

    if (iscnContentMetadata) {
      try {
        fields['ISCN Content Metadata'] = JSON.stringify(iscnContentMetadata);
      } catch {
        // No-op
      }
    }

    if (metadata) {
      try {
        fields.Metadata = JSON.stringify(metadata);
      } catch {
        // No-op
      }
    }

    if (isHidden) {
      fields.Hidden = true;
    }
    if (isPendingReview) {
      fields['Pending Review'] = true;
    }
    if (isAdultOnly) {
      fields['Adult Only'] = true;
    }

    const ownerData = await getUserWithCivicLikerPropertiesByWallet(ownerWallet);
    if (ownerData) {
      fields['Owner Liker Id'] = ownerData.user;
      fields['Owner Name'] = ownerData.displayName;
    }

    await base(PUBLICATIONS_TABLE_ID).create([{ fields }], { typecast: true });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(err);
  }
}

export async function queryAirtableForPublication({ query, fields }) {
  try {
    if (!base) throw new Error('Airtable base is not initialized');

    const formattedQueryString = query.replaceAll('"', '').toLowerCase();

    const defaultFieldNames = ['Name', 'Description', 'Owner Name', 'Author', 'Publisher', 'ISBN'];
    const fieldMap = {
      name: 'Name',
      description: 'Description',
      owner: 'Owner Name',
      author: 'Author',
      publisher: 'Publisher',
      isbn: 'ISBN',
    };
    const fieldNames = fields?.map((field) => fieldMap[field]).filter(Boolean) || defaultFieldNames;
    const formulas = fieldNames.map(
      (field) => `IF(SEARCH(LOWER("${formattedQueryString}"), LOWER({${field}})), 1)`,
    );
    const formula = `OR(${formulas.join(', ')})`;
    const res = await base(PUBLICATIONS_TABLE_ID).select({
      fields: [
        'ID',
        'Description',
        'Image URL',
        'ISCN Id Prefix',
        'Max Price',
        'Min Price',
        'Name',
        'Owner Liker Id',
        'Owner Name',
        'Owner Wallet',
        'Timestamp',
        'Type',
        'Product Page URL',
        'Author',
        'ISBN',
        'Adult Only',
      ],
      filterByFormula: formula,
      view: 'All',
    }).firstPage();
    const result = res
      .map((r) => r.fields)
      .map(({
        Timestamp: timestamp,
        'Owner Wallet': ownerWallet,
        'Owner Liker Id': ownerLikerId,
        'Owner Name': ownerName,
        Type: type,
        ID: id,
        Name: name,
        'Image URL': imageUrl,
        'Min Price': minPrice,
        'Max Price': maxPrice,
        Description: description,
        'ISCN Id Prefix': iscnId,
        'Product Page URL': url,
        Author: author,
        Publisher: publisher,
        ISBN: isbn,
        'Adult Only': isAdultOnly,
      }) => ({
        timestamp,
        ownerWallet,
        ownerLikerId,
        ownerName,
        type,
        id,
        name,
        url,
        imageUrl,
        minPrice,
        maxPrice,
        description,
        iscnId,
        author,
        publisher,
        isbn,
        isAdultOnly,
      }));
    return result;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(err);
  }
  return null;
}

async function queryAirtablePublicationRecordById(id: string) {
  if (!base) throw new Error('Airtable base is not initialized');
  const [record] = await base(PUBLICATIONS_TABLE_ID).select({
    maxRecords: 1,
    pageSize: 1,
    view: 'All',
    fields: ['ID'],
    filterByFormula: `{ID} = "${id}"`,
  }).firstPage();
  if (!record) {
    // eslint-disable-next-line no-console
    console.error(`Record with ID ${id} not found in ${PUBLICATIONS_TABLE_ID} table.`);
  }
  return record;
}

export async function updateAirtablePublicationRecord({
  id,
  name,
  alternativeHeadline,
  description,
  iscnIdPrefix,
  ownerWallet,
  type,
  minPrice,
  maxPrice,
  priceRangeByCurrency,
  imageURL,
  author,
  publisher,
  language,
  keywords = [],
  usageInfo,
  isbn,
  genre,
  datePublished,
  iscnObject,
  iscnContentMetadata,
  metadata,
  isDRMFree,
  isHidden,
  isPendingReview,
  isAdultOnly,
  isPlusReadingEnabled,
}: UpdateAirtablePublicationRecordParams): Promise<void> {
  try {
    if (!base) throw new Error('Airtable base is not initialized');
    const record = await queryAirtablePublicationRecordById(id);
    if (!record) {
      // eslint-disable-next-line no-console
      console.error(`Cannot update: Record with ID ${id} not found in ${PUBLICATIONS_TABLE_ID} table.`);
      return;
    }

    const fields: any = { ...record.fields };

    if (ownerWallet) fields['Owner Wallet'] = ownerWallet;
    if (type) fields.Type = type;
    if (name) fields.Name = typeof name === 'string' ? name : name.zh;
    if (description) fields.Description = typeof description === 'string' ? description : description.zh;
    if (imageURL) {
      const normalizedImageURL = parseImageURLFromMetadata(imageURL);
      fields.Image = [{ url: normalizedImageURL }];
      fields['Image URL'] = normalizedImageURL;
    }
    if (minPrice !== undefined) fields['Min Price'] = minPrice;
    if (maxPrice !== undefined) fields['Max Price'] = maxPrice;
    if (priceRangeByCurrency) {
      for (const [currency, range] of Object.entries(priceRangeByCurrency)) {
        const code = currency.toUpperCase();
        fields[`Min Price ${code}`] = range.min;
        fields[`Max Price ${code}`] = range.max;
      }
    }
    if (isDRMFree !== undefined) fields['DRM-free'] = isDRMFree;
    if (isPlusReadingEnabled !== undefined) fields['In Library'] = isPlusReadingEnabled;

    if (author) fields.Author = author;
    if (publisher) fields.Publisher = publisher;
    if (language) fields.Language = language;
    if (keywords === null) fields.Keywords = [];
    else if (keywords.length) fields.Keywords = keywords;
    if (usageInfo) fields['Usage Info'] = usageInfo;
    if (isbn) fields.ISBN = isbn;
    if (genre === null) fields.Genre = null;
    else if (genre) fields.Genre = genre;
    if (typeof alternativeHeadline === 'string' && alternativeHeadline) {
      fields.Subtitle = alternativeHeadline;
    }
    const publishedDate = toAirtablePublishedDateUpdate(datePublished);
    if (publishedDate !== undefined) fields['Published Date'] = publishedDate;

    if (iscnIdPrefix) {
      fields['ISCN Id Prefix'] = iscnIdPrefix;
    }

    if (iscnObject) {
      try {
        fields['ISCN Object'] = JSON.stringify(iscnObject);
      } catch {
        // No-op
      }
    }

    if (iscnContentMetadata) {
      try {
        fields['ISCN Content Metadata'] = JSON.stringify(iscnContentMetadata);
      } catch {
        // No-op
      }
    }

    if (metadata) {
      try {
        fields.Metadata = JSON.stringify(metadata);
      } catch {
        // No-op
      }
    }

    if (isHidden !== undefined) {
      fields.Hidden = isHidden;
    }
    if (isPendingReview !== undefined) {
      fields['Pending Review'] = isPendingReview;
    }
    if (isAdultOnly !== undefined) {
      fields['Adult Only'] = isAdultOnly;
    }

    if (ownerWallet) {
      const ownerData = await getUserWithCivicLikerPropertiesByWallet(ownerWallet);
      if (ownerData) {
        fields['Owner Liker Id'] = ownerData.user;
        fields['Owner Name'] = ownerData.displayName;
      }
    }

    if (Object.keys(fields).length > 0) {
      await base(PUBLICATIONS_TABLE_ID).update(record.id, fields, { typecast: true });
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Failed to update Airtable publication record:', err);
  }
}

export function convertObjectToAirtableLongText(object: any): string {
  try {
    // Convert object to JSON string and limit the length to 100,000 characters
    return JSON.stringify(object).slice(0, 100000);
  } catch {
    return '';
  }
}

function normalizeStripePaymentIntentForAirtableBookSalesRecord(
  {
    classId,
    priceIndex,
    feeInfo,
    pi,
    transfers,
    from: channel,
    stripeFeeAmount,
    stripeFeeCurrency,
  }: {
    classId?: string,
    priceIndex?: number,
    feeInfo: TransactionFeeInfo,
    pi: Stripe.PaymentIntent,
    transfers: Stripe.Transfer[],
    from?: string,
    stripeFeeAmount: number,
    stripeFeeCurrency: string,
  },
) {
  const {
    utmSource,
    utmCampaign,
    utmMedium,
    utmContent,
    utmTerm,
    referrer,
    gaClientId,
    gaSessionId,
  } = pi.metadata;
  const {
    likerLandArtFee: likerLandArtFeeRaw = 0,
    likerLandFeeAmount: calculatedLikerLandFeeRaw = 0,
    likerLandTipFeeAmount: likerLandTipFeeRaw = 0,
    customPriceDiffInDecimal: customPriceDiffRaw = 0,
    channelCommission: channelCommissionRaw = 0,
    likerLandCommission: likerLandCommissionRaw = 0,
  } = feeInfo;

  const date = new Date(pi.created * 1000);

  let customerEmail = '';
  let paymentMethod = 'unknown';
  let balanceTxAmount = 0;
  let balanceTxCurrency: string | undefined;
  let balanceTxExchangeRate: number | undefined;
  let balanceTxNetAmount = 0;
  let stripeFee = 0;
  let applicationFeeAmount = 0;
  let feeTotal = 0;

  if (!pi.latest_charge || typeof pi.latest_charge === 'string') {
    // eslint-disable-next-line no-console
    console.error('Latest charge not found in the payment indent:', pi.id);
  } else {
    customerEmail = pi.latest_charge.billing_details?.email || '';

    const paymentMethodDetails = pi.latest_charge?.payment_method_details;
    if (paymentMethodDetails) {
      paymentMethod = paymentMethodDetails.type;
      if (paymentMethod === 'card' && paymentMethodDetails.card?.brand) {
        paymentMethod = paymentMethodDetails.card.brand;
      }
    }

    const balanceTx = pi.latest_charge.balance_transaction;
    if (!balanceTx || typeof balanceTx === 'string') {
      // eslint-disable-next-line no-console
      console.error('Balance transaction not found in the payment indent:', pi.id);
    } else {
      balanceTxCurrency = balanceTx.currency;
      if (balanceTx.exchange_rate) {
        balanceTxExchangeRate = balanceTx.exchange_rate;
      }
      stripeFee = stripeFeeAmount / 100;

      balanceTxAmount = (feeInfo.priceInDecimal ?? balanceTx.amount) / 100;
      balanceTxNetAmount = balanceTxAmount - stripeFee;

      feeTotal = balanceTx.fee / 100;

      if (pi.application_fee_amount) {
        const applicationFee = pi.latest_charge.application_fee;
        if (!applicationFee || typeof applicationFee === 'string') {
          // eslint-disable-next-line no-console
          console.error('Application fee not found in the payment indent:', pi.id);
        } else {
          // NOTE:
          // Liker Land commission is included in the application fee after the commission fix date
          applicationFeeAmount = applicationFee.amount / 100;
        }
      }
    }
  }

  const editionIndex = priceIndex || 0;

  const hasApplicationFee = !!pi.transfer_data;
  const hasTransferGroup = !!pi.transfer_group;

  const transferredAmount = transfers.length
    ? transfers.reduce((acc, transfer) => {
      const amount = transfer.amount / 100;
      return acc + amount;
    }, 0) : 0;

  // Note: Channel commission must be provided in metadata at checkout
  const channelCommission = (Number(channelCommissionRaw) / 100) || 0;

  const likerLandCommission = (Number(likerLandCommissionRaw) / 100) || 0;

  const likerLandArtFee = (Number(likerLandArtFeeRaw) / 100) || 0;
  const likerLandTipFee = (Number(likerLandTipFeeRaw) / 100) || 0;

  const customPriceDiff = (Number(customPriceDiffRaw) / 100) || 0;

  const likerLandFeeAmount = Number(calculatedLikerLandFeeRaw) / 100 || 0;

  let likerLandFee = 0;
  if (hasTransferGroup) {
    // simplified calculation using commission transfer logic in API
    likerLandFee = likerLandFeeAmount;
  } else if (hasApplicationFee) {
    // NOTE: Application Fee is deprecated
    likerLandFee = applicationFeeAmount
      - stripeFee - likerLandCommission - likerLandArtFee - likerLandTipFee;
  } else {
    likerLandFee = balanceTxAmount * NFT_BOOK_LIKER_LAND_FEE_RATIO;
  }

  const hasPaidChannelCommission = !!transfers?.find((t) => t.metadata?.type === 'channelCommission');
  const hasPaidConnectedWalletCommission = !!transfers?.find((t) => t.metadata?.type === 'connectedWallet');
  const hasPaidArtFee = !!transfers?.find((t) => t.metadata?.type === 'artFee');
  let payableAmount = 0;
  if (hasTransferGroup) {
    if (!hasPaidConnectedWalletCommission) {
      payableAmount = (
        balanceTxAmount
          - stripeFee
          - likerLandFee
          - likerLandCommission
          - likerLandTipFee
      );

      if (hasPaidChannelCommission) {
        payableAmount -= channelCommission;
      }

      if (hasPaidArtFee) {
        payableAmount -= likerLandArtFee;
      }
    } else if (!hasPaidChannelCommission) {
      payableAmount = channelCommission;
    }
  } else if (!hasApplicationFee) {
    payableAmount = balanceTxAmount
      - stripeFee - likerLandFee - likerLandCommission - likerLandArtFee - likerLandTipFee;
  }
  const productId = classId || '';

  return {
    paymentIntentId: pi.id,
    date: date.toISOString(),

    // Payment
    paymentMethod,
    paymentAmount: pi.amount / 100,
    paymentCurrency: pi.currency,
    balanceTxAmount,
    balanceTxCurrency,
    balanceTxExchangeRate,
    balanceTxNetAmount,
    payableAmount,

    // Fee
    feeTotal,
    applicationFee: applicationFeeAmount,
    transferredAmount,
    stripeFee,
    stripeFeeCurrency,
    likerLandFee,
    likerLandArtFee,
    likerLandTipFee,

    customPriceDiff,

    // Commission
    channel,
    likerLandCommission,
    channelCommission,
    hasApplicationFee,

    // Product
    productId,
    editionIndex,

    // Customer info
    customerEmail,

    utmSource,
    utmCampaign,
    utmMedium,
    utmContent,
    utmTerm,
    referrer,
    gaClientId,
    gaSessionId,

    rawData: convertObjectToAirtableLongText(pi),
  };
}

// Merch is not in Publications, so Sales (Merch) names the product in text columns
// instead of the Product link that Sales (Book) uses.
export interface AirtableMerchSalesInfo {
  productName: string;
  isPlusPrice?: boolean;
  shippingCountry?: string;
  shippingCost?: number;
  customerName?: string;
  customerPhone?: string;
}

function getAirtableMerchSalesFields(
  productId: string,
  merch: AirtableMerchSalesInfo,
): Partial<FieldSet> {
  return {
    'Product ID': productId,
    'Product Name': merch.productName,
    'Is Member Price': !!merch.isPlusPrice,
    'Shipping Country': merch.shippingCountry,
    'Shipping Cost': merch.shippingCost,
    'Customer Name': merch.customerName,
    'Customer Phone': merch.customerPhone,
  };
}

export async function createAirtableBookSalesRecordFromStripePaymentIntent({
  pi,
  paymentId,
  classId,
  priceIndex,
  itemIndex = 0,
  transfers,
  quantity = 1,
  feeInfo,
  stripeFeeAmount,
  stripeFeeCurrency,
  from,
  evmWallet,
  coupon,
  cartId,
  isGift,
  merch,
}: {
  pi: Stripe.PaymentIntent,
  paymentId: string,
  classId?: string,
  priceIndex?: number,
  itemIndex?: number,
  transfers: Stripe.Transfer[],
  quantity?: number,
  feeInfo: TransactionFeeInfo,
  stripeFeeAmount: number,
  stripeFeeCurrency: string,
  from?: string,
  evmWallet?: string,
  coupon?: string,
  cartId?: string,
  isGift?: boolean,
  merch?: AirtableMerchSalesInfo,
}): Promise<void> {
  try {
    if (!base) throw new Error('Airtable base is not initialized');
    const record = normalizeStripePaymentIntentForAirtableBookSalesRecord({
      classId,
      priceIndex,
      feeInfo,
      pi,
      transfers,
      from,
      stripeFeeAmount,
      stripeFeeCurrency,
    });
    const fields: Partial<FieldSet> = {
      'Payment Intent ID': record.paymentIntentId,
      'Payment ID': paymentId,
      Date: record.date,
      Channel: record.channel,
      Edition: record.editionIndex,
      Quantity: quantity,
      'Item Index': itemIndex,
      'Customer Email': record.customerEmail,
      'Payment Method': record.paymentMethod,
      'Payment Amount': record.paymentAmount,
      'Payment Currency': record.paymentCurrency,
      'Balance Tx Amount': record.balanceTxAmount,
      'Balance Tx Currency': record.balanceTxCurrency,
      'Balance Tx Net Amount': record.balanceTxNetAmount,
      'Balance Tx Exchange Rate': record.balanceTxExchangeRate,
      'Has Application Fee': record.hasApplicationFee,
      'Stripe Fee': record.stripeFee,
      'Stripe Fee Currency': record.stripeFeeCurrency,
      'Application Fee': record.applicationFee,
      'Payable From Liker Land': record.payableAmount,
      'Liker Land Tx Fee': record.likerLandFee,
      'Liker Land Commission': record.likerLandCommission,
      'Liker Land Art Fee': record.likerLandArtFee,
      'Tip Amount': record.customPriceDiff,
      'Liker Land Tip Fee': record.likerLandTipFee,
      'Channel Commission': record.channelCommission,
      'Transferred Amount': record.transferredAmount,
      'UTM Source': record.utmSource,
      'UTM Campaign': record.utmCampaign,
      'UTM Medium': record.utmMedium,
      'UTM Content': record.utmContent,
      'UTM Term': record.utmTerm,
      'HTTP Referrer': record.referrer,
      'GA Client ID': record.gaClientId,
      'GA Session ID': record.gaSessionId,
      'Raw Data': record.rawData,
      Gifting: !!isGift,
    };
    if (merch) Object.assign(fields, getAirtableMerchSalesFields(record.productId, merch));
    const queries: Promise<any>[] = [
      merch ? Promise.resolve(null) : queryAirtablePublicationRecordById(record.productId),
    ];
    if (evmWallet) {
      fields['Customer Wallet'] = evmWallet;
      queries.push(getUserWithCivicLikerPropertiesByWallet(evmWallet));
    }
    const [publicationRecord, user] = await Promise.all(queries);
    if (publicationRecord) {
      fields.Product = [publicationRecord.id];
    }
    if (user) {
      fields['Customer User ID'] = user.user;
    }
    if (coupon) {
      fields.Coupon = coupon;
    }
    if (cartId) {
      fields['Cart ID'] = cartId;
    }
    const tableId = merch ? MERCH_SALES_TABLE_ID : BOOK_SALES_TABLE_ID;
    await base(tableId).create([{ fields }], { typecast: true });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(err);
  }
}

export async function createAirtableBookSalesRecordFromFreePurchase({
  classId,
  priceIndex,
  paymentId,
  itemIndex = 0,
  quantity = 1,
  from,
  email,
  evmWallet,
  utmSource,
  utmCampaign,
  utmMedium,
  utmContent,
  utmTerm,
  referrer,
  gaClientId,
  gaSessionId,
  coupon,
  cartId,
  rawData,
  merch,
}: {
  classId?: string,
  priceIndex?: number,
  paymentId: string,
  itemIndex?: number,
  quantity?: number,
  from?: string,
  email?: string,
  evmWallet?: string,
  utmSource,
  utmCampaign,
  utmMedium,
  utmContent?: string,
  utmTerm?: string,
  referrer,
  gaClientId,
  gaSessionId,
  coupon?: string,
  cartId?: string,
  rawData?: string,
  merch?: AirtableMerchSalesInfo,
}): Promise<void> {
  try {
    if (!base) throw new Error('Airtable base is not initialized');
    const date = new Date();
    const fields: Partial<FieldSet> = {
      'Payment Intent ID': '',
      'Payment ID': paymentId,
      Date: date.toISOString(),
      Channel: from,
      Edition: priceIndex,
      Quantity: quantity,
      'Item Index': itemIndex,
      'Customer Email': email,
      'Payment Method': 'free',
      'Payment Amount': 0,
      'Payment Currency': 'usd',
      'Balance Tx Amount': 0,
      'Balance Tx Currency': 'usd',
      'Balance Tx Net Amount': 0,
      'Balance Tx Exchange Rate': 0,
      'Has Application Fee': false,
      'Stripe Fee': 0,
      'Stripe Fee Currency': 'usd',
      'Application Fee': 0,
      'Payable From Liker Land': 0,
      'Liker Land Tx Fee': 0,
      'Liker Land Commission': 0,
      'Liker Land Art Fee': 0,
      'Tip Amount': 0,
      'Liker Land Tip Fee': 0,
      'Channel Commission': 0,
      'Transferred Amount': 0,
      'UTM Source': utmSource,
      'UTM Campaign': utmCampaign,
      'UTM Medium': utmMedium,
      'UTM Content': utmContent,
      'UTM Term': utmTerm,
      'HTTP Referrer': referrer,
      'GA Client ID': gaClientId,
      'GA Session ID': gaSessionId,
      'Raw Data': rawData || '',
    };
    const productId = classId || '';
    if (merch) Object.assign(fields, getAirtableMerchSalesFields(productId, merch));
    const queries: Promise<any>[] = [
      merch ? Promise.resolve(null) : queryAirtablePublicationRecordById(productId),
    ];
    if (evmWallet) {
      fields['Customer Wallet'] = evmWallet;
      queries.push(getUserWithCivicLikerPropertiesByWallet(evmWallet));
    }
    const [publicationRecord, user] = await Promise.all(queries);
    if (publicationRecord) {
      fields.Product = [publicationRecord.id];
    }
    if (user) {
      fields['Customer User ID'] = user.user;
    }
    if (coupon) {
      fields.Coupon = coupon;
    }
    if (cartId) {
      fields['Cart ID'] = cartId;
    }
    const tableId = merch ? MERCH_SALES_TABLE_ID : BOOK_SALES_TABLE_ID;
    await base(tableId).create([{ fields }], { typecast: true });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(err);
  }
}

export async function createAirtableSubscriptionPaymentRecord({
  subscriptionId,
  customerId,
  customerEmail,
  customerUserId,
  customerWallet,
  productId,
  priceId,
  priceName,
  price,
  currency,
  balanceTxAmount,
  balanceTxExchangeRate,
  invoiceId,
  couponId,
  couponName,
  since,
  periodInterval,
  periodStartAt,
  periodEndAt,
  isNew,
  isTrial,
  channel,
  utmMedium,
  utmSource,
  utmCampaign,
  utmContent,
  utmTerm,
  fbc,
  referrer,
  giftCartId,
}: {
  subscriptionId: string;
  customerId: string;
  customerEmail: string;
  customerUserId: string;
  customerWallet: string;
  productId?: string;
  periodInterval: string;
  since: number;
  periodStartAt: number;
  periodEndAt: number;
  priceId?: string;
  priceName?: string;
  price?: number;
  currency?: string;
  balanceTxAmount?: number;
  balanceTxExchangeRate?: number;
  invoiceId?: string;
  couponId?: string;
  couponName?: string;
  isNew?: boolean;
  isTrial?: boolean;
  channel?: string;
  utmCampaign?: string;
  utmMedium?: string;
  utmSource?: string;
  utmContent?: string;
  utmTerm?: string;
  fbc?: string;
  referrer?: string;
  giftCartId?: string;
}): Promise<string | undefined> {
  try {
    if (!base) throw new Error('Airtable base is not initialized');
    const fields: Partial<FieldSet> = {
      Date: new Date().toISOString(),
      'Subscription ID': subscriptionId,
      'Customer ID': customerId,
      'Customer Email': customerEmail,
      'Customer User ID': customerUserId,
      'Customer Wallet': customerWallet,
      Since: new Date(since).toISOString(),
      'Product ID': productId,
      'Price ID': priceId || '',
      'Price Name': priceName || '',
      Price: price || 0,
      Currency: currency || 'USD',
      ...(balanceTxAmount != null ? { 'Balance Tx Amount': balanceTxAmount } : {}),
      ...(balanceTxExchangeRate != null ? { 'Balance Tx Exchange Rate': balanceTxExchangeRate } : {}),
      'Invoice ID': invoiceId || '',
      'Coupon ID': couponId || '',
      'Coupon Name': couponName || '',
      'Period Interval': periodInterval,
      'Period Start Date': new Date(periodStartAt).toISOString(),
      'Period End Date': new Date(periodEndAt).toISOString(),
      'Is New': isNew || false,
      'Is Trial': isTrial || false,
      Channel: channel || '',
      'UTM Campaign': utmCampaign || '',
      'UTM Medium': utmMedium || '',
      'UTM Source': utmSource || '',
      'UTM Content': utmContent || '',
      'UTM Term': utmTerm || '',
      // Only sent when set, so a base without these columns still accepts the rest.
      ...(fbc ? { 'FB Click ID': fbc } : {}),
      ...(referrer ? { 'HTTP Referrer': referrer } : {}),
      'Gift Cart ID': giftCartId || '',
    };
    const [record] = await base(SUBSCRIPTION_PAYMENT_TABLE_ID)
      .create([{ fields }], { typecast: true });
    return record.id;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(error);
    return undefined;
  }
}

function toAirtableDate(timestamp: number | null): string | null {
  return timestamp === null ? null : new Date(timestamp * 1000).toISOString();
}

// Airtable clears a cell only on an explicit null;
// undefined is dropped from the payload and leaves the stored date in place.
// Canceled Date is when the user asked to cancel, Ended Date when access ended.
export function buildSubscriptionStatusFields({
  providerStatus,
  canceledAt,
  endedAt,
}: {
  providerStatus?: string;
  canceledAt?: number | null;
  endedAt?: number | null;
}): Record<string, string | null> {
  const fields: Record<string, string | null> = {};
  if (providerStatus !== undefined) fields['Provider Status'] = providerStatus;
  if (canceledAt !== undefined) fields['Canceled Date'] = toAirtableDate(canceledAt);
  if (endedAt !== undefined) fields['Ended Date'] = toAirtableDate(endedAt);
  return fields;
}

export async function updateAirtableSubscriptionStatus({
  subscriptionId,
  providerStatus,
  canceledAt,
  endedAt,
}: {
  subscriptionId: string;
  providerStatus?: string;
  canceledAt?: number | null;
  endedAt?: number | null;
}): Promise<void> {
  try {
    if (!SUBSCRIPTIONS_TABLE_ID) return;
    if (!subscriptionId) return;
    if (!base) throw new Error('Airtable base is not initialized');
    const escapedSubscriptionId = subscriptionId.replace(/'/g, "\\'");
    const [record] = await base(SUBSCRIPTIONS_TABLE_ID)
      .select({
        filterByFormula: `{Subscription ID} = '${escapedSubscriptionId}'`,
        maxRecords: 1,
      })
      .firstPage();
    if (!record) {
      // The row is created by an Airtable automation off the first payment row,
      // so a status webhook can legitimately land before it exists.
      // eslint-disable-next-line no-console
      console.warn(`Airtable subscription record not found for ${subscriptionId}`);
      return;
    }
    const fields = buildSubscriptionStatusFields({ providerStatus, canceledAt, endedAt });
    await base(SUBSCRIPTIONS_TABLE_ID).update(
      [{ id: record.id, fields: fields as unknown as Partial<FieldSet> }],
      { typecast: true },
    );
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(error);
  }
}

export async function createAirtablePlusGiftSalesRecord({
  giftCartId,
  session,
  pi,
  stripeFeeAmount,
  coupon,
  period,
  quantity,
  price,
}: {
  giftCartId: string;
  session: Stripe.Checkout.Session;
  pi?: Stripe.PaymentIntent;
  stripeFeeAmount: number;
  coupon?: string;
  period: string;
  quantity: number;
  price: Stripe.Price;
}): Promise<void> {
  try {
    if (!base) throw new Error('Airtable base is not initialized');
    const metadata = session.metadata || {};
    const fields: Partial<FieldSet> = {
      'Gift Cart ID': giftCartId,
      Date: new Date().toISOString(),
      Status: 'paid',
      Period: period,
      Quantity: quantity,
      'Price ID': price.id,
      'Price Name': price.nickname || '',
      'Customer Email': session.customer_details?.email || undefined,
      'Gift From Name': metadata.giftFromName || '',
      'Gift To Email': metadata.giftToEmail || undefined,
      'Gift To Name': metadata.giftToName || '',
      'Gift Message': metadata.giftMessage || '',
      'Payment Amount': (session.amount_total || 0) / 100,
      'Payment Currency': session.currency || 'usd',
      'Stripe Fee': stripeFeeAmount / 100,
      Coupon: coupon || '',
      'Payment Intent ID': pi?.id || (session.payment_intent as string | null) || '',
      'Checkout Session ID': session.id,
      Channel: metadata.from || '',
      'UTM Source': metadata.utmSource || '',
      'UTM Medium': metadata.utmMedium || '',
      'UTM Campaign': metadata.utmCampaign || '',
      'UTM Content': metadata.utmContent || '',
      'UTM Term': metadata.utmTerm || '',
      'HTTP Referrer': metadata.referrer || '',
      'GA Client ID': metadata.gaClientId || '',
      'GA Session ID': metadata.gaSessionId || '',
      'FB Click ID': metadata.fbc || '',
      'Raw Data': convertObjectToAirtableLongText(session),
    };
    const balanceTx = (pi?.latest_charge as Stripe.Charge | undefined)?.balance_transaction;
    if (balanceTx && typeof balanceTx !== 'string') {
      const balanceTxAmount = balanceTx.amount / 100;
      fields['Balance Tx Amount'] = balanceTxAmount;
      fields['Balance Tx Currency'] = balanceTx.currency;
      if (balanceTx.exchange_rate) fields['Balance Tx Exchange Rate'] = balanceTx.exchange_rate;
      fields['Balance Tx Net Amount'] = balanceTxAmount - stripeFeeAmount / 100;
    }
    const { evmWallet } = metadata;
    if (evmWallet) {
      fields['Customer Wallet'] = evmWallet;
      const user = await getUserWithCivicLikerPropertiesByWallet(evmWallet);
      if (user) fields['Customer User ID'] = user.user;
    }
    await base(PLUS_GIFT_SALES_TABLE_ID).create([{ fields }], { typecast: true });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(error);
  }
}

export async function updateAirtablePlusGiftSalesRecord({
  giftCartId,
  status,
  claimedSubscriptionId,
  claimerEmail,
  claimerUserId,
  claimPaymentRecordId,
}: {
  giftCartId: string;
  status?: 'claimed' | 'error';
  claimedSubscriptionId?: string;
  claimerEmail?: string;
  claimerUserId?: string;
  claimPaymentRecordId?: string;
}): Promise<void> {
  try {
    if (!base) throw new Error('Airtable base is not initialized');
    const escapedGiftCartId = giftCartId.replace(/'/g, "\\'");
    const [record] = await base(PLUS_GIFT_SALES_TABLE_ID)
      .select({
        filterByFormula: `{Gift Cart ID} = '${escapedGiftCartId}'`,
        maxRecords: 1,
      })
      .firstPage();
    if (!record) {
      // Gifts bought before this table existed have no row to update.
      // eslint-disable-next-line no-console
      console.warn(`Airtable plus gift sales record not found for ${giftCartId}`);
      return;
    }
    const fields: Partial<FieldSet> = {};
    if (status) fields.Status = status;
    if (status === 'claimed') {
      fields['Claimed Date'] = new Date().toISOString();
      fields['Claimed Subscription ID'] = claimedSubscriptionId || '';
      fields['Claimer Email'] = claimerEmail || undefined;
      fields['Claimer User ID'] = claimerUserId || '';
    }
    if (claimPaymentRecordId) fields['Claim Payment'] = [claimPaymentRecordId];
    await base(PLUS_GIFT_SALES_TABLE_ID).update(record.id, fields, { typecast: true });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(error);
  }
}

// The view, not this code, decides which subscriptions are attributed to an affiliate.
const AFFILIATE_SUBSCRIPTIONS_VIEW = 'Affiliate';
const AFFILIATE_PAYOUT_TX_FIELD = 'Affiliate Payout Tx';
const SUBSCRIPTION_PAYMENTS_CHUNK_SIZE = 50;

export interface AirtableAffiliateSubscription {
  recordId: string;
  subscriptionId: string;
  subscribedAt: string;
  channel: string;
  status: string;
  paymentRecordIds: string[];
  payoutTx: string;
}

export interface AirtableSubscriptionPayment {
  'Invoice ID'?: string;
  Date?: string;
  'Is Trial'?: boolean;
  'Period Interval'?: string;
  'Period Start Date'?: string;
  'Period End Date'?: string;
  Price?: number;
  Currency?: string;
  'Balance Tx Amount'?: number;
  'Stripe Fee'?: number;
  'Net Profit'?: number;
  'Balance Tx Exchange Rate'?: number;
}

// Unlike the best-effort writers above, the affiliate payout helpers throw:
// a swallowed read would look like an empty batch, and a swallowed write like a finished one.
function getAffiliatePayoutBase(): Airtable.Base {
  if (!base) throw new Error('Airtable base is not initialized');
  if (!SUBSCRIPTIONS_TABLE_ID) {
    throw new ValidationError('AIRTABLE_SUBSCRIPTIONS_TABLE_NOT_CONFIGURED', 501);
  }
  return base;
}

// eslint-disable-next-line max-len
export async function fetchAirtableAffiliateSubscriptions(): Promise<AirtableAffiliateSubscription[]> {
  const records = await getAffiliatePayoutBase()(SUBSCRIPTIONS_TABLE_ID)
    .select({
      view: AFFILIATE_SUBSCRIPTIONS_VIEW,
      fields: ['Subscription ID', 'Created', 'Channel', 'Payments', AFFILIATE_PAYOUT_TX_FIELD, 'Status'],
    })
    .all();
  return records.map((record) => ({
    recordId: record.id,
    subscriptionId: String(record.get('Subscription ID') || ''),
    subscribedAt: String(record.get('Created') || ''),
    channel: String(record.get('Channel') || '').trim(),
    status: String(record.get('Status') || ''),
    paymentRecordIds: (record.get('Payments') as string[] | undefined) || [],
    payoutTx: String(record.get(AFFILIATE_PAYOUT_TX_FIELD) || ''),
  }));
}

export async function fetchAirtableSubscriptionPayments(
  recordIds: string[],
): Promise<Map<string, AirtableSubscriptionPayment>> {
  const paymentsById = new Map<string, AirtableSubscriptionPayment>();
  for (let i = 0; i < recordIds.length; i += SUBSCRIPTION_PAYMENTS_CHUNK_SIZE) {
    const chunk = recordIds.slice(i, i + SUBSCRIPTION_PAYMENTS_CHUNK_SIZE);
    // eslint-disable-next-line no-await-in-loop
    const records = await getAffiliatePayoutBase()(SUBSCRIPTION_PAYMENT_TABLE_ID)
      .select({
        filterByFormula: `OR(${chunk.map((id) => `RECORD_ID()='${id}'`).join(',')})`,
        fields: [
          'Invoice ID', 'Date', 'Is Trial', 'Period Interval',
          'Period Start Date', 'Period End Date', 'Price', 'Currency',
          'Balance Tx Amount', 'Stripe Fee', 'Net Profit', 'Balance Tx Exchange Rate',
        ],
      })
      .all();
    records.forEach((record) => paymentsById.set(record.id, record.fields));
  }
  return paymentsById;
}

export async function updateAirtableAffiliatePayoutTx(
  recordId: string,
  transferId: string,
): Promise<void> {
  await getAffiliatePayoutBase()(SUBSCRIPTIONS_TABLE_ID)
    .update(recordId, { [AFFILIATE_PAYOUT_TX_FIELD]: transferId });
}
