import { Router } from 'express';
import { ValidationError } from '../../../util/ValidationError';
import {
  checkIsAuthorized,
  getNFTClassDataById,
  isNonNFTProduct,
  isShippedProduct,
} from '../../../util/api/likernft/book';
import {
  admin, db, likeNFTBookCartCollection, likeNFTBookCollection, FieldValue,
} from '../../../util/firebase';
import publisher from '../../../util/gcloudPub';
import {
  PUBSUB_TOPIC_MISC,
  SUPPORTED_PLUS_CURRENCIES,
  ONE_DAY_IN_MS,
} from '../../../constant';
import type { SupportedPlusCurrency } from '../../../constant';
import { filterBookPurchaseData, sanitizeFrom, sendValidatedJSON } from '../../../util/ValidationHelper';
import type { BookPurchaseData, BookGiftInfo, NFTBookListingInfo } from '../../../types/book';
import checkoutRateLimit from '../../../middleware/checkoutRateLimit';
import { jwtAuth, jwtOptionalAuth } from '../../../middleware/jwt';
import {
  sendNFTBookGiftPendingClaimEmail,
  sendNFTBookGiftSentEmail,
  sendNFTBookPendingClaimEmail,
  sendNFTBookManualDeliverSentEmail,
  sendNFTBookMerchShippedEmail,
} from '../../../util/ses';
import {
  LIKER_NFT_BOOK_GLOBAL_READONLY_MODERATOR_ADDRESSES,
} from '../../../../config/config';
import {
  markNFTBookMerchOrderShipped,
  setNFTBookBuyerMessage,
  updateNFTBookPostDeliveryData,
} from '../../../util/api/likernft/book/purchase';
import { claimNFTBookCart, handleNewCartStripeCheckout } from '../../../util/api/likernft/book/cart';
import logServerEvents from '../../../util/logServerEvents';
import { getBook3CartURL, getBook3NFTClassPageURL } from '../../../util/liker-land';
import { isEVMClassId, triggerNFTIndexerUpdate, verifyNFTTransferTxHash } from '../../../util/evm/nft';
import { isValidEVMAddress } from '../../../util/evm';
import { claimFreeBooks, getFreeBooksForUser } from '../../../util/api/likernft/book/free';
import { fetchUserInfoByEmail } from '../../../util/api/users';
import { normalizeClassIdParam } from '../../../middleware/likernft';
import { validateBody, validateParams } from '../../../middleware/validate';
import {
  BookCartClaimBodySchema,
  BookCartNewBodySchema,
  BookFreeClaimBodySchema,
  BookMessageBodySchema,
  BookPurchaseNewBodySchema,
  NFTBookSentBodySchema,
  NFTBookShipBodySchema,
  BookCartIdParamsSchema,
  BookClassIdParamsSchema,
  BookClassIdPaymentIdParamsSchema,
  BookCartClaimResponseSchema,
  BookCartNewResponseSchema,
  BookCartStatusResponseSchema,
  BookPurchaseNewResponseSchema,
  BookStatusResponseSchema,
  BookFreeClaimableListResponseSchema,
  BookFreeClaimResponseSchema,
  BookOrdersResponseSchema,
  BookPurchaseMessagesResponseSchema,
} from '../../../util/api/likernft/book/schemas';
import { getIPCountryFromRequest } from '../../../util/misc';

const router = Router();

router.param('classId', normalizeClassIdParam);

router.get(
  '/cart/:cartId/status',
  jwtOptionalAuth('read:nftbook'),
  validateParams(BookCartIdParamsSchema),
  async (req, res, next) => {
    try {
      const { cartId } = req.params as Record<string, string>;
      const { token } = req.query as Record<string, string>;
      if (!token && !req.user) throw new ValidationError('MISSING_TOKEN');
      const doc = await likeNFTBookCartCollection.doc(cartId).get();
      const docData = doc.data();
      if (!docData) {
        res.status(404).send('PAYMENT_ID_NOT_FOUND');
        return;
      }
      const { claimToken, wallet } = docData;
      if (token !== claimToken && (wallet && req.user?.wallet !== wallet)) {
        res.status(403).send('UNAUTHORIZED');
        return;
      }
      sendValidatedJSON(res, BookCartStatusResponseSchema, filterBookPurchaseData(docData));
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  '/cart/:cartId/claim',
  validateParams(BookCartIdParamsSchema),
  validateBody(BookCartClaimBodySchema),
  async (req, res, next) => {
    try {
      const { cartId } = req.params as Record<string, string>;
      const { token } = req.query as Record<string, string>;
      const { wallet, message, loginMethod } = req.body;

      if (!token) throw new ValidationError('MISSING_TOKEN');

      const {
        email,
        classIds,
        newClaimedNFTs,
        allItemsAutoClaimed,
        errors,
      } = await claimNFTBookCart(
        cartId,
        {
          message,
          wallet,
          token: token as string,
          loginMethod,
        },
        req,
      );

      publisher.publish(PUBSUB_TOPIC_MISC, req, {
        logType: 'BookCartClaimed',
        cartId,
        wallet,
        email,
        buyerMessage: message,
        loginMethod,
        allItemsAutoClaimed,
      });
      sendValidatedJSON(res, BookCartClaimResponseSchema, {
        classIds,
        newClaimedNFTs,
        allItemsAutoClaimed,
        errors,
      });
    } catch (err) {
      next(err);
    }
  },
);

router.post('/cart/new', jwtOptionalAuth('read:nftbook'), checkoutRateLimit, validateBody(BookCartNewBodySchema), async (req, res, next) => {
  try {
    const from = sanitizeFrom(req.query.from);
    const {
      gaClientId,
      gaSessionId,
      gadClickId,
      gadSource,
      fbClickId,
      fbp,
      fbc,
      posthogDistinctId,
      email,
      utmCampaign,
      utmSource,
      utmMedium,
      utmContent,
      utmTerm,
      referrer: inputReferrer,
      items,
      coupon,
      currency,
      giftInfo,
      cancelPage,
      language,
      isApp,
    } = req.body;

    const referrer = inputReferrer;
    const clientIP = req.headers['x-real-ip'] as string || req.ip;
    const ipCountry = getIPCountryFromRequest(req);
    const userAgent = req.get('User-Agent');
    const {
      url,
      paymentId,
      priceInDecimal,
      originalPriceInDecimal,
      customPriceDiffInDecimal,
      sessionId,
    } = await handleNewCartStripeCheckout(items, {
      gaClientId,
      gaSessionId,
      gadClickId,
      gadSource,
      fbClickId,
      fbp,
      fbc,
      from,
      giftInfo,
      likeWallet: req.user?.likeWallet,
      evmWallet: req.user?.evmWallet,
      email,
      coupon,
      currency,
      utm: {
        campaign: utmCampaign,
        source: utmSource,
        medium: utmMedium,
        content: utmContent,
        term: utmTerm,
      },
      referrer,
      userAgent,
      clientIp: clientIP,
      ipCountry,
      cancelUrl: getBook3CartURL({
        type: 'book',
        utmCampaign,
        utmSource,
        utmMedium,
        gaClientId,
        gaSessionId,
        gadClickId,
        gadSource,
        page: cancelPage,
        language,
        from,
      }),
      language,
      isApp,
    });
    sendValidatedJSON(res, BookCartNewResponseSchema, { paymentId, url });

    if (priceInDecimal) {
      publisher.publish(PUBSUB_TOPIC_MISC, req, {
        logType: 'BookNFTCartPurchaseNew',
        type: 'stripe',
        email,
        paymentId,
        price: priceInDecimal / 100,
        amountUSD: priceInDecimal / 100,
        originalPrice: originalPriceInDecimal / 100,
        customPriceDiff: customPriceDiffInDecimal ? customPriceDiffInDecimal / 100 : 0,
        sessionId,
        channel: from,
        utmCampaign,
        utmSource,
        utmMedium,
        utmContent,
        utmTerm,
        referrer,
        isGift: !!giftInfo,
      });

      await logServerEvents('InitiateCheckout', {
        email,
        items: items.map((item) => ({
          productId: item.classId,
          priceIndex: item.priceIndex,
          quantity: item.quantity,
        })),
        userAgent,
        clientIp: clientIP,
        value: priceInDecimal / 100,
        currency: 'USD',
        paymentId,
        referrer,
        fbClickId,
        fbp,
        fbc,
        evmWallet: req.user?.evmWallet,
        gaClientId,
        gaSessionId,
        posthogDistinctId,
      });
    }
  } catch (err) {
    next(err);
  }
});

router.get(['/:classId/new', '/class/:classId/new'], jwtOptionalAuth('read:nftbook'), checkoutRateLimit, validateParams(BookClassIdParamsSchema), async (req, res, next) => {
  const { classId } = req.params as Record<string, string>;
  try {
    const {
      from: rawFrom,
      ga_client_id: gaClientId = '',
      ga_session_id: gaSessionId = '',
      gclid: gadClickId = '',
      gad_source: gadSource = '',
      price_index: priceIndexString = undefined,
      utm_campaign: utmCampaign,
      utm_source: utmSource,
      utm_medium: utmMedium,
      utm_content: utmContent,
      utm_term: utmTerm,
      custom_price: inputCustomPriceInDecimal,
      quantity: inputQuantity,
      referrer: inputReferrer,
      coupon,
      currency,
      fbclid: fbClickId = '',
      posthog_distinct_id: posthogDistinctId = '',
      payment_method: paymentMethodQs,
      is_app: isApp,
    } = req.query as Record<string, string | string[]>;
    const from = sanitizeFrom(rawFrom);
    const priceIndex = Number(priceIndexString) || 0;
    const quantity = parseInt(inputQuantity as string, 10) || 1;
    const httpMethod = 'GET';
    const referrer = (inputReferrer || req.get('Referrer')) as string;
    const clientIP = req.headers['x-real-ip'] as string || req.ip;
    const ipCountry = getIPCountryFromRequest(req);
    const userAgent = req.get('User-Agent');
    const customPriceInDecimal = parseInt(inputCustomPriceInDecimal as string, 10) || undefined;

    if (currency !== undefined
      && !SUPPORTED_PLUS_CURRENCIES.includes(currency as SupportedPlusCurrency)) {
      throw new ValidationError('UNSUPPORTED_CURRENCY');
    }

    let paymentMethods: string[] | undefined;
    if (paymentMethodQs) {
      if (Array.isArray(paymentMethodQs)) {
        paymentMethods = paymentMethodQs as string[];
      } else {
        paymentMethods = [paymentMethodQs as string];
      }
      paymentMethods.filter((pm) => (['link', 'card', 'crypto'].includes(pm)));
      if (paymentMethods.length === 0) paymentMethods = undefined;
    }

    const {
      url,
      paymentId,
      priceInDecimal,
      originalPriceInDecimal,
      customPriceDiffInDecimal,
      sessionId,
    } = await handleNewCartStripeCheckout([{
      classId,
      priceIndex,
      customPriceInDecimal,
      quantity,
      from,
    }], {
      gaClientId: gaClientId as string,
      gaSessionId: gaSessionId as string,
      gadClickId: gadClickId as string,
      gadSource: gadSource as string,
      fbClickId: fbClickId as string,
      coupon: coupon as string,
      currency: currency as string,
      likeWallet: req.user?.likeWallet,
      evmWallet: req.user?.evmWallet,
      from,
      clientIp: clientIP,
      ipCountry,
      referrer,
      utm: {
        campaign: utmCampaign as string,
        source: utmSource as string,
        medium: utmMedium as string,
        content: utmContent as string,
        term: utmTerm as string,
      },
      httpMethod,
      paymentMethods,
      cancelUrl: getBook3NFTClassPageURL({
        classId,
        utmCampaign: utmCampaign as string,
        utmSource: utmSource as string,
        utmMedium: utmMedium as string,
        gaClientId: gaClientId as string,
        gaSessionId: gaSessionId as string,
        gadClickId: gadClickId as string,
        gadSource: gadSource as string,
        from,
      }),
      isApp: isApp === '1' || isApp === 'true',
    });
    res.redirect(url);

    if (priceInDecimal) {
      publisher.publish(PUBSUB_TOPIC_MISC, req, {
        logType: 'BookNFTPurchaseNew',
        type: 'stripe',
        paymentId,
        classId,
        priceIndex,
        price: priceInDecimal / 100,
        amountUSD: priceInDecimal / 100,
        originalPrice: originalPriceInDecimal / 100,
        customPriceDiff: customPriceDiffInDecimal ? customPriceDiffInDecimal / 100 : 0,
        coupon,
        sessionId,
        isGift: false,
        channel: from,
        utmCampaign,
        utmSource,
        utmMedium,
        utmContent,
        utmTerm,
        referrer,
        httpMethod,
      });
    }

    await logServerEvents('InitiateCheckout', {
      items: [{ productId: classId, priceIndex, quantity }],
      userAgent,
      clientIp: clientIP,
      value: priceInDecimal / 100,
      currency: 'USD',
      paymentId,
      referrer,
      fbClickId: fbClickId as string,
      evmWallet: req.user?.evmWallet,
      gaClientId: gaClientId as string,
      gaSessionId: gaSessionId as string,
      posthogDistinctId: posthogDistinctId as string,
    });
  } catch (err) {
    if ((err as Error).message === 'OUT_OF_STOCK') {
      // eslint-disable-next-line no-console
      console.error(`OUT_OF_STOCK: ${classId}`);
      res.redirect(getBook3NFTClassPageURL({ classId }));
    } else {
      next(err);
    }
  }
});

router.post(['/:classId/new', '/class/:classId/new'], jwtOptionalAuth('read:nftbook'), checkoutRateLimit, validateParams(BookClassIdParamsSchema), validateBody(BookPurchaseNewBodySchema), async (req, res, next) => {
  try {
    const { classId } = req.params as Record<string, string>;
    const {
      from: rawFrom,
      price_index: priceIndexString = undefined,
    } = req.query as Record<string, string>;
    const from = sanitizeFrom(rawFrom);
    const priceIndex = Number(priceIndexString) || 0;
    const {
      gaClientId,
      gaSessionId,
      gadClickId,
      gadSource,
      fbClickId,
      fbp,
      fbc,
      posthogDistinctId,
      coupon,
      currency,
      email,
      giftInfo,
      utmCampaign,
      utmSource,
      utmMedium,
      utmContent,
      utmTerm,
      referrer: inputReferrer,
      customPriceInDecimal,
      language,
      isApp,
      quantity,
    } = req.body;

    const httpMethod = 'POST';
    const referrer = inputReferrer;
    const clientIP = req.headers['x-real-ip'] as string || req.ip;
    const ipCountry = getIPCountryFromRequest(req);
    const userAgent = req.get('User-Agent');
    const {
      url,
      paymentId,
      priceInDecimal,
      originalPriceInDecimal,
      customPriceDiffInDecimal,
      sessionId,
    } = await handleNewCartStripeCheckout([{
      classId,
      priceIndex,
      customPriceInDecimal: customPriceInDecimal || undefined,
      quantity,
      from,
    }], {
      gaClientId,
      gaSessionId,
      gadClickId,
      gadSource,
      fbClickId,
      fbp,
      fbc,
      coupon,
      currency,
      likeWallet: req.user?.likeWallet,
      evmWallet: req.user?.evmWallet,
      email,
      from,
      referrer,
      giftInfo,
      utm: {
        campaign: utmCampaign,
        source: utmSource,
        medium: utmMedium,
        content: utmContent,
        term: utmTerm,
      },
      httpMethod,
      userAgent,
      clientIp: clientIP,
      ipCountry,
      cancelUrl: getBook3NFTClassPageURL({
        classId,
        utmCampaign,
        utmSource,
        utmMedium,
        gaClientId,
        gaSessionId,
        gadClickId,
        gadSource,
        language,
        from,
      }),
      language,
      isApp,
    });
    sendValidatedJSON(res, BookPurchaseNewResponseSchema, { paymentId, url });

    if (priceInDecimal) {
      publisher.publish(PUBSUB_TOPIC_MISC, req, {
        logType: 'BookNFTPurchaseNew',
        type: 'stripe',
        email,
        paymentId,
        classId,
        priceIndex,
        price: priceInDecimal / 100,
        amountUSD: priceInDecimal / 100,
        originalPrice: originalPriceInDecimal / 100,
        customPriceDiff: customPriceDiffInDecimal ? customPriceDiffInDecimal / 100 : 0,
        coupon,
        sessionId,
        isGift: !!giftInfo,
        channel: from,
        utmCampaign,
        utmSource,
        utmMedium,
        utmContent,
        utmTerm,
        referrer,
        httpMethod,
      });
    }

    await logServerEvents('InitiateCheckout', {
      email,
      items: [{ productId: classId, priceIndex, quantity }],
      userAgent,
      clientIp: clientIP,
      value: priceInDecimal / 100,
      currency: 'USD',
      paymentId,
      referrer,
      fbClickId,
      fbp,
      fbc,
      evmWallet: req.user?.evmWallet,
      gaClientId,
      gaSessionId,
      posthogDistinctId,
    });
  } catch (err) {
    next(err);
  }
});

router.get(
  ['/:classId/status/:paymentId', '/class/:classId/status/:paymentId'],
  jwtOptionalAuth('read:nftbook'),
  validateParams(BookClassIdPaymentIdParamsSchema),
  async (req, res, next) => {
    try {
      const { classId, paymentId } = req.params as Record<string, string>;
      const { token } = req.query as Record<string, string>;
      const [listingDoc, paymentDoc] = await Promise.all([
        likeNFTBookCollection.doc(classId).get(),
        likeNFTBookCollection.doc(classId).collection('transactions').doc(paymentId).get(),
      ]);
      if (!listingDoc.exists || !paymentDoc.exists) {
        res.status(404).send('PAYMENT_ID_NOT_FOUND');
        return;
      }
      const docData = paymentDoc.data();
      if (!docData) throw new ValidationError('PAYMENT_ID_NOT_FOUND', 404);
      const bookDocData = listingDoc.data();
      if (!bookDocData) throw new ValidationError('CLASS_ID_NOT_FOUND', 404);
      const { claimToken, wallet } = docData;
      const { ownerWallet, moderatorWallets = [] } = bookDocData;
      if (!token && !req.user) throw new ValidationError('MISSING_TOKEN', 401);
      const isTokenValid = token && token === claimToken;
      const isAuthorized = checkIsAuthorized({ ownerWallet, moderatorWallets }, req);
      const sessionWallet = req.user?.wallet;
      const isUserValid = sessionWallet
        && (sessionWallet === wallet || isAuthorized);
      if (!isTokenValid && !isUserValid) {
        throw new ValidationError('UNAUTHORIZED', 403);
      }
      sendValidatedJSON(
        res,
        BookStatusResponseSchema,
        filterBookPurchaseData(docData as BookPurchaseData),
      );
    } catch (err) {
      next(err);
    }
  },
);

router.get('/free', jwtOptionalAuth('read:nftbook'), async (req, res, next) => {
  try {
    const freeBookNFTClassIds = await getFreeBooksForUser(req.user?.evmWallet);
    sendValidatedJSON(res, BookFreeClaimableListResponseSchema, freeBookNFTClassIds);
  } catch (err) {
    next(err);
  }
});

router.post('/free', jwtAuth('write:nftbook'), validateBody(BookFreeClaimBodySchema), async (req, res, next) => {
  try {
    const { user } = req;
    if (!user) throw new ValidationError('UNAUTHORIZED', 401);
    const { classId } = req.body;

    const {
      classIds,
      cartId,
      paymentId,
      claimToken,
    } = await claimFreeBooks(user.evmWallet, classId);
    sendValidatedJSON(res, BookFreeClaimResponseSchema, {
      classIds,
      cartId,
      paymentId,
      claimToken,
    });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/class/:classId/message/:paymentId',
  validateParams(BookClassIdPaymentIdParamsSchema),
  validateBody(BookMessageBodySchema),
  async (req, res, next) => {
    try {
      const { classId, paymentId } = req.params as Record<string, string>;
      const { token } = req.query as Record<string, string>;
      const { wallet, message } = req.body;

      if (!token) throw new ValidationError('MISSING_TOKEN');

      await setNFTBookBuyerMessage(
        classId,
        paymentId,
        message,
        wallet,
        token as string,
        req,
      );

      res.sendStatus(200);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  ['/:classId/sent/:paymentId', '/class/:classId/sent/:paymentId'],
  jwtAuth('write:nftbook'),
  validateParams(BookClassIdPaymentIdParamsSchema),
  validateBody(NFTBookSentBodySchema),
  async (req, res, next) => {
    try {
      const { classId, paymentId } = req.params as Record<string, string>;
      const { txHash, quantity } = req.body;
      const listingDoc = await likeNFTBookCollection.doc(classId).get();
      if (!listingDoc.exists) throw new ValidationError('CLASS_ID_NOT_FOUND', 404);
      const listingData = listingDoc.data();
      if (!listingData) throw new ValidationError('CLASS_ID_NOT_FOUND', 404);
      const { ownerWallet, moderatorWallets = [] } = listingData;
      const isAuthorized = checkIsAuthorized({ ownerWallet, moderatorWallets }, req);
      if (!isAuthorized) throw new ValidationError('UNAUTHORIZED', 403);
      // No NFT to send: merch completes through `/ship`, which tracks the despatch.
      if (isNonNFTProduct(listingData)) throw new ValidationError('NOT_NFT_LISTING', 400);
      // Verify a seller-reported delivery txHash actually transfers the NFT on-chain.
      // Auto-deliver mints server-side via claimNFTBook and never reaches this route.
      if (isEVMClassId(classId) && txHash) {
        try {
          const paymentDoc = await likeNFTBookCollection.doc(classId)
            .collection('transactions').doc(paymentId).get();
          if (!paymentDoc.exists) throw new ValidationError('PAYMENT_ID_NOT_FOUND', 404);
          const toWallet = paymentDoc.data()?.wallet;
          // Claim enforces a valid EVM wallet, so a legit delivery always has one.
          // Fail closed on empty/invalid wallet to avoid an unverified /sent bypass.
          if (!toWallet || !isValidEVMAddress(toWallet)) {
            throw new ValidationError('INVALID_WALLET_ADDRESS', 400);
          }
          await verifyNFTTransferTxHash({
            classId, txHash, toWallet, quantity,
          });
        } catch (err) {
          if (err instanceof ValidationError) throw err;
          // Tolerate RPC/network failures so a flaky node does not block delivery.
          // eslint-disable-next-line no-console
          console.error(`Failed to verify delivery tx ${txHash} for class ${classId}:`, err);
        }
      }
      const result = await db.runTransaction(async (t: admin.firestore.Transaction) => {
        const paymentData = await updateNFTBookPostDeliveryData({
          classId,
          paymentId,
          quantity,
          txHash,
        }, t);
        return paymentData;
      });

      const {
        email, wallet: toWallet, isGift, giftInfo,
      } = result;

      const classData = await getNFTClassDataById(classId).catch(() => null);
      const className = classData?.name || classId;

      let senderLocale: string | undefined;
      let senderDisplayName = '';
      try {
        if (email) {
          const info = await fetchUserInfoByEmail(email);
          senderLocale = info.locale;
          senderDisplayName = info.displayName;
        }
      } catch { /* ignore */ }

      if (isGift && giftInfo) {
        const giftInfoTyped = giftInfo as BookGiftInfo;
        const {
          fromName,
          toName,
          toEmail,
        } = giftInfoTyped;
        if (email) {
          await sendNFTBookGiftSentEmail({
            fromEmail: email,
            fromName,
            toName,
            bookName: className,
            txHash,
            language: senderLocale || 'zh',
          });
        }
        if (toEmail) {
          let recipientLocale: string | undefined;
          let recipientDisplayName = '';
          try {
            const info = await fetchUserInfoByEmail(toEmail);
            recipientLocale = info.locale;
            recipientDisplayName = info.displayName;
          } catch { /* ignore */ }
          await sendNFTBookManualDeliverSentEmail({
            email: toEmail,
            classId,
            bookName: className,
            txHash,
            displayName: recipientDisplayName,
            language: recipientLocale || 'zh',
          });
        }
      } else if (email) {
        await sendNFTBookManualDeliverSentEmail({
          email,
          classId,
          bookName: className,
          txHash,
          displayName: senderDisplayName,
          language: senderLocale || 'zh',
        });
      }

      publisher.publish(PUBSUB_TOPIC_MISC, req, {
        logType: 'BookNFTSentUpdate',
        paymentId,
        classId,
        email,
        fromWallet: req.user.wallet,
        toWallet,
        quantity,
        // TODO: parse nftId and wallet from txHash,
        txHash,
        isGift,
      });

      if (isEVMClassId(classId)) {
        try {
          await triggerNFTIndexerUpdate({ classId });
        } catch (err) {
          // eslint-disable-next-line no-console
          console.error(`Failed to trigger NFT indexer update for class ${classId}:`, err);
        }
      }

      res.sendStatus(200);
    } catch (err) {
      next(err);
    }
  },
);

// Merch counterpart of `/sent`: there is no NFT to send, only a parcel.
router.post(
  ['/:classId/ship/:paymentId', '/class/:classId/ship/:paymentId'],
  jwtAuth('write:nftbook'),
  validateParams(BookClassIdPaymentIdParamsSchema),
  validateBody(NFTBookShipBodySchema),
  async (req, res, next) => {
    try {
      const { classId, paymentId } = req.params as Record<string, string>;
      const { trackingNumber } = req.body;
      const listingDoc = await likeNFTBookCollection.doc(classId).get();
      const listingData = listingDoc.data();
      if (!listingData) throw new ValidationError('CLASS_ID_NOT_FOUND', 404);
      const { ownerWallet, moderatorWallets = [], name } = listingData as NFTBookListingInfo;
      const isAuthorized = checkIsAuthorized({ ownerWallet, moderatorWallets }, req);
      if (!isAuthorized) throw new ValidationError('UNAUTHORIZED', 403);
      if (!isShippedProduct(listingData)) throw new ValidationError('NOT_MERCH_LISTING', 400);

      const {
        paymentData: { email },
        isFirstShipment,
        isTrackingNumberChanged,
      } = await markNFTBookMerchOrderShipped({ classId, paymentId, trackingNumber });

      // A re-ship that only corrects the tracking number re-notifies the buyer.
      if (email && (isFirstShipment || isTrackingNumberChanged)) {
        let buyerLocale: string | undefined;
        let buyerDisplayName = '';
        try {
          const info = await fetchUserInfoByEmail(email);
          buyerLocale = info.locale;
          buyerDisplayName = info.displayName;
        } catch { /* ignore */ }
        try {
          await sendNFTBookMerchShippedEmail({
            email,
            productName: name || classId,
            trackingNumber,
            displayName: buyerDisplayName,
            language: buyerLocale || 'zh',
          });
        } catch (err) {
          // The order is already marked shipped; a failed email must not undo that.
          // eslint-disable-next-line no-console
          console.error(`Failed to send shipped email for ${classId}/${paymentId}:`, err);
        }
      }

      publisher.publish(PUBSUB_TOPIC_MISC, req, {
        logType: 'BookMerchOrderShipped',
        paymentId,
        classId,
        email,
        fromWallet: req.user.wallet,
        trackingNumber,
        isFirstShipment,
      });

      res.sendStatus(200);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  ['/:classId/status/:paymentId/remind', '/class/:classId/status/:paymentId/remind'],
  jwtAuth('write:nftbook'),
  validateParams(BookClassIdPaymentIdParamsSchema),
  async (req, res, next) => {
    try {
      const { classId, paymentId } = req.params as Record<string, string>;
      const { wallet } = req.user;
      const [listingDoc, paymentDoc] = await Promise.all([
        likeNFTBookCollection.doc(classId).get(),
        likeNFTBookCollection.doc(classId).collection('transactions').doc(paymentId).get(),
      ]);
      if (!listingDoc.exists) throw new ValidationError('CLASS_ID_NOT_FOUND', 404);
      if (!paymentDoc.exists) throw new ValidationError('PAYMENT_ID_NOT_FOUND', 404);
      const listingData = listingDoc.data();
      if (!listingData) throw new ValidationError('CLASS_ID_NOT_FOUND', 404);
      const paymentData = paymentDoc.data();
      if (!paymentData) throw new ValidationError('PAYMENT_ID_NOT_FOUND', 404);
      const {
        ownerWallet,
        moderatorWallets = [],
      } = listingData as NFTBookListingInfo;
      if (!ownerWallet) throw new ValidationError('OWNER_WALLET_NOT_FOUND', 404);
      const isAuthorized = checkIsAuthorized({ ownerWallet, moderatorWallets }, req);
      if (!isAuthorized) throw new ValidationError('UNAUTHORIZED', 403);
      const {
        email,
        status,
        isGift,
        giftInfo,
        claimToken,
        from,
        lastRemindTimestamp,
      } = paymentData as BookPurchaseData;
      if (!email) throw new ValidationError('EMAIL_NOT_FOUND', 404);
      if (status !== 'paid') throw new ValidationError('STATUS_NOT_PAID', 409);
      if (lastRemindTimestamp && lastRemindTimestamp?.toMillis() > Date.now() - ONE_DAY_IN_MS) {
        throw new ValidationError('TOO_FREQUENT_REMIND', 429);
      }
      const classData = await getNFTClassDataById(classId).catch(() => null);
      const className = classData?.name || classId;

      let recipientLocale: string | undefined;
      let recipientDisplayName = '';
      try {
        const recipientEmail = isGift ? (giftInfo as BookGiftInfo)?.toEmail : email;
        if (recipientEmail) {
          const info = await fetchUserInfoByEmail(recipientEmail);
          recipientLocale = info.locale;
          recipientDisplayName = info.displayName;
        }
      } catch { /* ignore */ }
      const emailLanguage = recipientLocale || 'zh';

      if (isGift && giftInfo) {
        const giftInfoTyped = giftInfo as BookGiftInfo;
        const {
          fromName,
          toName,
          toEmail,
          message,
        } = giftInfoTyped;
        if (toEmail) {
          await sendNFTBookGiftPendingClaimEmail({
            fromName,
            toName,
            toEmail,
            message,
            classId,
            bookName: className,
            paymentId,
            claimToken,
            isResend: true,
            language: emailLanguage,
          });
        }
      } else {
        await sendNFTBookPendingClaimEmail({
          email,
          classId,
          bookName: className,
          paymentId,
          claimToken: claimToken || '',
          from,
          isResend: true,
          displayName: recipientDisplayName,
          language: emailLanguage,
        });
      }

      await likeNFTBookCollection.doc(classId).collection('transactions').doc(paymentId).update({
        lastRemindTimestamp: FieldValue.serverTimestamp(),
      });

      publisher.publish(PUBSUB_TOPIC_MISC, req, {
        logType: 'BookNFTClaimReminderSent',
        paymentId,
        classId,
        email,
        fromWallet: wallet,
      });

      res.sendStatus(200);
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  ['/:classId/orders', '/class/:classId/orders'],
  jwtAuth('read:nftbook'),
  validateParams(BookClassIdParamsSchema),
  async (req, res, next) => {
    try {
      const { classId } = req.params as Record<string, string>;
      const bookDoc = await likeNFTBookCollection.doc(classId).get();
      const bookDocData = bookDoc.data();
      if (!bookDocData) throw new ValidationError('CLASS_ID_NOT_FOUND', 404);
      const { ownerWallet, moderatorWallets = [] } = bookDocData;
      const { wallet } = req.user;
      const isAuthorized = checkIsAuthorized({ ownerWallet, moderatorWallets }, req);
      if (
        !isAuthorized && !LIKER_NFT_BOOK_GLOBAL_READONLY_MODERATOR_ADDRESSES.includes(wallet)
      ) {
        throw new ValidationError('NOT_OWNER_OF_NFT_CLASS', 403);
      }
      const query = await likeNFTBookCollection.doc(classId).collection('transactions')
        .where('isPaid', '==', true)
        .get();
      const docDatas = query.docs.map((d) => ({ id: d.id, ...d.data() }));
      sendValidatedJSON(res, BookOrdersResponseSchema, {
        orders: docDatas.map((d) => filterBookPurchaseData(d as BookPurchaseData)),
      });
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  ['/:classId/messages', '/class/:classId/messages'],
  validateParams(BookClassIdParamsSchema),
  async (req, res, next) => {
    try {
      const { classId } = req.params as Record<string, string>;
      const bookDoc = await likeNFTBookCollection.doc(classId).get();
      if (!bookDoc.exists) throw new ValidationError('CLASS_ID_NOT_FOUND', 404);
      const query = await likeNFTBookCollection.doc(classId).collection('transactions')
        .where('status', '==', 'completed')
        .get();
      const data = query.docs.map((d) => {
        const {
          wallet,
          txHash,
          timestamp,
          message,
        } = d.data();
        return {
          wallet,
          txHash,
          timestamp: timestamp?.toMillis(),
          message,
        };
      });
      sendValidatedJSON(res, BookPurchaseMessagesResponseSchema, {
        messages: data,
      });
    } catch (err) {
      next(err);
    }
  },
);

export default router;
