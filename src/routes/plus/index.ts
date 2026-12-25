import { Router } from 'express';
import { checksumAddress, isAddress } from 'viem';
import type { z } from 'zod';
import checkoutRateLimit from '../../middleware/checkoutRateLimit';
import { jwtAuth, jwtOptionalAuth } from '../../middleware/jwt';
import { validateBody, validateParams, validateQuery } from '../../middleware/validate';
import { ValidationError } from '../../util/ValidationError';
import {
  PlusAffiliateParamsSchema,
  PlusAffiliateResponseSchema,
  PlusAffiliateSettleBodySchema,
  PlusAffiliateSettleResponseSchema,
  PlusCartIdParamsSchema,
  PlusGiftCartStatusResponseSchema,
  PlusGiftNewBodySchema,
  PlusGiftNewQuerySchema,
  PlusGiftNewResponseSchema,
  PlusGiftStatusResponseSchema,
  PlusNewBodySchema,
  PlusNewQuerySchema,
  PlusNewResponseSchema,
  PlusPortalResponseSchema,
  PlusPriceBodySchema,
  PlusReadingUsageBodySchema,
  PlusReadingUsageResponseSchema,
  PlusSelfAffiliateResponseSchema,
  PlusSettleBodySchema,
  PlusSettleQuerySchema,
  PlusSettleResponseSchema,
  PlusSweepBodySchema,
  PlusSweepResponseSchema,
  PlusVoicesResponseSchema,
} from '../../util/api/plus/schemas';
import { likeNFTBookUserCollection, userCollection } from '../../util/firebase';
import type { PlusSelfAffiliateEntry } from '../../util/api/plus/schemas';
import { plusReadingServiceAuth } from '../../middleware/plus-reading-service-auth';
import { plusSettleAdminAuth } from '../../middleware/plus-settle-admin-auth';
import {
  getUsageDayId, isPlusReadingFunded, recordPlusReadingUsage,
} from '../../util/api/plus/revenueShare';
import { formatAffiliatePayoutCSV } from '../../util/api/plus/affiliatePayout';
import { settlePlusAffiliatePayouts } from '../../util/api/plus/affiliatePayoutJob';
import { formatPlusSettleCSV, settlePlusReadingPeriod, sweepPlusReadingPendingPayouts } from '../../util/api/plus/settleJob';
import { getBookUserInfo, getBookUserInfoFromWallet, getBookUserInfoFromLikerId } from '../../util/api/likernft/book/user';
import type { NFTBookUserData } from '../../types/book';
import { getStripeClient } from '../../util/stripe';
import {
  BOOK3_HOSTNAME, PLUS_MONTHLY_PRICE, PLUS_YEARLY_PRICE, PUBSUB_TOPIC_MISC,
  SUPPORTED_PLUS_CURRENCIES,
} from '../../constant';
import type { LikerPlusTier, SupportedPlusCurrency } from '../../constant';
import { convertUSDPriceToCurrency } from '../../util/pricing';
import {
  createNewPlusCheckoutSession,
  getPlusStripeInterval,
  getPlusTierUSDPrice,
  updatePlusPendingTier,
  updateSubscriptionPeriod,
  type PlusPeriod,
} from '../../util/api/plus';
import {
  claimPlusGiftCart,
  createPlusGiftCheckoutSession,
  getPlusGiftCartData,
} from '../../util/api/plus/gift';
import publisher from '../../util/gcloudPub';
import { getUserWithCivicLikerPropertiesByWallet } from '../../util/api/users';
import { resolveAttributionUserId } from '../../util/api/users/handle';
import logServerEvents from '../../util/logServerEvents';
import {
  checkUserNameValid, filterPlusGiftCartData, normalizeLikerId, sendValidatedJSON,
} from '../../util/ValidationHelper';
import revenueCatRouter from './revenuecat';
import sharedMemberRouter from './shared';
import { getIpCountryFromRequest } from '../../util/misc';

const router = Router();

router.use('/revenuecat', revenueCatRouter);
router.use('/shared', sharedMemberRouter);

// Internal: the 3ook.com backend forwards already-paced Plus reading/TTS usage
// deltas here (service-secret auth, no user JWT) to fund the reading-library
// revenue share. Recorded into a per-(book, day) ledger with a per-reader grain.
router.post('/reading/usage', plusReadingServiceAuth, validateBody(PlusReadingUsageBodySchema), async (req, res, next) => {
  try {
    // Accept either a single (legacy flat) entry or a batch under `entries`.
    const entries = Array.isArray(req.body.entries) ? req.body.entries : [req.body];
    // A batch usually repeats one reader, so look each up once per request.
    const fundingByWallet = new Map<string, boolean>();
    const getIsReaderFunded = async (wallet: string) => {
      const key = wallet.toLowerCase();
      if (!fundingByWallet.has(key)) {
        const likerPlus = (await getUserWithCivicLikerPropertiesByWallet(wallet))?.likerPlus;
        const giverId = likerPlus?.currentType === 'shared' ? likerPlus.grantedBy : undefined;
        const giverDoc = giverId ? await userCollection.doc(giverId).get() : undefined;
        fundingByWallet.set(key, isPlusReadingFunded(likerPlus, giverDoc?.data()?.likerPlus));
      }
      return fundingByWallet.get(key) as boolean;
    };

    const results: Array<{ dayId: string; applied: boolean }> = [];
    for (const entry of entries) {
      const {
        id,
        readerWallet,
        classId,
        readingTimeMs,
        ttsTimeMs,
        nonLibraryReadingTimeMs,
        nonLibraryTtsTimeMs,
        occurredAt,
        ipCountry,
      } = entry;

      // Nothing to record, but report a dayId so the forwarder treats it as acked.
      if (readingTimeMs <= 0 && ttsTimeMs <= 0
        && nonLibraryReadingTimeMs <= 0 && nonLibraryTtsTimeMs <= 0) {
        results.push({ dayId: getUsageDayId(occurredAt ?? Date.now()), applied: false });
        // eslint-disable-next-line no-continue
        continue;
      }

      const { dayId, applied } = await recordPlusReadingUsage({
        id,
        readerWallet,
        classId,
        readingTimeMs,
        ttsTimeMs,
        nonLibraryReadingTimeMs,
        nonLibraryTtsTimeMs,
        isReaderFunded: (readingTimeMs > 0 || ttsTimeMs > 0)
          && await getIsReaderFunded(readerWallet),
        occurredAt,
        // From the entry, never getIpCountryFromRequest: the header is the forwarder's.
        ipCountry,
      });
      results.push({ dayId, applied });
    }

    sendValidatedJSON(res, PlusReadingUsageResponseSchema, {
      success: true,
      dayId: results[0].dayId,
      results,
    });
  } catch (err) {
    next(err);
  }
});

// Admin/cron: settle the Plus reading revenue share for a `YYYY-MM` (month) or `YYYY-MM-DD`
// (day) period — accrue the pool, freeze usage, price each book, and pay payees via Stripe
// Connect. `dryRun` returns the full allocation without writing or transferring — run it
// first to eyeball the split, to preview an in-progress day, or to re-review a settled
// period. `?format=csv` returns the per-(book, payee) rows as a downloadable file.
router.post('/admin/reading/settle', plusSettleAdminAuth, validateQuery(PlusSettleQuerySchema), validateBody(PlusSettleBodySchema), async (req, res, next) => {
  try {
    const {
      periodId, dryRun = false, mode, includePayouts: wantPayouts,
    } = req.body;
    const isCSV = req.query.format === 'csv';
    // The CSV is payout-grain, so it needs the rows regardless of what the body asked for.
    const includePayouts = isCSV || !!wantPayouts;
    const result = await settlePlusReadingPeriod({
      periodId, dryRun, mode, includePayouts,
    });
    if (isCSV) {
      // Sets both the csv content type and an RFC 6266-escaped filename.
      res.attachment(`plus-settle-${periodId}${dryRun ? '-dryrun' : ''}.csv`);
      res.send(formatPlusSettleCSV(result));
      return;
    }
    sendValidatedJSON(res, PlusSettleResponseSchema, { success: true, ...result });
  } catch (err) {
    next(err);
  }
});

// Admin/cron: re-attempt payouts left `pending` by earlier settles (payees who have
// since completed Stripe Connect onboarding). Idempotent; `dryRun` previews only.
router.post('/admin/reading/sweep', plusSettleAdminAuth, validateBody(PlusSweepBodySchema), async (req, res, next) => {
  try {
    const { dryRun = false } = req.body;
    const result = await sweepPlusReadingPendingPayouts({ dryRun });
    sendValidatedJSON(res, PlusSweepResponseSchema, { success: true, ...result });
  } catch (err) {
    next(err);
  }
});

// Admin/cron: pay the month's Plus subscription affiliate commission via Stripe Connect,
// including commission left pending by earlier runs. `dryRun` returns the plan only.
// `?format=csv` returns one row per unpaid subscription as a downloadable file.
router.post('/admin/affiliate/settle', plusSettleAdminAuth, validateQuery(PlusSettleQuerySchema), validateBody(PlusAffiliateSettleBodySchema), async (req, res, next) => {
  try {
    const { periodId, dryRun = false } = req.body;
    const result = await settlePlusAffiliatePayouts({ periodId, dryRun });
    if (req.query.format === 'csv') {
      res.attachment(`plus-affiliate-payout-${result.periodId}${dryRun ? '-dryrun' : ''}.csv`);
      res.send(formatAffiliatePayoutCSV(result.rows));
      return;
    }
    sendValidatedJSON(res, PlusAffiliateSettleResponseSchema, { success: true, ...result });
  } catch (err) {
    next(err);
  }
});

router.post('/new', jwtAuth('write:plus'), checkoutRateLimit, validateQuery(PlusNewQuerySchema), validateBody(PlusNewBodySchema), async (req, res, next) => {
  const { period = 'monthly', tier = 'plus' } = req.query as Record<string, string>;
  const { from, currency } = req.query as Record<string, string>;
  const {
    gaClientId,
    gaSessionId,
    gadClickId,
    gadSource,
    fbClickId,
    fbp,
    fbc,
    posthogDistinctId,
    referrer,
    utmCampaign,
    utmSource,
    utmMedium,
    utmContent,
    utmTerm,
    initialUtmCampaign,
    initialUtmSource,
    initialUtmMedium,
    coupon,
    trialPeriodDays = 0,
    mustCollectPaymentMethod,
    giftClassId,
    giftPriceIndex = '0',
    isApp,
    uiMode,
  } = req.body;
  try {
    if (period !== 'yearly' && giftClassId) {
      throw new ValidationError('Gift subscriptions are only available for yearly plans.', 400);
    }
    if (period === 'yearly' && trialPeriodDays > 0 && giftClassId) {
      throw new ValidationError('Gift subscriptions cannot have a trial period.', 400);
    }
    if (tier === 'civic' && trialPeriodDays > 0) {
      throw new ValidationError('Civic subscriptions do not support trial periods.', 400);
    }
    if (currency !== undefined
      && !SUPPORTED_PLUS_CURRENCIES.includes(currency as SupportedPlusCurrency)) {
      throw new ValidationError('UNSUPPORTED_CURRENCY', 400);
    }
    const checkoutCurrency = (currency as SupportedPlusCurrency) || 'usd';
    const clientIp = req.headers['x-real-ip'] as string || req.ip;
    const ipCountry = getIpCountryFromRequest(req);
    const userAgent = req.get('User-Agent');
    const {
      session,
      paymentId,
      priceId,
      email,
    } = await createNewPlusCheckoutSession(
      {
        period: period as PlusPeriod,
        tier: tier as LikerPlusTier,
        trialPeriodDays,
        mustCollectPaymentMethod,
        giftClassId,
        giftPriceIndex,
        coupon,
        currency: checkoutCurrency,
        isApp,
        uiMode,
      },
      {
        from: from as string,
        gaClientId,
        gaSessionId,
        gadClickId,
        gadSource,
        fbClickId,
        fbp,
        fbc,
        referrer,
        userAgent,
        clientIp,
        ipCountry,
        utm: {
          campaign: utmCampaign,
          source: utmSource,
          medium: utmMedium,
          content: utmContent,
          term: utmTerm,
        },
        initialUtm: {
          campaign: initialUtmCampaign,
          source: initialUtmSource,
          medium: initialUtmMedium,
        },
      },
      req,
    );
    sendValidatedJSON(res, PlusNewResponseSchema, {
      sessionId: session.id,
      url: session.url,
      clientSecret: session.client_secret,
      paymentId,
      priceId,
    });

    await logServerEvents('InitiateCheckout', {
      email,
      items: [{
        productId: `${tier}-${period}`,
        quantity: 1,
      }],
      userAgent,
      clientIp,
      value: convertUSDPriceToCurrency(
        getPlusTierUSDPrice(tier as LikerPlusTier, period as PlusPeriod),
        checkoutCurrency,
      ),
      currency: checkoutCurrency.toUpperCase(),
      paymentId,
      referrer,
      fbClickId,
      fbp,
      fbc,
      evmWallet: req.user?.evmWallet,
      gaClientId,
      gaSessionId,
      posthogDistinctId,
      extraProperties: {
        period: getPlusStripeInterval(period as PlusPeriod),
        tier,
        price_id: priceId,
      },
    });
    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'PlusCheckoutSessionCreated',
      sessionId: session.id,
      period,
      tier,
      uiMode: uiMode || 'hosted',
      wallet: req.user?.wallet,
      likeWallet: req.user?.likeWallet,
      evmWallet: req.user?.evmWallet,
      from,
      gadClickId,
      gadSource,
      fbClickId,
      utmCampaign,
      utmSource,
      utmMedium,
      utmContent,
      utmTerm,
      referrer,
    });
  } catch (error) {
    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'PlusCheckoutSessionError',
      period,
      tier,
      wallet: req.user?.wallet,
      likeWallet: req.user?.likeWallet,
      evmWallet: req.user?.evmWallet,
      error: (error as Error).message,
    });
    next(error);
  }
});

router.post('/gift/new', jwtAuth('write:plus'), checkoutRateLimit, validateQuery(PlusGiftNewQuerySchema), validateBody(PlusGiftNewBodySchema), async (req, res, next) => {
  const { period = 'yearly' } = req.query as Record<string, string>;
  const { from, currency } = req.query as Record<string, string>;
  const { quantity } = req.query as unknown as { quantity: number };
  const {
    gaClientId,
    gaSessionId,
    gadClickId,
    gadSource,
    fbClickId,
    fbp,
    fbc,
    posthogDistinctId,
    referrer,
    utmCampaign,
    utmSource,
    utmMedium,
    utmContent,
    utmTerm,
    coupon,
    giftInfo,
    isApp,
  } = req.body;
  try {
    if (currency !== undefined
      && !SUPPORTED_PLUS_CURRENCIES.includes(currency as SupportedPlusCurrency)) {
      throw new ValidationError('UNSUPPORTED_CURRENCY', 400);
    }
    const checkoutCurrency = (currency as SupportedPlusCurrency) || 'usd';
    const clientIp = req.headers['x-real-ip'] as string || req.ip;
    const ipCountry = getIpCountryFromRequest(req);
    const userAgent = req.get('User-Agent');
    const {
      session,
      paymentId,
      priceId,
      email,
    } = await createPlusGiftCheckoutSession(
      {
        period: period as PlusPeriod,
        quantity,
        giftInfo,
        coupon,
        currency: checkoutCurrency,
        isApp,
      },
      {
        from: from as string,
        gaClientId,
        gaSessionId,
        gadClickId,
        gadSource,
        fbClickId,
        fbp,
        fbc,
        referrer,
        userAgent,
        clientIp,
        ipCountry,
        utm: {
          campaign: utmCampaign,
          source: utmSource,
          medium: utmMedium,
          content: utmContent,
          term: utmTerm,
        },
      },
      req,
    );
    sendValidatedJSON(res, PlusGiftNewResponseSchema, {
      sessionId: session.id,
      url: session.url,
      paymentId,
    });

    const giftUnitValue = convertUSDPriceToCurrency(
      period === 'yearly' ? PLUS_YEARLY_PRICE : PLUS_MONTHLY_PRICE,
      checkoutCurrency,
    );
    await logServerEvents('InitiateCheckout', {
      email,
      items: [{
        productId: `plus-gift-${period}`,
        quantity,
      }],
      userAgent,
      clientIp,
      value: giftUnitValue * quantity,
      currency: checkoutCurrency.toUpperCase(),
      paymentId,
      referrer,
      fbClickId,
      fbp,
      fbc,
      evmWallet: req.user?.evmWallet,
      gaClientId,
      gaSessionId,
      posthogDistinctId,
      extraProperties: {
        period: getPlusStripeInterval(period as PlusPeriod),
        price_id: priceId,
      },
    });
    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'PlusGiftCheckoutSessionCreated',
      sessionId: session.id,
      period,
      quantity,
      wallet: req.user?.wallet,
      likeWallet: req.user?.likeWallet,
      evmWallet: req.user?.evmWallet,
      giftToEmail: giftInfo.toEmail,
      giftFromName: giftInfo.fromName,
      giftToName: giftInfo.toName,
      giftMessage: giftInfo.message,
      gadClickId,
      gadSource,
      fbClickId,
      utmCampaign,
      utmSource,
      utmMedium,
      utmContent,
      utmTerm,
      referrer,
    });
  } catch (error) {
    next(error);
  }
});

router.post('/gift/:cartId/claim', jwtAuth('write:plus'), validateParams(PlusCartIdParamsSchema), async (req, res, next) => {
  const { cartId } = req.params as Record<string, string>;
  const { token } = req.query as Record<string, string>;
  try {
    if (!cartId) {
      throw new ValidationError('MISSING_CART_ID');
    }
    if (!token) {
      throw new ValidationError('MISSING_CLAIM_TOKEN');
    }
    await claimPlusGiftCart({
      cartId: cartId as string,
      token: token as string,
      wallet: req.user?.wallet,
    });
    res.sendStatus(200);

    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'PlusGiftClaimed',
      cartId,
      wallet: req.user?.wallet,
    });
  } catch (error) {
    next(error);
  }
});

router.post('/price', jwtAuth('write:plus'), validateBody(PlusPriceBodySchema), async (req, res, next) => {
  const {
    period,
    tier,
    giftClassId,
    giftPriceIndex = '0',
  } = req.body;
  try {
    if (giftClassId && period !== 'yearly') {
      throw new ValidationError('Gift books are only available for yearly plans.', 400);
    }
    const { wallet } = req.user;
    const userInfo = await getUserWithCivicLikerPropertiesByWallet(wallet);
    if (!userInfo?.likerPlus) {
      throw new ValidationError('No Liker Plus subscription found for this user.', 404);
    }
    const { subscriptionId, period: existingPeriod } = userInfo.likerPlus;
    if (!subscriptionId) {
      throw new ValidationError('No subscription found for this user.', 404);
    }
    // Pre-Civic records have no tier; they are Plus.
    const existingTier: LikerPlusTier = userInfo.likerPlus.tier || 'plus';
    // A requested downgrade only reaches `tier` at renewal, so the marker carries the
    // current intent: without it, undoing one reads as a no-op and 400s until then,
    // and a bare period change would re-target the tier the member is leaving.
    const effectiveTier: LikerPlusTier = userInfo.likerPlus.pendingTier || existingTier;
    const targetTier: LikerPlusTier = tier || effectiveTier;
    const isPlanChanged = await updateSubscriptionPeriod(subscriptionId, period, {
      tier: targetTier,
      giftClassId,
      giftPriceIndex,
    });
    try {
      await updatePlusPendingTier(userInfo.user, {
        currentTier: existingTier,
        targetTier,
        pendingTier: userInfo.likerPlus.pendingTier,
      });
    } catch (err) {
      // Stripe already switched, so failing the request here would report a successful
      // change as an error. Retrying the same request repairs the marker.
      publisher.publish(PUBSUB_TOPIC_MISC, req, {
        logType: 'PlusPendingTierUpdateFailed',
        subscriptionId,
        tier: targetTier,
        wallet,
        error: (err as Error).message,
      });
    }
    // Checked after the marker write, so a retry after a failed write still repairs it.
    if (!isPlanChanged) {
      throw new ValidationError('Subscription plan is already set to this value.', 400);
    }
    res.sendStatus(200);

    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'PlusSubscriptionPlanUpdated',
      subscriptionId,
      period,
      tier: targetTier,
      previousPeriod: existingPeriod,
      previousTier: existingTier,
      wallet,
    });
  } catch (error) {
    next(error);
  }
});

router.get('/gift/:cartId/status', jwtOptionalAuth('read:plus'), validateParams(PlusCartIdParamsSchema), async (req, res, next) => {
  try {
    const { cartId } = req.params as Record<string, string>;
    const { token } = req.query as Record<string, string>;
    if (!token && !req.user) throw new ValidationError('MISSING_TOKEN');
    const cartData = await getPlusGiftCartData(cartId);
    const {
      claimToken,
    } = cartData;
    if (token !== claimToken) {
      if (!req.user || req.user.wallet !== cartData.wallet) {
        throw new ValidationError('INVALID_CLAIM_TOKEN');
      }
    }
    sendValidatedJSON(res, PlusGiftCartStatusResponseSchema, filterPlusGiftCartData(cartData));
  } catch (error) {
    next(error);
  }
});

router.get('/gift', jwtAuth('read:plus'), async (req, res, next) => {
  try {
    const { wallet } = req.user;
    const userInfo = await getUserWithCivicLikerPropertiesByWallet(wallet);
    if (!userInfo?.likerPlus) {
      throw new ValidationError('No Liker Plus subscription found for this user.', 404);
    }
    const { likerPlus } = userInfo;
    const { subscriptionId } = likerPlus;
    // Stripe (web) keeps the gift in the subscription metadata; RevenueCat (mobile)
    // has no Stripe subscription, so the grant handler persisted it on the shared
    // record. Read the same fields from whichever owns the record.
    const giftSource: {
      giftClassId?: string;
      giftCartId?: string;
      giftPaymentId?: string;
      giftClaimToken?: string;
      affiliateFrom?: string;
    } = subscriptionId
      ? (await getStripeClient().subscriptions.retrieve(subscriptionId)).metadata
      : likerPlus;
    sendValidatedJSON(res, PlusGiftStatusResponseSchema, {
      giftClassId: giftSource.giftClassId,
      giftCartId: giftSource.giftCartId,
      giftPaymentId: giftSource.giftPaymentId,
      giftClaimToken: giftSource.giftClaimToken,
      affiliateFrom: giftSource.affiliateFrom,
    });
  } catch (error) {
    next(error);
  }
});

// Shape a single affiliate's book-user config into the public response. Shared by
// the per-likerId lookup and the authenticated self view so both stay in sync.
function buildAffiliateConfigResponse(bookUserInfo: NFTBookUserData | null | undefined) {
  const affiliateConfig = bookUserInfo?.affiliateConfig;
  const isPlusDiscountAllowed = !!bookUserInfo?.isPlusDiscountAllowed;
  if (!affiliateConfig?.active) {
    return { active: false as const, isPlusDiscountAllowed };
  }
  return {
    active: true as const,
    affiliateClassIds: (Array.isArray(affiliateConfig.affiliateClassIds)
      ? affiliateConfig.affiliateClassIds : [])
      .filter((id): id is string => typeof id === 'string')
      .map((id) => id.toLowerCase()),
    affiliatePublisherWallets: (Array.isArray(affiliateConfig.affiliatePublisherWallets)
      ? affiliateConfig.affiliatePublisherWallets : [])
      .filter((w): w is `0x${string}` => typeof w === 'string' && isAddress(w))
      .map((w) => checksumAddress(w)),
    giftBooks: (affiliateConfig.giftBooks || []).map((b) => ({
      classId: b.classId,
      priceIndex: b.priceIndex || 0,
    })),
    giftOnTrial: !!affiliateConfig.giftOnTrial,
    isPlusDiscountAllowed,
    customVoices: (affiliateConfig.customVoices || []).map((v) => ({
      id: v.id,
      name: v.name,
      language: v.language,
      avatarUrl: v.avatarUrl,
      providerVoiceId: v.providerVoiceId,
    })),
  };
}

// Authenticated self view: the affiliate-voice sources the caller may use. An
// active affiliate may use their own voices as if attributed to themselves
// (self first), plus their real `plusAffiliateFrom` affiliate if any (additive).
router.get('/affiliate', jwtAuth('read:plus'), async (req, res, next) => {
  try {
    const { wallet } = req.user;
    const userInfo = await getUserWithCivicLikerPropertiesByWallet(wallet);
    if (!userInfo) {
      throw new ValidationError('USER_NOT_FOUND', 404);
    }
    const selfWallet = userInfo.evmWallet || userInfo.likeWallet;
    // Legacy records store the handle that was on the referral link, current ones
    // store the internal id. Resolve before comparing, or an affiliate who has
    // since renamed is listed twice — once as self, once as the referrer.
    const [selfBookUserInfo, realAffiliateFrom] = await Promise.all([
      selfWallet ? getBookUserInfo(selfWallet) : undefined,
      userInfo.plusAffiliateFrom
        ? resolveAttributionUserId(userInfo.plusAffiliateFrom)
        : undefined,
    ]);
    // Self first, then the real affiliate (skipped when it is the user themselves).
    // Self is only offered when its own config is active.
    const affiliates: PlusSelfAffiliateEntry[] = [];
    // The emitted value is the current handle, not the internal id: it is what the
    // client puts in `from=@…` links, so it is what has to be a valid handle.
    if (checkUserNameValid(userInfo.handle)) {
      const selfConfig = buildAffiliateConfigResponse(selfBookUserInfo);
      if (selfConfig.active) {
        affiliates.push({ likerId: userInfo.handle, isSelf: true, ...selfConfig });
      }
    }
    if (realAffiliateFrom && realAffiliateFrom !== userInfo.user) {
      const realInfo = await getBookUserInfoFromLikerId(realAffiliateFrom);
      const realHandle = realInfo?.likerUserInfo?.handle || realAffiliateFrom;
      if (checkUserNameValid(realHandle)) {
        affiliates.push({
          likerId: realHandle,
          isSelf: false,
          ...buildAffiliateConfigResponse(realInfo?.bookUserInfo),
        });
      }
    }
    sendValidatedJSON(res, PlusSelfAffiliateResponseSchema, { affiliates });
  } catch (error) {
    next(error);
  }
});

router.get('/affiliate/:likerId', validateParams(PlusAffiliateParamsSchema), async (req, res, next) => {
  try {
    const { likerId } = req.params as Record<string, string>;
    const normalizedLikerId = normalizeLikerId(likerId);
    if (!checkUserNameValid(normalizedLikerId)) {
      throw new ValidationError('Invalid likerId', 400);
    }
    const userInfo = await getBookUserInfoFromLikerId(normalizedLikerId);
    const response = buildAffiliateConfigResponse(userInfo?.bookUserInfo);
    sendValidatedJSON(res, PlusAffiliateResponseSchema, response);
  } catch (error) {
    next(error);
  }
});

type PlusVoicesResponse = z.infer<typeof PlusVoicesResponseSchema>;
// In-process cache: the affiliate set is small and changes rarely, and the
// 3ook.com backend caches its own copy too, so 5 minutes of staleness is fine.
// The in-flight promise is cached (not just the result) so concurrent misses
// on this unauthenticated route share one Firestore rebuild.
const ALL_VOICES_CACHE_TTL_MS = 5 * 60 * 1000;
let allVoicesCache: { data: Promise<PlusVoicesResponse>; expiresAt: number } | null = null;

async function fetchAllAffiliateVoices(): Promise<PlusVoicesResponse> {
  const snapshot = await likeNFTBookUserCollection
    .where('affiliateConfig.active', '==', true)
    .get();
  const entries = await Promise.all(snapshot.docs.map(async (doc) => {
    const config = buildAffiliateConfigResponse(doc.data());
    if (!config.active || !config.customVoices.length) return null;
    // Doc id is the affiliate's wallet; voices need the likerId identity.
    const likerUser = await getUserWithCivicLikerPropertiesByWallet(doc.id)
      .catch(() => null);
    if (!likerUser) return null;
    return {
      likerId: likerUser.user,
      affiliateClassIds: config.affiliateClassIds,
      affiliatePublisherWallets: config.affiliatePublisherWallets,
      customVoices: config.customVoices,
    };
  }));
  return {
    affiliates: entries.filter((entry): entry is NonNullable<typeof entry> => !!entry),
  };
}

// All active affiliate voice configs — the Civic premium-voice pool. Public:
// every field here is already exposed per-likerId by GET /plus/affiliate/:likerId.
router.get('/voices', async (req, res, next) => {
  try {
    if (!allVoicesCache || allVoicesCache.expiresAt <= Date.now()) {
      const data = fetchAllAffiliateVoices();
      const entry = { data, expiresAt: Date.now() + ALL_VOICES_CACHE_TTL_MS };
      allVoicesCache = entry;
      // A failed rebuild must not be served for the whole TTL, but a stale
      // rejection must not evict a newer entry either.
      data.catch(() => { if (allVoicesCache === entry) allVoicesCache = null; });
    }
    sendValidatedJSON(res, PlusVoicesResponseSchema, await allVoicesCache.data);
  } catch (error) {
    next(error);
  }
});

router.post('/portal', jwtAuth('write:plus'), async (req, res, next) => {
  try {
    const { wallet } = req.user;
    const userInfo = await getBookUserInfoFromWallet(wallet);
    const { bookUserInfo } = userInfo || {};
    const customerId = bookUserInfo?.stripeCustomerId;
    if (!customerId) {
      publisher.publish(PUBSUB_TOPIC_MISC, req, {
        logType: 'PlusBillingPortalNoCustomerId',
        wallet,
      });
      throw new ValidationError('No Stripe customer ID found for this user. Please subscribe first.', 400);
    }
    const session = await getStripeClient().billingPortal.sessions.create({
      customer: customerId,
      return_url: `https://${BOOK3_HOSTNAME}/account?action=billing-return`,
    });

    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'PlusBillingPortalSessionCreated',
      sessionId: session.id,
      wallet,
      customerId,
    });

    sendValidatedJSON(res, PlusPortalResponseSchema, {
      sessionId: session.id,
      url: session.url,
    });
  } catch (error) {
    publisher.publish(PUBSUB_TOPIC_MISC, req, {
      logType: 'PlusBillingPortalError',
      wallet: req.user?.wallet,
      error: (error as Error).message,
    });
    next(error);
  }
});

router.post('/retry', jwtAuth('write:plus'), async (req, res, next) => {
  try {
    const { wallet } = req.user;
    const userInfo = await getUserWithCivicLikerPropertiesByWallet(wallet);
    if (!userInfo?.likerPlus) {
      throw new ValidationError('No Liker Plus subscription found for this user.', 404);
    }
    const { subscriptionId, subscriptionStatus } = userInfo.likerPlus;
    if (!subscriptionId) {
      throw new ValidationError('No subscription found for this user.', 404);
    }
    if (subscriptionStatus && subscriptionStatus !== 'past_due') {
      throw new ValidationError('Subscription is not in past_due status.', 400);
    }
    const stripe = getStripeClient();
    const invoices = await stripe.invoices.list({
      subscription: subscriptionId,
      status: 'open',
      limit: 1,
    });
    if (!invoices.data.length) {
      throw new ValidationError('No open invoice found for this subscription.', 404);
    }
    await stripe.invoices.pay(invoices.data[0].id);
    res.sendStatus(200);
  } catch (error) {
    next(error);
  }
});

export default router;
