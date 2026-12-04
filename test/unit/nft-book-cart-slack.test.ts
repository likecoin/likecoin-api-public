import {
  describe, it, expect, vi, beforeEach,
} from 'vitest';

const {
  mockBookSalesSlack,
  mockMerchSalesSlack,
} = vi.hoisted(() => ({
  mockBookSalesSlack: vi.fn(),
  mockMerchSalesSlack: vi.fn(),
}));

vi.mock('../../src/util/slack', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  sendNFTBookSalesSlackNotification: mockBookSalesSlack,
  sendMerchSalesSlackNotification: mockMerchSalesSlack,
  sendNFTBookOutOfStockSlackNotification: vi.fn(),
}));

// Book IDs here are not real chain classes, so skip the chain read.
vi.mock('../../src/util/api/likernft/book', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  getNFTClassDataById: vi.fn().mockResolvedValue({ name: 'Book' }),
}));

vi.mock('../../src/util/api/likernft/book/purchase', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  handleStripeConnectedAccount: vi.fn().mockResolvedValue({ transfers: [] }),
}));

vi.mock('../../src/util/airtable', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  createAirtableBookSalesRecordFromStripePaymentIntent: vi.fn(),
  createAirtableBookSalesRecordFromFreePurchase: vi.fn(),
}));

vi.mock('../../src/util/ses', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  sendNFTBookCartPendingClaimEmail: vi.fn().mockResolvedValue(undefined),
  sendNFTBookMerchOrderReceivedEmail: vi.fn().mockResolvedValue(undefined),
  sendNFTBookMerchSaleEmail: vi.fn().mockResolvedValue(undefined),
  sendNFTBookOutOfStockEmail: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/util/api/likernft/book/airdrop', () => ({ payBookPurchaseAirdrop: vi.fn() }));
vi.mock('../../src/util/evm/likeCollective', () => ({ depositLikeCollectiveReward: vi.fn() }));
vi.mock('../../src/util/logServerEvents', () => ({ default: vi.fn() }));

// eslint-disable-next-line import/first
import { formatCartItemsWithInfo, processNFTBookCart } from '../../src/util/api/likernft/book/cart';
// eslint-disable-next-line import/first
import { calculateItemPrices } from '../../src/util/api/likernft/book/price';
// eslint-disable-next-line import/first
import { sumFeeInfo } from '../../src/util/api/likernft/book/payment';
// eslint-disable-next-line import/first
import { likeNFTBookCollection } from '../../src/util/firebase';
// eslint-disable-next-line import/first
import type { NFTBookListingInfo } from '../../src/types/book';

const listing = (classId: string, overrides: Partial<NFTBookListingInfo> = {}) => ({
  classId,
  ownerWallet: '0x4b25758E41f9240C8EB8831cEc7F1a02686387fa',
  name: classId,
  prices: [{
    name: { zh: '原價', en: 'List price' },
    description: { zh: '', en: '' },
    priceInDecimal: 25800,
    stock: 5,
    isAutoDeliver: false,
    sold: 0,
    order: 0,
  }],
  ...overrides,
});

let cartSeq = 0;

async function checkout(classIds: string[]) {
  cartSeq += 1;
  const cartId = `cart_slack_${cartSeq}`;
  const itemInfos = await formatCartItemsWithInfo(classIds.map((classId) => ({
    classId,
    priceIndex: 0,
    quantity: 1,
  })));
  const itemPrices = await calculateItemPrices(itemInfos, 'liker_land');
  await processNFTBookCart(
    {
      itemInfos,
      itemPrices,
      totalFeeInfo: sumFeeInfo(itemPrices),
    },
    {
      cartId,
      paymentId: cartId,
      claimToken: 'token',
      from: 'liker_land',
    },
    {
      amountTotal: 52600,
      email: 'buyer@example.com',
      paymentIntent: { id: 'pi_cart' } as any,
      session: {
        currency: 'usd',
        shipping_cost: { amount_total: 1000 },
        collected_information: {
          shipping_details: { name: 'Buyer', address: { country: 'HK' } },
        },
      } as any,
    },
    null,
  );
  return cartId;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('processNFTBookCart sales notifications', () => {
  it('announces a merch order once, not as a book sale', async () => {
    await likeNFTBookCollection.doc('merch-a').set(listing('merch-a', {
      productType: 'merch',
      availableTerritories: ['HK'],
      nameByLocale: { zh: '周邊 A', en: 'Merch A' },
    }));
    await likeNFTBookCollection.doc('merch-b').set(listing('merch-b', {
      productType: 'merch',
      availableTerritories: ['HK'],
    }));
    const cartId = await checkout(['merch-a', 'merch-b']);
    expect(mockBookSalesSlack).not.toHaveBeenCalled();
    expect(mockMerchSalesSlack).toHaveBeenCalledTimes(1);
    expect(mockMerchSalesSlack).toHaveBeenCalledWith(expect.objectContaining({
      paymentId: cartId,
      paymentIntentId: 'pi_cart',
      email: 'buyer@example.com',
      totalWithCurrency: '526.00 USD',
      shippingCostWithCurrency: '10.00 USD',
      shippingCountry: 'HK',
      items: [
        expect.objectContaining({ classId: 'merch-a', productName: '周邊 A', quantity: 1 }),
        expect.objectContaining({ classId: 'merch-b', quantity: 1 }),
      ],
    }));
  });

  it('still announces each paid book as a book sale', async () => {
    await likeNFTBookCollection.doc('book-a').set(listing('book-a'));
    await likeNFTBookCollection.doc('book-b').set(listing('book-b'));
    const cartId = await checkout(['book-a', 'book-b']);
    expect(mockMerchSalesSlack).not.toHaveBeenCalled();
    expect(mockBookSalesSlack).toHaveBeenCalledTimes(2);
    expect(mockBookSalesSlack).toHaveBeenCalledWith(expect.objectContaining({
      classId: 'book-a',
      paymentId: cartId,
      priceWithCurrency: '258 USD',
      method: 'Fiat',
      from: 'liker_land',
    }));
  });
});
