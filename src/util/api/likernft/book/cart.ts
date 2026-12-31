import crypto from 'crypto';
import uuidv4 from 'uuid/v4';
import Stripe from 'stripe';

import {
  getBookProductType, getNFTClassDataById, getNFTBookInfo, isNonNFTProduct, isShippedProduct,
} from '.';
import {
  MAXIMUM_CUSTOM_PRICE_IN_DECIMAL,
  NFT_BOOK_DEFAULT_FROM_CHANNEL,
  STRIPE_PAYMENT_INTENT_EXPAND_OBJECTS,
  PUBSUB_TOPIC_MISC,
  NFT_BOOK_TEXT_DEFAULT_LOCALE,
  PLUS_YEARLY_PRICE,
  SUPPORTED_PLUS_CURRENCIES,
  type SupportedPlusCurrency,
} from '../../../../constant';
import { ValidationError } from '../../../ValidationError';
import { getBook3CartURL, getBook3NFTClaimPageURL, getBook3NFTGiftPageURL } from '../../../liker-land';
import { parseImageURLFromMetadata } from '../metadata';
import {
  formatStripeCheckoutSession,
  createNewNFTBookPayment,
  processNFTBookPurchaseTxUpdate,
  handleStripeConnectedAccount,
  processNFTBookPurchaseTxGet,
  claimNFTBook,
  calculateItemPrices,
  checkIsFromLikerLand,
} from './purchase';
import {
  assertClaimable,
  buildBasePaymentPayload,
  BookPaymentGiftInfo,
  calculateItemFeeInfo,
  sumFeeInfo,
} from './payment';
import { depositLikeCollectiveReward } from '../../../evm/likeCollective';
import { payBookPurchaseAirdrop } from './airdrop';
import { getLIKEPrice } from '../likePrice';
import {
  admin,
  db,
  FieldValue,
  likeNFTBookCartCollection,
  likeNFTBookCollection,
  userCollection,
} from '../../../firebase';
import { getStripeClient, getStripeFeeFromCheckoutSession, getStripePromotionCodesFromCheckoutSession } from '../../../stripe';
import {
  type AirtableMerchSalesInfo,
  convertObjectToAirtableLongText,
  createAirtableBookSalesRecordFromFreePurchase,
  createAirtableBookSalesRecordFromStripePaymentIntent,
} from '../../../airtable';
import {
  sendMerchSalesSlackNotification,
  sendNFTBookOutOfStockSlackNotification,
  sendNFTBookSalesSlackNotification,
  type MerchSalesSlackItem,
} from '../../../slack';
import publisher from '../../../gcloudPub';
import { type IntercomUserCustomAttributes, updateIntercomUserAttributes } from '../../../intercom';
import {
  sendNFTBookCartGiftPendingClaimEmail,
  sendNFTBookCartPendingClaimEmail,
  sendNFTBookMerchOrderReceivedEmail,
  sendNFTBookMerchSaleEmail,
  sendNFTBookOutOfStockEmail,
  sendPlusBookPromoCodeEmail,
  sendPlusBookPromoGiftEmail,
} from '../../../ses';
import { createPlusGiftCart } from '../../plus/gift';
import logServerEvents from '../../../logServerEvents';
import { getBookUserInfoFromWallet, getBookUserInfoFromLikerId } from './user';
import { normalizeLikerId, sanitizeFrom } from '../../../ValidationHelper';
import {
  SLACK_OUT_OF_STOCK_NOTIFICATION_THRESHOLD,
  LIKER_PLUS_20_COUPON_ID,
  LIKER_PLUS_BOOK_PROMO_COUPON_CODE,
} from '../../../../../config/config';
import {
  CartItem, CartItemWithInfo, ItemPriceInfo, TransactionFeeInfo,
} from './type';
import type { BookPurchaseData, NFTBookListingInfo } from '../../../../types/book';
import { isLikeNFTClassId } from '../../../cosmos/nft';
import { resolveLocale } from '../../../../locales';
import { getUserWithCivicLikerPropertiesByWallet, fetchUserInfoByEmail } from '../../users';
import { getCustomerType, getPaymentUpdateFields } from '../../users/payment';

export async function createNewNFTBookCartPayment(cartId: string, paymentId: string, {
  type,
  email = '',
  claimToken,
  sessionId = '',
  from = '',
  giftInfo,
  itemPrices,
  itemInfos,
  feeInfo,
  coupon,
  ipCountry,
}: {
  type: string;
  email?: string;
  claimToken: string;
  sessionId?: string;
  from?: string;
  giftInfo?: BookPaymentGiftInfo;
  itemPrices: ItemPriceInfo[];
  itemInfos: CartItemWithInfo[];
  feeInfo: TransactionFeeInfo,
  coupon?: string,
  ipCountry?: string,
}): Promise<void> {
  const classIdsWithPrice = itemPrices.filter((item) => !!item.classId).map((item) => ({
    classId: item.classId,
    priceIndex: item.priceIndex,
    quantity: item.quantity,
    price: item.priceInDecimal / 100,
    priceInDecimal: item.priceInDecimal,
    originalPriceInDecimal: item.originalPriceInDecimal,
  }));
  const classIds = classIdsWithPrice.map((item) => item.classId);
  const {
    stripeFeeAmount: totalStripeFeeAmount = 0,
    priceInDecimal: totalPriceInDecimal = 0,
    originalPriceInDecimal: totalOriginalPriceInDecimal = 0,
  } = feeInfo;
  const payload: any = {
    ...buildBasePaymentPayload({
      type,
      email,
      claimToken,
      sessionId,
      from,
      priceInDecimal: totalPriceInDecimal,
      originalPriceInDecimal: totalOriginalPriceInDecimal,
      coupon,
      ipCountry,
      giftInfo,
    }),
    itemPrices,
    classIds,
    classIdsWithPrice,
    feeInfo,
  };
  await likeNFTBookCartCollection.doc(cartId).create(payload);
  await Promise.all(itemPrices.map((item, index) => {
    const {
      from: itemFrom,
      priceName = '',
    } = itemInfos[index];
    const {
      classId,
      priceIndex,
      quantity = 1,
      priceInDecimal,
      originalPriceInDecimal,
    } = item;
    const itemFeeInfo = calculateItemFeeInfo(item, {
      totalStripeFeeAmount,
      totalPriceInDecimal,
    });
    if (classId && priceIndex !== undefined) {
      return createNewNFTBookPayment(classId, paymentId, {
        type,
        cartId,
        email,
        claimToken,
        sessionId,
        priceInDecimal,
        originalPriceInDecimal,
        coupon,
        quantity,
        priceName,
        priceIndex,
        giftInfo,
        from: itemFrom || from,
        itemPrices: [item],
        feeInfo: itemFeeInfo,
        ipCountry,
      });
    }
    throw new ValidationError('ITEM_ID_NOT_SET');
  }));
}

export async function claimNFTBookCart(
  cartId: string,
  {
    message,
    wallet,
    token,
    loginMethod,
  }: {
    message: string,
    wallet: string,
    token: string,
    loginMethod?: string,
  },
  req,
) {
  const cartRef = likeNFTBookCartCollection.doc(cartId);

  const cartData = await db.runTransaction(async (t: admin.firestore.Transaction) => {
    const cartDoc = await t.get(cartRef);
    if (!cartDoc.exists) throw new ValidationError('CART_ID_NOT_FOUND');
    const docData = cartDoc.data();
    if (!docData) throw new ValidationError('CART_ID_NOT_FOUND');
    assertClaimable(docData, { token, wallet }, 'CART');

    t.update(cartRef, {
      status: 'pending',
      wallet,
    });
    return docData;
  });

  const {
    status: oldStatus,
    email,
    classIds = [],
    classIdsWithPrice = [],
    claimedClassIds = [],
  } = cartData;

  const unclaimedClassIds: string[] = classIds.filter((id) => !claimedClassIds.includes(id));
  const errors: any = [];
  const newClaimedNFTs: any = [];
  for (const classId of unclaimedClassIds) {
    try {
      const { nftId } = await claimNFTBook(
        classId,
        cartId,
        {
          message, wallet, token, loginMethod,
        },
        req,
      );
      newClaimedNFTs.push({ classId, nftId });
      await cartRef.update({ claimedClassIds: FieldValue.arrayUnion(classId) });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(err);
      errors.push({ classId, error: (err as Error).toString() });
    }
  }

  const allItemsAutoClaimed = newClaimedNFTs.filter(
    (nft) => nft.nftId !== undefined,
  ).length === unclaimedClassIds.length;
  if (!errors.length) {
    await cartRef.update({
      status: allItemsAutoClaimed ? 'completed' : 'pending',
      wallet,
      isPendingClaim: false,
      errors: FieldValue.delete(),
      loginMethod: loginMethod || '',
    });
  } else {
    await cartRef.update({
      status: oldStatus,
      wallet,
      errors,
      loginMethod: loginMethod || '',
    });
  }

  // Cart items skip per-class Intercom updates in claimNFTBook; send one
  // aggregate update per cart claim here so manual claims are covered too.
  // Derive flags from successfully claimed items only so Intercom state does
  // not diverge from reality when some item claims fail in the loop above.
  const claimedClassIdSet = new Set([
    ...claimedClassIds,
    ...newClaimedNFTs.map((nft) => nft.classId),
  ]);
  const claimedItems = classIdsWithPrice.filter((item) => claimedClassIdSet.has(item.classId));
  const hasFreeBooks = claimedItems.some((item) => item.priceInDecimal === 0);
  const hasPaidBooks = claimedItems.some((item) => item.priceInDecimal > 0);
  if (hasFreeBooks || hasPaidBooks) {
    const attributes: IntercomUserCustomAttributes = {};
    if (hasFreeBooks) attributes.has_claimed_free_book = true;
    if (hasPaidBooks) attributes.has_purchased_paid_book = true;
    try {
      const userInfo = await getUserWithCivicLikerPropertiesByWallet(wallet);
      const likerId = userInfo?.user;
      if (likerId) {
        await updateIntercomUserAttributes(likerId, attributes);
      } else {
        // eslint-disable-next-line no-console
        console.warn(`Could not update Intercom user attributes: likerId not found for wallet ${wallet}`);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('Failed to update Intercom attributes for cart claim:', err);
    }
  }

  return {
    email,
    classIds: claimedClassIds,
    newClaimedNFTs,
    allItemsAutoClaimed,
    errors,
  };
}

type ProcessNFTBookCartInput = {
  itemInfos: CartItemWithInfo[];
  itemPrices: ItemPriceInfo[];
  totalFeeInfo: TransactionFeeInfo;
  coupon?: string;
};

type ProcessNFTBookCartMeta = {
  cartId: string;
  paymentId: string;
  sessionId?: string;
  userAgent?: string;
  clientIp?: string;
  ipCountry?: string;
  referrer?: string;
  fbClickId?: string;
  fbp?: string;
  fbc?: string;
  utmSource?: string;
  utmCampaign?: string;
  utmMedium?: string;
  utmContent?: string;
  utmTerm?: string;
  gaClientId?: string;
  gaSessionId?: string;
  claimToken: string;
  from?: string;
  giftToEmail?: string;
  giftToName?: string;
  giftMessage?: string;
  giftFromName?: string;
  evmWallet?: string;
  language?: string;
  isPlusGiftCart?: boolean;
};

type ProcessNFTBookCartPayment = {
  amountTotal: number | null;
  email: string | null;
  paymentIntent?: Stripe.PaymentIntent | null;
  session?: Stripe.Checkout.Session;
};

export async function processNFTBookCart(
  {
    itemInfos,
    itemPrices,
    totalFeeInfo,
    coupon = '',
  }: ProcessNFTBookCartInput,
  {
    cartId,
    paymentId,
    sessionId,
    userAgent,
    clientIp,
    ipCountry,
    referrer,
    fbClickId,
    fbp,
    fbc,
    utmSource,
    utmCampaign,
    utmMedium,
    utmContent,
    utmTerm,
    gaClientId,
    gaSessionId,
    claimToken,
    from,
    giftToEmail,
    giftToName,
    giftMessage,
    giftFromName,
    evmWallet,
    language,
    isPlusGiftCart,
  }: ProcessNFTBookCartMeta,
  {
    amountTotal,
    email,
    paymentIntent,
    session,
  }: ProcessNFTBookCartPayment,
  req: any,
) {
  await createNewNFTBookCartPayment(cartId, paymentId, {
    type: 'stripe',
    claimToken,
    sessionId,
    giftInfo: (giftToEmail && giftToName && giftFromName) ? {
      toEmail: giftToEmail,
      toName: giftToName,
      fromName: giftFromName,
      message: giftMessage,
    } : undefined,
    from,
    itemInfos,
    itemPrices,
    feeInfo: totalFeeInfo,
    coupon,
    ipCountry,
  });

  try {
    // eslint-disable-next-line no-use-before-define
    const shipping = getMerchShippingFromSession(session);
    // eslint-disable-next-line no-use-before-define
    const infos = await processNFTBookCartPurchase({
      cartId,
      email,
      paymentId,
      shipping,
    });
    const {
      classInfos,
      txData: cartData,
    } = infos;
    // Carts are single product type (assertSingleProductTypeCart).
    const isNonNFTCart = classInfos.some((info) => isNonNFTProduct(info.listingData));
    const isShippedCart = classInfos.some((info) => isShippedProduct(info.listingData));
    const {
      isGift: cartIsGift,
      giftInfo: cartGiftInfo,
    } = cartData as any;

    let chargeId: string | undefined;
    if (paymentIntent) {
      chargeId = typeof paymentIntent.latest_charge === 'string' ? paymentIntent.latest_charge : paymentIntent.latest_charge?.id;
    }

    const infoList = classInfos;
    const firstMerchItemIndex = infoList.findIndex((info) => isNonNFTProduct(info.listingData));
    const bookNames: string[] = [];
    const merchSlackItems: MerchSalesSlackItem[] = [];
    let promoOwnerLikerId: string | undefined;
    let promoOwnerDisplayName: string | undefined;
    let promoOwnerVoices: { name: string; language?: string }[] | undefined;
    const promoOwnerLikerIds = new Set<string>();
    for (let itemIndex = 0; itemIndex < infoList.length; itemIndex += 1) {
      const info = infoList[itemIndex];
      const {
        classId,
        listingData,
        txData,
      } = info;
      const {
        connectedWallets,
        ownerWallet,
        prices,
      } = listingData;
      const {
        price,
        quantity,
        priceIndex,
        priceName,
        isGift,
        feeInfo,
        from: itemFrom,
      } = txData;
      const { stock, isAutoDeliver } = prices?.[priceIndex] || {};
      const isOutOfStock = !isAutoDeliver && stock <= 0;
      const {
        priceInDecimal,
        stripeFeeAmount,
        channelCommission,
        likerLandArtFee,
        royaltyToSplit,
      } = feeInfo as TransactionFeeInfo;
      const bookId = classId;
      const bookData = await getNFTBookInfo(classId);
      const bookName = bookData?.name?.[NFT_BOOK_TEXT_DEFAULT_LOCALE] || bookData?.name || bookId;
      bookNames.push(bookName);
      const { transfers } = await handleStripeConnectedAccount(
        {
          classId,
          priceIndex,
          paymentId,
          ownerWallet,
          bookName,
          buyerEmail: email,
          paymentIntentId: paymentIntent?.id,
        },
        {
          amountTotal: priceInDecimal,
          chargeId,
          channelCommission,
          likerLandArtFee,
          royaltyToSplit,
          stripeFeeAmount,
        },
        { connectedWallets, from: itemFrom },
      );

      const ownerInfo = await getBookUserInfoFromWallet(ownerWallet);
      const ownerLikerInfo = ownerInfo?.likerUserInfo;
      if (
        (listingData as any)?.plusPromoEnabled === true
        && ownerLikerInfo?.user
      ) {
        promoOwnerLikerIds.add(ownerLikerInfo.user);
        if (!promoOwnerLikerId) {
          promoOwnerLikerId = ownerLikerInfo.user;
          promoOwnerDisplayName = ownerLikerInfo.displayName;
          const ownerAffiliateConfig = ownerInfo?.bookUserInfo?.affiliateConfig;
          if (ownerAffiliateConfig?.active && ownerAffiliateConfig.customVoices?.length) {
            promoOwnerVoices = ownerAffiliateConfig.customVoices
              .filter((v): v is typeof v & { name: string } => !!v.name)
              .map((v) => ({
                name: v.name,
                language: v.language,
              }));
          }
        }
      }
      const ownerEmail = ownerLikerInfo?.isEmailVerified
        ? ownerLikerInfo?.email
        : undefined;

      // Deposit like collective reward if applicable
      try {
        const { customPriceDiffInDecimal = 0 } = feeInfo as TransactionFeeInfo;
        // The reward is deposited against the NFT class, which non-NFT products lack.
        if (feeInfo && !txData.likeCollectiveRewardTxHash && !isNonNFTCart) {
          const likePrice = await getLIKEPrice();
          const rewardTxHash = await depositLikeCollectiveReward(
            classId,
            priceInDecimal,
            customPriceDiffInDecimal,
            likePrice,
          );

          if (rewardTxHash) {
            await likeNFTBookCollection.doc(classId)
              .collection('transactions')
              .doc(paymentId)
              .update({
                likeCollectiveRewardTxHash: rewardTxHash,
              });
          }
        }
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error(
          `Failed to deposit LikeCollective reward for classId ${classId}:`,
          error,
        );
      }

      // eslint-disable-next-line no-use-before-define
      const merch = getAirtableMerchSalesInfo({
        listingData,
        name: bookName,
        isPlusPrice: itemInfos[itemIndex]?.isPlusPrice,
        session,
        hasShippingCost: itemIndex === firstMerchItemIndex,
      });
      if (merch) {
        merchSlackItems.push({
          classId,
          productName: merch.productName,
          priceName,
          quantity,
          unitPriceWithCurrency: `${price} USD`,
          isPlusPrice: merch.isPlusPrice,
        });
      }
      const notifications: Promise<any>[] = [
        price > 0 && !merch ? sendNFTBookSalesSlackNotification({
          classId,
          bookName,
          paymentId,
          email,
          priceName,
          priceWithCurrency: `${price} USD`,
          method: 'Fiat',
          from,
        }) : Promise.resolve(),
        paymentIntent
          ? createAirtableBookSalesRecordFromStripePaymentIntent({
            pi: paymentIntent,
            paymentId,
            classId,
            priceIndex,
            itemIndex,
            stripeFeeAmount,
            stripeFeeCurrency: 'USD',
            from,
            evmWallet,
            quantity,
            feeInfo,
            transfers,
            coupon,
            cartId,
            isGift,
            merch,
          }) : createAirtableBookSalesRecordFromFreePurchase({
            classId,
            priceIndex,
            paymentId,
            itemIndex,
            quantity,
            from,
            email: email || undefined,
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
            rawData: convertObjectToAirtableLongText(session),
            merch,
          }),
        publisher.publish(PUBSUB_TOPIC_MISC, req, {
          logType: 'BookNFTPurchaseComplete',
          type: 'stripe',
          paymentId,
          classId,
          priceName,
          priceIndex,
          price,
          amountUSD: price,
          customPriceDiff: (feeInfo.customPriceDiffInDecimal || 0) / 100,
          quantity,
          email,
          evmWallet,
          fromChannel: from,
          sessionId,
          stripeFeeAmount,
          coupon,
          isGift,
          utmCampaign,
          utmSource,
          utmMedium,
          utmContent,
          utmTerm,
        }),
      ];
      if (!isAutoDeliver && stock <= SLACK_OUT_OF_STOCK_NOTIFICATION_THRESHOLD) {
        notifications.push(sendNFTBookOutOfStockSlackNotification({
          classId,
          className: bookName,
          priceName,
          priceIndex,
          email: ownerEmail || '',
          wallet: ownerWallet,
          stock,
        }));
      }
      if (isShippedCart) {
        notifications.push(sendNFTBookMerchSaleEmail({
          email: ownerEmail,
          classId,
          paymentId,
          productName: bookName,
          quantity,
          buyerEmail: email || undefined,
          shippingDetails: shipping.shippingDetails,
          language: ownerLikerInfo?.locale || 'zh',
        // eslint-disable-next-line no-console
        }).catch((err) => console.error(err)));
      }
      if (isOutOfStock) {
        const ownerLocale = ownerLikerInfo?.locale || 'zh';
        notifications.push(sendNFTBookOutOfStockEmail({
          email: ownerEmail,
          classId,
          bookName,
          priceName,
          language: ownerLocale,
        // eslint-disable-next-line no-console
        }).catch((err) => console.error(err)));
      }
      await Promise.all(notifications);
    }

    if (merchSlackItems.length) {
      const sessionCurrency = (session?.currency || 'usd').toUpperCase();
      const shippingCost = session?.shipping_cost?.amount_total;
      await sendMerchSalesSlackNotification({
        paymentId,
        paymentIntentId: paymentIntent?.id,
        email,
        items: merchSlackItems,
        totalWithCurrency: `${((amountTotal || 0) / 100).toFixed(2)} ${sessionCurrency}`,
        shippingCostWithCurrency: shippingCost ? `${(shippingCost / 100).toFixed(2)} ${sessionCurrency}` : undefined,
        shippingCountry: shipping.shippingDetails?.address?.country || undefined,
        from,
      });
    }

    // Buyer LIKE airdrop on the cart total. Keyed on the cart, not per item, and
    // paid to the checkout wallet; guests who claim later are out of scope.
    await payBookPurchaseAirdrop({
      cartId,
      wallet: evmWallet,
      feeInfo: totalFeeInfo,
      email,
    });

    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'BookNFTPurchaseCaptured',
      paymentId,
      email,
      evmWallet,
      cartId,
      price: (amountTotal || 0) / 100,
      amountUSD: (amountTotal || 0) / 100,
      customPriceDiff: totalFeeInfo.customPriceDiffInDecimal / 100,
      sessionId,
      numberOfItems: infoList.length,
      quantity: infoList.reduce((acc, item) => acc + item.txData.quantity, 0),
      isGift: cartIsGift,
      utmCampaign,
      utmSource,
      utmMedium,
      utmContent,
      utmTerm,
    });
    let buyerLocale: string | undefined;
    let buyerDisplayName = '';
    const [buyerUserInfo] = await Promise.all([
      evmWallet ? getUserWithCivicLikerPropertiesByWallet(evmWallet) : null,
      email ? fetchUserInfoByEmail(email).then((info) => {
        buyerLocale = info.locale;
        buyerDisplayName = info.displayName;
      }).catch(() => { /* ignore */ }) : undefined,
    ]);
    // Checkout language wins: the buyer's stored locale is seeded from geo detection
    // at registration and never refreshed, so it is the weaker signal.
    const emailLanguage = resolveLocale(language, buyerLocale);
    // eslint-disable-next-line no-use-before-define
    const promoNames = getPlusPromoNamesByPeriod(infoList, bookNames);

    if (isNonNFTCart) {
      // Nothing to claim; confirm the order and the address it ships to instead.
      if (email && isShippedCart) {
        await sendNFTBookMerchOrderReceivedEmail({
          email,
          paymentId,
          items: infoList.map((info, index) => ({
            name: bookNames[index],
            quantity: info.txData.quantity,
          })),
          amountTotal: amountTotal || 0,
          currency: session?.currency || 'usd',
          shippingDetails: shipping.shippingDetails,
          displayName: buyerDisplayName,
          language: emailLanguage,
        // A failed email must not flag an already paid order as errored.
        // eslint-disable-next-line no-console
        }).catch((err) => console.error(err));
      }
    } else if (cartIsGift && cartGiftInfo) {
      const {
        fromName,
        toName,
        toEmail,
        message,
      } = cartGiftInfo;
      let recipientLocale: string | undefined;
      try {
        if (toEmail) {
          const recipientInfo = await fetchUserInfoByEmail(toEmail);
          if (recipientInfo.locale) recipientLocale = recipientInfo.locale;
        }
      } catch { /* ignore */ }
      await sendNFTBookCartGiftPendingClaimEmail({
        fromName,
        toName,
        toEmail,
        message,
        cartId,
        bookNames,
        paymentId,
        claimToken,
        language: recipientLocale || language || 'zh',
      });
    } else {
      await sendNFTBookCartPendingClaimEmail({
        cartId,
        bookNames,
        paymentId,
        claimToken,
        displayName: buyerDisplayName,
        language: emailLanguage,
      });

      // Send Plus promo code email for self-purchases of promo-eligible books.
      // Skip silently if we can't verify the buyer isn't already a Plus subscriber.
      // Also skip when the cart is a gift book issued from a Plus subscription,
      // since the buyer is already Plus.
      if (email && LIKER_PLUS_BOOK_PROMO_COUPON_CODE && !isPlusGiftCart) {
        const promoBookNames = promoNames.month;
        if (promoBookNames.length > 0) {
          try {
            if (!buyerUserInfo?.isLikerPlus) {
              const paymentCurrency = paymentIntent?.currency?.toLowerCase();
              const promoCurrency = (SUPPORTED_PLUS_CURRENCIES as readonly string[])
                .includes(paymentCurrency || '')
                ? (paymentCurrency as SupportedPlusCurrency)
                : undefined;
              const voiceLangPrefix = emailLanguage === 'en' ? 'en' : 'zh';
              const isSinglePromoOwner = promoOwnerLikerIds.size === 1;
              const matchedVoice = isSinglePromoOwner
                ? (promoOwnerVoices?.find(
                  (v) => v.language?.toLowerCase().startsWith(voiceLangPrefix),
                ) || promoOwnerVoices?.[0])
                : undefined;
              await sendPlusBookPromoCodeEmail({
                email,
                code: LIKER_PLUS_BOOK_PROMO_COUPON_CODE,
                bookNames: promoBookNames,
                displayName: buyerDisplayName,
                ownerDisplayName: isSinglePromoOwner ? promoOwnerDisplayName : undefined,
                voiceName: matchedVoice?.name,
                language: emailLanguage,
                currency: promoCurrency,
                fromLikerId: isSinglePromoOwner ? promoOwnerLikerId : undefined,
              });
              publisher.publish(PUBSUB_TOPIC_MISC, req, {
                logType: 'PlusBookPromoCodeEmailSent',
                paymentId,
                cartId,
                email,
                evmWallet,
                bookNames: promoBookNames,
              });
            }
          } catch (promoErr) {
            // eslint-disable-next-line no-console
            console.error('Failed to send Plus promo code email:', promoErr);
          }
        }
      }
    }
    // A yearly promo is a real gift cart rather than a coupon, so it applies
    // to merch too. Gift carts skip it: the recipient is not the buyer.
    if (email && !cartIsGift && !isPlusGiftCart && promoNames.year.length > 0
      && !buyerUserInfo?.isLikerPlus) {
      try {
        // eslint-disable-next-line no-use-before-define
        await grantPlusPromoGift({
          email,
          displayName: buyerDisplayName,
          productNames: promoNames.year,
          cartId,
          paymentId,
          sessionId: sessionId || '',
          ipCountry,
          language: emailLanguage,
        });
        publisher.publish(PUBSUB_TOPIC_MISC, req, {
          logType: 'PlusBookPromoGiftCreated',
          paymentId,
          cartId,
          email,
          evmWallet,
          bookNames: promoNames.year,
        });
      } catch (promoErr) {
        // eslint-disable-next-line no-console
        console.error('Failed to grant Plus promo gift:', promoErr);
      }
    }

    await logServerEvents('Purchase', {
      email: email || undefined,
      items: infoList.map((item) => ({
        productId: item.classId,
        priceIndex: item.txData.priceIndex,
        quantity: item.txData.quantity,
      })),
      userAgent,
      clientIp,
      value: (amountTotal || 0) / 100,
      currency: (session?.currency || 'usd').toUpperCase(),
      paymentId,
      referrer,
      fbClickId,
      fbp,
      fbc,
      evmWallet,
      gaClientId,
      gaSessionId,
      customerType: getCustomerType(buyerUserInfo),
    });

    if (buyerUserInfo && (amountTotal || 0) > 0) {
      await userCollection.doc(buyerUserInfo.user)
        .update(getPaymentUpdateFields(!!buyerUserInfo.firstPaidAt));
    }

    // Attempt to claim the cart immediately if the user is logged in
    // Skip auto-claim for gifts — the receiver should claim via the email link
    if (evmWallet && !cartIsGift && !isNonNFTCart) {
      const {
        allItemsAutoClaimed,
      } = await claimNFTBookCart(
        cartId,
        {
          message: '',
          wallet: evmWallet,
          token: claimToken,
          loginMethod: 'autoClaim',
        },
        req,
      );

      publisher.publish(PUBSUB_TOPIC_MISC, req, {
        logType: 'BookCartClaimed',
        cartId,
        wallet: evmWallet,
        email,
        loginMethod: 'autoClaim',
        allItemsAutoClaimed,
      });
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(err);
    const errorMessage = (err as Error).message;
    const errorStack = (err as Error).stack;
    if (errorMessage !== 'PAYMENT_ALREADY_PROCESSED') {
      publisher.publish(PUBSUB_TOPIC_MISC, req, {
        logType: 'BookNFTPurchaseError',
        type: 'stripe',
        paymentId,
        cartId,
        email,
        error: (err as Error).toString(),
        errorMessage,
        errorStack,
      });
      await likeNFTBookCartCollection.doc(cartId).update({
        status: 'error',
        email: email || undefined,
      });
    }
  }
}

// Splits promo-flagged items by what the buyer gets: the monthly coupon
// email (default) or a yearly Plus gift cart (`plusPromoPeriod: 'year'`).
export function getPlusPromoNamesByPeriod(
  items: { listingData?: Pick<NFTBookListingInfo, 'plusPromoEnabled' | 'plusPromoPeriod'> }[],
  names: string[],
): { month: string[]; year: string[] } {
  const month: string[] = [];
  const year: string[] = [];
  items.forEach((item, idx) => {
    if (item.listingData?.plusPromoEnabled !== true) return;
    (item.listingData.plusPromoPeriod === 'year' ? year : month).push(names[idx]);
  });
  return { month, year };
}

// The buyer is both payer and recipient, so the gift cart is keyed on the
// book payment and claimed through the regular Plus gift page.
export async function grantPlusPromoGift({
  email,
  displayName,
  productNames,
  cartId,
  paymentId,
  sessionId,
  ipCountry,
  language,
}: {
  email: string;
  displayName: string;
  productNames: string[];
  cartId: string;
  paymentId: string;
  sessionId: string;
  ipCountry?: string;
  language: string;
}) {
  const claimToken = crypto.randomBytes(32).toString('hex');
  await createPlusGiftCart({
    email,
    period: 'yearly',
    quantity: 1,
    giftInfo: {
      fromName: '3ook.com',
      toName: displayName,
      toEmail: email,
      message: '',
    },
    paymentId,
    sessionId,
    claimToken,
    ipCountry,
  });
  try {
    await sendPlusBookPromoGiftEmail({
      email,
      productNames,
      displayName,
      cartId,
      paymentId,
      claimToken,
      language,
    });
  } catch (err) {
    // The cart exists but the buyer has no link to it; log enough to resend by hand.
    // eslint-disable-next-line no-console
    console.error(`Failed to email Plus promo gift ${paymentId} to ${email} (token ${claimToken}):`, err);
  }
}

export async function processNFTBookCartPurchase({
  cartId,
  email,
  paymentId,
  shipping,
}: {
  cartId: string;
  email: string | null;
  paymentId: string;
  shipping?: Pick<BookPurchaseData, 'phone' | 'shippingDetails'>;
}) {
  const cartRef = likeNFTBookCartCollection.doc(cartId);
  const infos = await db.runTransaction(async (t: admin.firestore.Transaction) => {
    const cartDoc = await t.get(cartRef);
    const cartData = cartDoc.data();
    if (!cartData) throw new ValidationError('CART_ID_NOT_FOUND');
    const {
      status,
      classIds = [],
    } = cartData;
    if (status !== 'new') throw new ValidationError('PAYMENT_ALREADY_PROCESSED');

    const classInfos = await Promise.all(classIds.map(async (classId) => {
      const { listingData, txData } = await processNFTBookPurchaseTxGet(
        t,
        classId,
        paymentId,
        { email, shipping },
      );
      return {
        classId,
        listingData,
        txData,
      };
    }));

    await Promise.all(classInfos.map(async (info, index) => {
      await processNFTBookPurchaseTxUpdate(t, classIds[index], paymentId, info);
    }));

    const isNonNFTCart = classInfos.some((info) => isNonNFTProduct(info.listingData));
    const isShippedCart = classInfos.some((info) => isShippedProduct(info.listingData));
    const updatePayload = {
      status: isShippedCart ? 'processing' : 'paid',
      isPaid: true,
      isPendingClaim: !isNonNFTCart,
      email,
    };
    t.update(cartRef, updatePayload);

    return {
      txData: {
        ...cartData,
        ...updatePayload,
      },
      classInfos,
    };
  });
  return infos;
}

// Stripe API 2026-06-24 moved shipping under `collected_information`, and the
// phone sits on `customer_details`. Undefined keys are omitted: Firestore
// rejects them.
export function getMerchShippingFromSession(
  session?: Stripe.Checkout.Session,
): Pick<BookPurchaseData, 'phone' | 'shippingDetails'> {
  const shipping = session?.collected_information?.shipping_details;
  const phone = session?.customer_details?.phone || undefined;
  const result: Pick<BookPurchaseData, 'phone' | 'shippingDetails'> = {};
  if (phone) result.phone = phone;
  if (shipping) {
    const {
      line1, line2, city, state, postal_code: postalCode, country,
    } = shipping.address;
    result.shippingDetails = {
      name: shipping.name,
      phone: phone || null,
      address: {
        line1, line2, city, state, postal_code: postalCode, country,
      },
    };
  }
  return result;
}

// Stripe charges shipping once per session, so only the first merch row carries the cost.
export function getAirtableMerchSalesInfo({
  listingData,
  name,
  isPlusPrice,
  session,
  hasShippingCost,
}: {
  listingData: Pick<NFTBookListingInfo, 'productType' | 'nameByLocale'>;
  name: string;
  isPlusPrice?: boolean;
  session?: Stripe.Checkout.Session;
  hasShippingCost: boolean;
}): AirtableMerchSalesInfo | undefined {
  if (!isNonNFTProduct(listingData)) return undefined;
  const { phone, shippingDetails } = getMerchShippingFromSession(session);
  const shippingCost = session?.shipping_cost?.amount_total;
  return {
    productName: listingData.nameByLocale?.zh || name,
    isPlusPrice,
    shippingCountry: shippingDetails?.address?.country || undefined,
    shippingCost: (hasShippingCost && typeof shippingCost === 'number') ? shippingCost / 100 : undefined,
    customerName: shippingDetails?.name || session?.customer_details?.name || undefined,
    customerPhone: phone,
  };
}

export async function processNFTBookCartStripePurchase(
  session: Stripe.Checkout.Session,
  req: Express.Request,
) {
  const {
    amount_total: amountTotal,
  } = session;
  const {
    customer_details: customer,
    payment_intent: paymentIntentId,
    id: sessionId,
  } = session;

  const metadata: any = session.metadata || {};
  if (!customer) throw new ValidationError('CUSTOMER_NOT_FOUND');

  if (metadata.cartId) {
    const cartDoc = await likeNFTBookCartCollection.doc(metadata.cartId).get();
    const cartData = cartDoc.data();
    // `paid`/`processing` are set in the same transaction as every item, so a
    // retry has nothing left to do and would only fail re-creating the cart.
    if (cartData?.status && ['paid', 'processing', 'completed'].includes(cartData.status)) return;
  }

  const isFree = amountTotal === 0;
  if (!isFree && !paymentIntentId) throw new ValidationError('PAYMENT_INTENT_NOT_FOUND');
  let paymentIntent: Stripe.PaymentIntent | null = null;
  if (paymentIntentId) {
    paymentIntent = await getStripeClient().paymentIntents.retrieve(paymentIntentId as string, {
      expand: STRIPE_PAYMENT_INTENT_EXPAND_OBJECTS,
    });
  }
  const { email } = customer;

  const {
    itemInfos,
    itemPrices,
    feeInfo: totalFeeInfo,
    coupon,
  // eslint-disable-next-line no-use-before-define
  } = await formatCartItemInfosFromSession(session, paymentIntent);

  if (!itemInfos?.length) return;

  const cartId = metadata.cartId || uuidv4();
  const paymentId = cartId;
  const claimToken = metadata.claimToken || uuidv4();

  await processNFTBookCart(
    {
      itemInfos,
      itemPrices,
      totalFeeInfo,
      coupon,
    },
    {
      ...metadata,
      sessionId,
      cartId,
      paymentId,
      claimToken,
    },
    {
      amountTotal,
      email,
      paymentIntent,
      session,
    },
    req,
  );
}

export async function createFreeBookCartFromSubscription({
  classId,
  cartId,
  priceIndex,
  amountPaid,
  isTrialGift = false,
}, {
  evmWallet,
  email,
}) {
  const paymentId = cartId;
  const claimToken = uuidv4();
  const cartItems = [{
    classId,
    priceIndex,
    priceInDecimal: 0,
  }];
  // eslint-disable-next-line no-use-before-define
  const itemInfos = await formatCartItemsWithInfo(cartItems);
  const itemPrices = await calculateItemPrices(itemInfos, NFT_BOOK_DEFAULT_FROM_CHANNEL);
  if (itemInfos[0].originalPriceInDecimal > PLUS_YEARLY_PRICE * 100) {
    // eslint-disable-next-line no-console
    console.warn('Free book cart item price is not less than the plus yearly price, skipping cart creation.');
    return null;
  }
  if (!isTrialGift && itemInfos[0].originalPriceInDecimal > amountPaid * 100) {
    // eslint-disable-next-line no-console
    console.warn('Free book cart item price is not less than the amount paid');
  }
  const totalFeeInfo: TransactionFeeInfo = {
    priceInDecimal: 0,
    originalPriceInDecimal: itemPrices[0].originalPriceInDecimal,
    stripeFeeAmount: 0,
    likerLandTipFeeAmount: 0,
    likerLandFeeAmount: 0,
    likerLandCommission: 0,
    channelCommission: 0,
    likerLandArtFee: 0,
    customPriceDiffInDecimal: 0,
    royaltyToSplit: 0,
  };
  const utmCampaign = 'liker-plus';
  const utmSource = 'liker-plus';
  const utmMedium = 'subscription';
  await processNFTBookCart({
    itemInfos,
    itemPrices,
    totalFeeInfo,
  }, {
    cartId,
    paymentId,
    evmWallet,
    claimToken,
    utmCampaign,
    utmSource,
    utmMedium,
    isPlusGiftCart: true,
  }, {
    amountTotal: 0,
    email,
  }, null);
  publisher.publish(PUBSUB_TOPIC_MISC, null, {
    logType: 'FreeBookCartCreated',
    cartId,
    paymentId,
    evmWallet,
    email,
    utmCampaign,
    utmSource,
    utmMedium,
  });
  return {
    cartId,
    paymentId,
    claimToken,
  };
}

export async function createFreeBookCartForFreeIds({
  evmWallet,
  classIds,
  email,
}) {
  const cartId = uuidv4();
  const paymentId = cartId;
  const claimToken = uuidv4();
  const cartItems = await Promise.all(classIds.map(async (classId) => {
    const bookInfo = await getNFTBookInfo(classId);
    if (!bookInfo) throw new ValidationError('NFT_NOT_FOUND');
    const { prices = [] } = bookInfo;
    const priceIndex = prices.findIndex((p) => p.priceInDecimal === 0);
    if (priceIndex === -1) {
      throw new ValidationError('FREE_BOOK_CART_ITEM_PRICE_NOT_FREE');
    }
    return {
      classId,
      priceIndex,
      priceInDecimal: 0,
    };
  }));
  // eslint-disable-next-line no-use-before-define
  const itemInfos = await formatCartItemsWithInfo(cartItems);
  const itemPrices = await calculateItemPrices(itemInfos, NFT_BOOK_DEFAULT_FROM_CHANNEL);
  if (itemInfos.some((item) => item.originalPriceInDecimal > 0)) {
    throw new ValidationError('FREE_BOOK_CART_ITEM_PRICE_NOT_FREE');
  }
  const totalFeeInfo: TransactionFeeInfo = {
    priceInDecimal: 0,
    originalPriceInDecimal:
      itemPrices.reduce((acc, item) => acc + item.originalPriceInDecimal * item.quantity, 0),
    stripeFeeAmount: 0,
    likerLandTipFeeAmount: 0,
    likerLandFeeAmount: 0,
    likerLandCommission: 0,
    channelCommission: 0,
    likerLandArtFee: 0,
    customPriceDiffInDecimal: 0,
    royaltyToSplit: 0,
  };
  await db.runTransaction(async (t: admin.firestore.Transaction) => {
    const query = await t.get(likeNFTBookCartCollection
      .where('classIds', '==', classIds)
      .where('wallet', '==', evmWallet));
    if (!query.empty) {
      throw new ValidationError('CART_ALREADY_EXISTS');
    }
    t.create(likeNFTBookCartCollection.doc(`${cartId}-lock`), {
      classIds,
      wallet: evmWallet,
      status: 'pending',
      timestamp: FieldValue.serverTimestamp(),
    });
  });
  try {
    await processNFTBookCart({
      itemInfos,
      itemPrices,
      totalFeeInfo,
    }, {
      cartId,
      paymentId,
      evmWallet,
      claimToken,
      utmCampaign: 'free-books',
      utmSource: 'free-books',
      utmMedium: 'free-books',
    }, {
      amountTotal: 0,
      email,
    }, null);
    return {
      cartId,
      paymentId,
      claimToken,
    };
  } finally {
    likeNFTBookCartCollection.doc(`${cartId}-lock`).delete().catch((error) => {
      // eslint-disable-next-line no-console
      console.error('Failed to release cart lock:', error);
    });
  }
}

export async function formatCartItemsWithInfo(items: CartItem[]) {
  const itemInfos: CartItemWithInfo[] = await Promise.all(items.map(async (item) => {
    let { classId } = item;
    const {
      priceIndex: inputPriceIndex,
      customPriceInDecimal,
      priceInDecimal: inputPriceInDecimal,
      quantity = 1,
      from: itemFrom,
    } = item;
    let info;
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw new ValidationError('QUANTITY_INVALID');
    }
    if (customPriceInDecimal
      && (!Number.isInteger(customPriceInDecimal) || customPriceInDecimal < 0)) {
      throw new ValidationError('CUSTOM_PRICE_INVALID');
    }
    const priceIndex = inputPriceIndex || 0;
    if (priceIndex !== undefined
        && (!Number.isInteger(priceIndex) || priceIndex < 0)) {
      throw new ValidationError('PRICE_INDEX_INVALID');
    }
    if (classId) {
      let bookInfo = await getNFTBookInfo(classId);
      if (!bookInfo) throw new ValidationError('NFT_NOT_FOUND');
      // Non-NFT products have no chain class, so skip the chain read: a non-EVM
      // id would hit the Cosmos query. Their name and image live on the listing.
      const isNonNFT = isNonNFTProduct(bookInfo);
      let metadata = isNonNFT ? null : await getNFTClassDataById(classId);
      if (!metadata && !isNonNFT) throw new ValidationError('NFT_NOT_FOUND');
      const { evmClassId, redirectClassId } = bookInfo;
      if (redirectClassId || (evmClassId && isLikeNFTClassId(classId))) {
        classId = redirectClassId || evmClassId as string;
        [metadata, bookInfo] = await Promise.all([
          getNFTClassDataById(classId),
          getNFTBookInfo(classId),
        ]);
        if (!bookInfo) throw new ValidationError('NFT_NOT_FOUND');
        if (!metadata) throw new ValidationError('NFT_NOT_FOUND');
      }
      const {
        prices = [],
        ownerWallet,
        isLikerLandArt,
        chain,
        isApprovedForSale,
        isPendingReview,
        productType,
        availableTerritories,
        maxQuantityPerOrder,
        platformCommissionRatio,
        channelCommissionRatio,
      } = bookInfo;

      if (isApprovedForSale === false) {
        throw new ValidationError('BOOK_NOT_APPROVED_FOR_SALE');
      }

      if (isPendingReview) {
        throw new ValidationError('NFT_NOT_FOUND');
      }

      if (!prices[priceIndex]) throw new ValidationError('NFT_PRICE_NOT_FOUND');
      const priceData = prices[priceIndex];
      const {
        priceInDecimal: originalPriceInDecimal,
        priceInDecimalByCurrency,
        stock,
        isAllowCustomPrice,
        name: priceNameObj,
        description: pricDescriptionObj,
        stripePriceId,
        isAutoDeliver,
        plusPriceInDecimal,
        plusPriceInDecimalByCurrency,
      } = priceData;
      // Carried through to the cart item untouched; only non-NFT products set any of them.
      const nonNFTFields = {
        productType,
        availableTerritories,
        maxQuantityPerOrder,
        plusPriceInDecimal,
        plusPriceInDecimalByCurrency,
      };
      const commissionRatios = { platformCommissionRatio, channelCommissionRatio };
      const displayInfo = isNonNFTProduct(bookInfo)
        ? { ...bookInfo, image: bookInfo.image || bookInfo.thumbnailUrl }
        : metadata;
      let { name = '', description = '' } = displayInfo || {};
      const { image, iscnPrefix } = (displayInfo || {}) as { image?: string, iscnPrefix?: string };
      const priceName = typeof priceNameObj === 'object' && priceNameObj ? (priceNameObj as Record<string, string>)[NFT_BOOK_TEXT_DEFAULT_LOCALE] : (priceNameObj as string) || '';
      const priceDescription = typeof pricDescriptionObj === 'object' && pricDescriptionObj ? (pricDescriptionObj as Record<string, string>)[NFT_BOOK_TEXT_DEFAULT_LOCALE] : (pricDescriptionObj as string) || '';
      if (priceName) {
        name = `${name} - ${priceName}`;
      }
      if (priceDescription) {
        description = `${description} - ${priceDescription}`;
      }
      if (itemFrom) description = `[${itemFrom}] ${description}`;
      const images = [parseImageURLFromMetadata(image || '')];
      info = {
        stock,
        isAllowCustomPrice,
        priceInDecimalByCurrency,
        name,
        description,
        images,
        ownerWallet,
        isLikerLandArt,
        originalPriceInDecimal,
        classId,
        iscnPrefix,
        priceName,
        stripePriceId,
        chain,
        isAutoDeliver,
        nonNFTFields,
        commissionRatios,
      };
    } else {
      throw new ValidationError('ITEM_ID_NOT_SET');
    }
    let {
      name,
      description,
    } = info;
    const {
      isAllowCustomPrice,
      priceInDecimalByCurrency,
      originalPriceInDecimal,
      stock,
      images,
      ownerWallet,
      isLikerLandArt,
      priceName = '',
      stripePriceId,
      chain,
      isAutoDeliver,
      isUnlisted,
      nonNFTFields,
      commissionRatios,
    } = info;

    name = name.length > 80 ? `${name.substring(0, 79)}…` : name;
    description = description.length > 300
      ? `${description.substring(0, 299)}…`
      : description;
    if (!description) {
      description = undefined;
    } // stripe does not like empty string

    let priceInDecimal = inputPriceInDecimal ?? originalPriceInDecimal;
    let customPriceDiffInDecimal = 0;
    if (isAllowCustomPrice
        && customPriceInDecimal
        && customPriceInDecimal > priceInDecimal
        && customPriceInDecimal <= MAXIMUM_CUSTOM_PRICE_IN_DECIMAL) {
      customPriceDiffInDecimal = customPriceInDecimal - priceInDecimal;
      priceInDecimal = customPriceInDecimal;
    }
    if (priceInDecimal < 0) throw new ValidationError('PRICE_INVALID');
    if (isUnlisted) throw new ValidationError('OUT_OF_STOCK');
    if (!isAutoDeliver) {
      if (stock < quantity) throw new ValidationError('OUT_OF_STOCK');
    }
    return {
      ...item,
      priceName,
      priceInDecimal,
      priceInDecimalByCurrency,
      customPriceDiffInDecimal,
      stock,
      isAllowCustomPrice,
      name,
      description,
      images,
      ownerWallet,
      isLikerLandArt,
      originalPriceInDecimal,
      classId,
      priceIndex,
      quantity,
      stripePriceId,
      chain,
      ...nonNFTFields,
      ...commissionRatios,
    };
  }));
  // eslint-disable-next-line no-use-before-define
  assertNoDuplicateClassIds(itemInfos);
  // eslint-disable-next-line no-use-before-define
  assertSingleProductTypeCart(itemInfos);
  // eslint-disable-next-line no-use-before-define
  assertOrderQuantityLimits(itemInfos);
  return itemInfos;
}

// Each line becomes transactions/{paymentId} under its class via create(), so a
// class listed twice would pass checkout and then fail in the webhook after the
// charge. Checked after redirect resolution, since two input ids can map to one.
export function assertNoDuplicateClassIds(itemInfos: CartItemWithInfo[]) {
  const classIds = itemInfos.map((item) => item.classId);
  if (new Set(classIds).size !== classIds.length) {
    throw new ValidationError('CART_DUPLICATE_CLASS_ID');
  }
}

// One line per class (assertNoDuplicateClassIds), so the line quantity is the order quantity.
export function assertOrderQuantityLimits(itemInfos: CartItemWithInfo[]) {
  itemInfos.forEach(({ quantity, maxQuantityPerOrder }) => {
    if (maxQuantityPerOrder && quantity > maxQuantityPerOrder) {
      throw new ValidationError('QUANTITY_EXCEEDS_ORDER_LIMIT');
    }
  });
}

// Stripe's `allowed_countries` is per session, so a session is all books or all
// merch on one territory list; a mix would geo-block a book or over-offer merch.
// Every checkout path, the webhook and the free carts pass through here.
export function assertSingleProductTypeCart(itemInfos: CartItemWithInfo[]) {
  const productTypes = new Set(itemInfos.map(getBookProductType));
  if (productTypes.size > 1) throw new ValidationError('CART_MIXED_PRODUCT_TYPE');
  const territorySets = new Set(itemInfos
    .filter((item) => isShippedProduct(item))
    .map((item) => [...(item.availableTerritories || [])].sort().join(',')));
  if (territorySets.size > 1) throw new ValidationError('CART_MIXED_TERRITORIES');
}

// Yearly Plus or any paid Civic, never a trialist: a trial costs HK$1, so
// honouring it would sell the member discount for the price of a trial.
export function getIsEligibleForPlusPrice(user?: {
  isLikerPlus?: boolean;
  isLikerPlusTrial?: boolean;
  likerPlusPeriod?: string;
  likerPlusTier?: string;
} | null): boolean {
  if (!user?.isLikerPlus || user.isLikerPlusTrial) return false;
  return user.likerPlusPeriod === 'year' || user.likerPlusTier === 'civic';
}

function applyPlusPrice(item: CartItemWithInfo): CartItemWithInfo {
  if (!isNonNFTProduct(item) || item.plusPriceInDecimal === undefined) return item;
  return {
    ...item,
    priceInDecimal: item.plusPriceInDecimal,
    priceInDecimalByCurrency: item.plusPriceInDecimalByCurrency,
    // The Stripe Price carries the list price; the member price needs price_data.
    stripePriceId: undefined,
    isPlusPrice: true,
  };
}

// Non-NFT products charge their per-currency override, never the ladder, which tops out far
// below hardware prices. This pin is what makes a missing override (TWD on an
// HKD-only SKU) safe: its ladder price can be displayed but never charged.
function resolveNonNFTCheckoutCurrency(
  itemInfos: CartItemWithInfo[],
  currency?: string,
): string | undefined {
  const [first, ...rest] = itemInfos
    .map((item) => Object.keys(item.priceInDecimalByCurrency || {}));
  const shared = (first || []).filter((c) => rest.every((keys) => keys.includes(c)));
  // No override shared across the cart: fall back to the USD price.
  if (!shared.length) return undefined;
  return currency && shared.includes(currency) ? currency : shared[0];
}

export async function formatCartItemInfosFromSession(
  session: Stripe.Checkout.Session,
  paymentIntent?: Stripe.PaymentIntent | null,
) {
  const sessionId = session.id;
  const {
    currency_conversion: currencyConversion,
    presentment_details: presentmentDetails,
    metadata: {
      from,
      fromList: fromListString,
    } = {} as any,
  } = session;
  // presentment_details: amounts already in integration currency (usd for us) (API 2025-03-31+)
  // currency_conversion: need fx_rate conversion (older sessions)
  let conversionRate = 1;
  if (presentmentDetails) {
    conversionRate = 1;
  } else if (currencyConversion?.fx_rate) {
    conversionRate = Number(currencyConversion.fx_rate);
  } else if (paymentIntent) {
    const balanceTx = (paymentIntent.latest_charge as Stripe.Charge)?.balance_transaction;
    if (balanceTx && typeof balanceTx !== 'string' && balanceTx.exchange_rate) {
      conversionRate = 1 / balanceTx.exchange_rate;
    }
  }

  const items: CartItem[] = [];
  const plusPriceFlags: boolean[] = [];
  const lineItems: Stripe.LineItem[] = [];
  const stripeFeeAmount = await getStripeFeeFromCheckoutSession(session);
  for await (const lineItem of getStripeClient().checkout.sessions.listLineItems(
    sessionId,
    { expand: ['data.price.product'], limit: 100 },
  )) {
    if (!lineItem.price) {
      throw new ValidationError('PRICE_NOT_FOUND');
    }
    if (typeof lineItem.price.product === 'string') {
      lineItem.price.product = await getStripeClient().products.retrieve(lineItem.price.product);
    }
    lineItems.push(lineItem);
    const {
      classId,
      priceIndex,
      tippingFor,
      isPlusPrice,
    } = (lineItem.price.product as Stripe.Product).metadata || {};
    if (!classId) {
      throw new ValidationError('ITEM_ID_NOT_SET');
    }
    const quantity = lineItem.quantity || 1;
    if (tippingFor) {
      // assume tipping always follow the parent item
      const { priceInDecimal = 0 } = items[items.length - 1];
      items[items.length - 1].customPriceInDecimal = priceInDecimal
        + Math.round(lineItem.amount_total / conversionRate / quantity);
    } else {
      items.push({
        classId,
        priceIndex: parseInt(priceIndex, 10),
        priceInDecimal: Math.round(lineItem.amount_total / conversionRate / quantity),
        quantity,
      });
      plusPriceFlags.push(isPlusPrice === 'true');
    }
  }
  if (fromListString) {
    const fromList = fromListString.split(',');
    fromList.forEach((f: string, index) => {
      items[index].from = f || items[index].from || from;
    });
  }
  // Read from the session, not the cart input: a client must not mark its own item member-priced.
  const itemInfos = (await formatCartItemsWithInfo(items))
    .map((info, index) => ({ ...info, isPlusPrice: plusPriceFlags[index] }));
  const itemPrices = await calculateItemPrices(itemInfos, from);
  const totalPriceInDecimal = itemPrices.reduce(
    (acc, item) => acc + item.priceInDecimal * item.quantity,
    0,
  );
  const summedFeeInfo = sumFeeInfo(itemPrices.map(
    (item) => calculateItemFeeInfo(item, {
      totalStripeFeeAmount: stripeFeeAmount,
      totalPriceInDecimal,
    }),
  ));
  // Each per-line Stripe fee is ceil-prorated, so their sum can exceed the real
  // fee. Pin the cart total to the actual fee (and re-derive royalty from it) so
  // createNewNFTBookCartPayment doesn't inflate the per-class proration again.
  const feeInfo: TransactionFeeInfo = {
    ...summedFeeInfo,
    stripeFeeAmount,
    royaltyToSplit: Math.max(
      summedFeeInfo.royaltyToSplit + summedFeeInfo.stripeFeeAmount - stripeFeeAmount,
      0,
    ),
  };
  const [coupon = ''] = await getStripePromotionCodesFromCheckoutSession(sessionId);
  return {
    itemInfos,
    itemPrices,
    feeInfo,
    coupon,
  };
}

export async function handleNewCartStripeCheckout(inputItems: CartItem[], {
  gaClientId,
  gaSessionId,
  gadClickId,
  gadSource,
  fbClickId,
  fbp,
  fbc,
  likeWallet,
  evmWallet,
  email,
  from: inputFrom,
  coupon,
  currency,
  giftInfo,
  utm,
  referrer,
  userAgent,
  clientIp,
  ipCountry,
  paymentMethods,
  httpMethod = 'POST',
  cancelUrl,
  language,
  isApp,
}: {
  gaClientId?: string,
  gaSessionId?: string,
  gadClickId?: string,
  gadSource?: string,
  fbClickId?: string,
  fbp?: string,
  fbc?: string,
  email?: string,
  likeWallet?: string,
  evmWallet?: string,
  from?: string,
  coupon?: string,
  currency?: string,
  giftInfo?: {
    toEmail: string,
    toName: string,
    fromName: string,
    message?: string,
  },
  utm?: {
    campaign?: string,
    source?: string,
    medium?: string,
    content?: string,
    term?: string,
  },
  referrer?: string,
  userAgent?: string,
  clientIp?: string,
  ipCountry?: string,
  paymentMethods?: string[],
  httpMethod?: 'GET' | 'POST',
  cancelUrl?: string,
  language?: string,
  isApp?: boolean,
} = {}) {
  let from: string = inputFrom as string || '';
  if (!from) {
    from = NFT_BOOK_DEFAULT_FROM_CHANNEL;
  }

  let items: CartItem[] = inputItems.map((item) => ({
    classId: item.classId,
    priceIndex: item.priceIndex,
    customPriceInDecimal: item.customPriceInDecimal,
    quantity: item.quantity,
    from: sanitizeFrom(item.from),
  }));
  let itemInfos = await formatCartItemsWithInfo(items);
  const firstItemInfo = itemInfos[0];
  let { chain } = firstItemInfo;
  if (!chain) {
    // eslint-disable-next-line no-console
    console.warn(`${firstItemInfo.classId} does not have chain id set`);
    chain = isLikeNFTClassId(firstItemInfo.classId as string) ? 'like' : 'base';
  }
  if (!itemInfos.every((item) => {
    let itemChain = item.chain;
    if (!itemChain) {
      itemChain = isLikeNFTClassId(item.classId as string) ? 'like' : 'base';
    }
    return itemChain === chain;
  })) {
    throw new ValidationError('DIFFERENT_CHAIN_NOT_SUPPORTED');
  }
  const isNonNFTCart = itemInfos.some((item) => isNonNFTProduct(item));
  let checkoutCurrency = currency;
  let customerEmail = email;
  let customerId;
  let couponId;
  const walletAddress = evmWallet || likeWallet;
  if (walletAddress) {
    const res = await getBookUserInfoFromWallet(walletAddress);
    const { bookUserInfo, likerUserInfo } = res || {};
    const { email: userEmail, isEmailVerified, isLikerPlus } = likerUserInfo || {};
    customerId = bookUserInfo?.stripeCustomerId;
    customerEmail = isEmailVerified ? userEmail : email;

    if (isNonNFTCart && getIsEligibleForPlusPrice(likerUserInfo)) {
      itemInfos = itemInfos.map(applyPlusPrice);
    }
    // Non-NFT products carry an explicit member price instead: the flat Plus coupon on
    // top of it would stack, and on hardware margins it applies to no one.
    if (isLikerPlus && !coupon && !isNonNFTCart) {
      let shouldApplyPlusDiscount = false;
      let shouldClearFrom = false;
      if (checkIsFromLikerLand(from)) {
        // Default Liker Land channel: no real affiliate to pay — apply the
        // discount and clear `from` so commission stays at zero.
        shouldApplyPlusDiscount = true;
        shouldClearFrom = true;
      } else if (from && from.startsWith('@')) {
        // Affiliate link: only honor the Plus discount if the affiliate has
        // opted in. Keep `from` so the 30% channel commission still flows,
        // reduced by the discount via calculateItemPrices' existing math.
        try {
          const affiliateUserInfo = await getBookUserInfoFromLikerId(
            normalizeLikerId(from),
          );
          if (affiliateUserInfo?.bookUserInfo?.isPlusDiscountAllowed) {
            shouldApplyPlusDiscount = true;
          }
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn('Failed to resolve affiliate Plus-discount flag:', err);
        }
      }
      if (shouldApplyPlusDiscount) {
        couponId = LIKER_PLUS_20_COUPON_ID;
        if (shouldClearFrom) {
          items = items.map((item) => ({
            ...item,
            from: undefined,
          }));
          itemInfos = itemInfos.map((item) => ({
            ...item,
            from: undefined,
          }));
        }
      }
    }
  }
  let shippingCountries: string[] | undefined;
  if (isNonNFTCart) {
    checkoutCurrency = resolveNonNFTCheckoutCurrency(itemInfos, currency);
    if (itemInfos.some(isShippedProduct)) {
      // Homogeneous per assertSingleProductTypeCart, so the first item speaks for all.
      shippingCountries = firstItemInfo.availableTerritories;
      if (!shippingCountries?.length) throw new ValidationError('MERCH_TERRITORIES_NOT_SET');
    }
  }
  const paymentId = uuidv4();
  const cartId = paymentId;
  const claimToken = crypto.randomBytes(32).toString('hex');
  const successURL = giftInfo ? getBook3NFTGiftPageURL({
    cartId,
    paymentId,
    token: claimToken,
    type: 'nft_book',
    redirect: true,
    utmCampaign: utm?.campaign,
    utmSource: utm?.source,
    utmMedium: utm?.medium,
    gaClientId,
    gaSessionId,
    gadClickId,
    gadSource,
  }) : getBook3NFTClaimPageURL({
    cartId,
    paymentId,
    token: claimToken,
    type: 'nft_book',
    redirect: true,
    utmCampaign: utm?.campaign,
    utmSource: utm?.source,
    utmMedium: utm?.medium,
    gaClientId,
    gaSessionId,
    gadClickId,
    gadSource,
    language,
  });

  const {
    session,
    feeInfo,
  } = await formatStripeCheckoutSession({
    cartId,
    paymentId,
    from,
    coupon,
    couponId,
    currency: checkoutCurrency,
    claimToken,
    gaClientId,
    gaSessionId,
    gadClickId,
    gadSource,
    fbClickId,
    fbp,
    fbc,
    likeWallet,
    evmWallet,
    customerId,
    email: customerEmail,
    giftInfo,
    utm,
    referrer,
    userAgent,
    clientIp,
    ipCountry,
    httpMethod,
    language,
    isApp,
  }, itemInfos, {
    successUrl: successURL,
    cancelUrl: cancelUrl || getBook3CartURL({
      type: 'book',
      utmCampaign: utm?.campaign,
      utmSource: utm?.source,
      utmMedium: utm?.medium,
      gaClientId,
      gaSessionId,
      gadClickId,
      gadSource,
      from,
    }),
    paymentMethods,
    shippingCountries,
    // Non-NFT products carry an explicit member price; a promo code on top would stack.
    allowDiscounts: !isNonNFTCart,
    createInvoice: isNonNFTCart,
  });

  const { url, id: sessionId } = session;
  if (!url) throw new ValidationError('STRIPE_SESSION_URL_NOT_FOUND');

  const {
    priceInDecimal,
    originalPriceInDecimal,
    customPriceDiffInDecimal,
  } = feeInfo;

  return {
    url,
    cartId,
    paymentId,
    sessionId,
    priceInDecimal,
    originalPriceInDecimal,
    customPriceDiffInDecimal,
  };
}
