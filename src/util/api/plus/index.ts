import type Stripe from 'stripe';
import { v4 as uuidv4 } from 'uuid';
import type { LikerPlusData, LikerPlusSubscriptionStatus, UserCivicLikerProperties } from '../../../types/user';

import { getPlusPageURL, getPlusSuccessPageURL } from '../../liker-land';
import {
  ONE_DAY_IN_MS,
  LIKER_PLUS_TIERS,
  PLUS_CIVIC_MONTHLY_PRICE,
  PLUS_CIVIC_YEARLY_PRICE,
  PLUS_MONTHLY_PRICE,
  PLUS_PAID_TRIAL_PERIOD_DAYS_THRESHOLD,
  PLUS_PAID_TRIAL_PRICE,
  PLUS_FREE_TRIAL_FROM,
  PLUS_FREE_TRIAL_UNTIL,
  PLUS_YEARLY_PRICE,
  PUBSUB_TOPIC_MISC,
  STRIPE_PAYMENT_INTENT_EXPAND_OBJECTS,
  SUPPORTED_PLUS_CURRENCIES,
} from '../../../constant';
import type { LikerPlusTier, SupportedCheckoutUIMode, SupportedPlusCurrency } from '../../../constant';
import { convertCurrencyToUSDPrice, convertUSDPriceToCurrency } from '../../pricing';
import { getBookUserInfoFromWallet, getBookUserInfoFromLikerId } from '../likernft/book/user';
import { getStripeClient, resolveCheckoutDiscountsFromCoupon } from '../../stripe';
import {
  userCollection, FieldValue, Timestamp,
} from '../../firebase';
import { getCustomerType, getPaymentUpdateFields } from '../users/payment';
import publisher from '../../gcloudPub';

import {
  LIKER_PLUS_MONTHLY_PRICE_ID,
  LIKER_PLUS_YEARLY_PRICE_ID,
  LIKER_PLUS_PRODUCT_ID,
  LIKER_PLUS_CIVIC_MONTHLY_PRICE_ID,
  LIKER_PLUS_CIVIC_YEARLY_PRICE_ID,
  LIKER_PLUS_CIVIC_PRODUCT_ID,
  LIKER_PLUS_TRIAL_CONVERSION_RATE,
  LIKER_PLUS_LTV,
} from '../../../../config/config';
import {
  getUserWithCivicLikerProperties,
  getUserWithCivicLikerPropertiesByWallet,
  hasLivePlusAccess,
} from '../users/getPublicInfo';
import { resolveAttributionUserId } from '../users/handle';
import {
  extendSharedMemberAccess,
  isSharedGrantedLikerPlus,
  revokeSharedMemberAccess,
} from './sharedMember';
import { calculatePlusDailyValue, recordPlusSubscriptionAccrual } from './revenueShare';
import { payPlusSubscriptionAirdrop } from './airdrop';
import { getPlusAcquisitionSlackEvent, sendPlusSubscriptionSlackNotification } from '../../slack';
import {
  createAirtableSubscriptionPaymentRecord,
  updateAirtableSubscriptionStatus,
} from '../../airtable';
import { createFreeBookCartFromSubscription } from '../likernft/book/cart';
import { createPlusGiftClaimPaymentRecord, getPlusGiftCartPayment } from './gift';
import { ValidationError } from '../../ValidationError';
import { checkUserNameValid, normalizeLikerId } from '../../ValidationHelper';
import logServerEvents from '../../logServerEvents';
import { mapPlusEntitlementPersonProperties, setPostHogPersonProperties } from '../../posthog';
import { updateIntercomUserAttributes, sendIntercomEvent } from '../../intercom';

export type PlusPeriod = 'monthly' | 'yearly';

// Map a Stripe product id to its Plus tier; null for non-Plus products. The
// non-empty guard on the Civic id keeps an unconfigured deployment (both ids
// '') from ever tier-matching a foreign product.
export function derivePlusTierFromProductId(productId?: string | null): LikerPlusTier | null {
  if (productId === LIKER_PLUS_PRODUCT_ID) return 'plus';
  if (LIKER_PLUS_CIVIC_PRODUCT_ID && productId === LIKER_PLUS_CIVIC_PRODUCT_ID) return 'civic';
  return null;
}

// LIKER_PLUS_TIERS is ordered low to high, and rank is the only thing separating an
// upgrade (bill now) from a downgrade (credit at renewal), so both directions read
// from one comparator rather than open-coding indexOf at each call site.
function getLikerPlusTierRank(tier: LikerPlusTier): number {
  return LIKER_PLUS_TIERS.indexOf(tier);
}

export function isLikerPlusTierUpgrade(fromTier: LikerPlusTier, toTier: LikerPlusTier): boolean {
  return getLikerPlusTierRank(toTier) > getLikerPlusTierRank(fromTier);
}

export function isLikerPlusTierDowngrade(fromTier: LikerPlusTier, toTier: LikerPlusTier): boolean {
  return getLikerPlusTierRank(toTier) < getLikerPlusTierRank(fromTier);
}

export function getPlusPriceId(tier: LikerPlusTier, period: PlusPeriod): string {
  if (tier === 'civic') {
    return period === 'yearly' ? LIKER_PLUS_CIVIC_YEARLY_PRICE_ID : LIKER_PLUS_CIVIC_MONTHLY_PRICE_ID;
  }
  return period === 'yearly' ? LIKER_PLUS_YEARLY_PRICE_ID : LIKER_PLUS_MONTHLY_PRICE_ID;
}

// The Stripe plan interval, which the invoice-driven Plus events report as `period`.
export function getPlusStripeInterval(period: PlusPeriod): 'month' | 'year' {
  return period === 'yearly' ? 'year' : 'month';
}

// The Plus-tier USD price for a Stripe plan interval. Civic funds the reading
// rev-share pool at this rate instead of its own 10× price (flat rev-share,
// product decision). Do NOT refactor callers back to "derive from the charge".
export function getPlusEquivalentUSDPrice(interval?: string): number {
  return interval === 'year' ? PLUS_YEARLY_PRICE : PLUS_MONTHLY_PRICE;
}

// Sticker USD price of a tier/period pair, for analytics value signals.
export function getPlusTierUSDPrice(tier: LikerPlusTier, period: PlusPeriod): number {
  if (tier === 'civic') {
    return period === 'yearly' ? PLUS_CIVIC_YEARLY_PRICE : PLUS_CIVIC_MONTHLY_PRICE;
  }
  return period === 'yearly' ? PLUS_YEARLY_PRICE : PLUS_MONTHLY_PRICE;
}

function findStripeDefaultPayment(payments?: Stripe.ApiList<Stripe.InvoicePayment>) {
  return payments?.data?.find((p) => p.is_default);
}

function getCouponFromDiscounts(
  discounts?: Array<string | Stripe.Discount | Stripe.DeletedDiscount> | null,
): Stripe.Coupon | undefined {
  const discount = discounts?.find(
    (d): d is Stripe.Discount | Stripe.DeletedDiscount => typeof d !== 'string',
  );
  const coupon = discount?.source?.coupon;
  return coupon && typeof coupon !== 'string' ? coupon : undefined;
}

// Resolve the gift book attached to a subscription from an affiliate `from`
// handle. Shared by the Stripe checkout (createNewPlusCheckoutSession) and the
// RevenueCat IAP grant handler (revenuecat.ts) so both resolve identically. A
// non-affiliate `giftClassId` (the upsell "subscribe to get this book" flow)
// passes through untouched. Gift books only attach to yearly plans; for affiliate
// gifts, the priceIndex comes from the affiliate config (never the client) since
// the gift is free.
export async function resolveAffiliateGift({
  from,
  giftClassId,
  giftPriceIndex,
  period,
}: {
  from?: string;
  giftClassId?: string;
  giftPriceIndex?: string;
  period: PlusPeriod;
}): Promise<{
  giftClassId?: string;
  giftPriceIndex?: string;
  affiliateFrom?: string;
  affiliateGiftOnTrial?: boolean;
}> {
  const result: {
    giftClassId?: string;
    giftPriceIndex?: string;
    affiliateFrom?: string;
    affiliateGiftOnTrial?: boolean;
  } = { giftClassId, giftPriceIndex };
  // Require the `@` prefix so plain UTM/channel values don't trigger affiliate lookups.
  if (from && from.startsWith('@')) {
    try {
      const normalizedFrom = normalizeLikerId(from);
      if (checkUserNameValid(normalizedFrom)) {
        const affiliateUserInfo = await getBookUserInfoFromLikerId(normalizedFrom);
        const affiliateConfig = affiliateUserInfo?.wallet
          && affiliateUserInfo.bookUserInfo?.affiliateConfig?.active
          ? affiliateUserInfo.bookUserInfo.affiliateConfig
          : null;
        if (affiliateConfig) {
          result.affiliateFrom = from;
          const giftBooks = affiliateConfig.giftBooks || [];
          if (giftBooks.length && period === 'yearly') {
            // No pick defaults to the first book so plain affiliate links still
            // grant a gift. An explicit `giftClassId` outside the list stays
            // untouched, keeping the non-affiliate gift flow (upsell
            // "subscribe to get this book") working.
            const chosen = giftClassId
              ? giftBooks.find((b) => b.classId === giftClassId)
              : giftBooks[0];
            if (chosen) {
              result.giftClassId = chosen.classId;
              result.giftPriceIndex = String(chosen.priceIndex || 0);
              result.affiliateGiftOnTrial = !!affiliateConfig.giftOnTrial;
            }
          }
        }
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('Error resolving affiliate config for from:', from, err);
    }
  }
  return result;
}

// Field names mirror the Stripe subscription-metadata keys so a whole metadata bag
// can be passed straight in; the RevenueCat path builds the object from subscriber
// attributes instead. Renaming a field here silently drops it from both.
export function mapAttributionExtraProperties({
  utmSource,
  utmMedium,
  utmCampaign,
  utmContent,
  utmTerm,
  initialUtmSource,
  initialUtmMedium,
  initialUtmCampaign,
  from,
}: {
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  utmTerm?: string;
  initialUtmSource?: string;
  initialUtmMedium?: string;
  initialUtmCampaign?: string;
  from?: string;
}) {
  return {
    utm_source: utmSource,
    utm_medium: utmMedium,
    utm_campaign: utmCampaign,
    utm_content: utmContent,
    utm_term: utmTerm,
    // Unprefixed on purpose: `$initial_utm_*` is PostHog's own person-level
    // first-touch, which these server-side events must not overwrite.
    initial_utm_source: initialUtmSource,
    initial_utm_medium: initialUtmMedium,
    initial_utm_campaign: initialUtmCampaign,
    channel: from,
  };
}

// Predicted LTV in `currency` for Plus acquisition events; trials are discounted
// by the expected trial→paid rate. Shared by the Stripe and IAP paths so both
// report the same value signal (IAP trials charge 0 and would otherwise send 0).
export function getPlusPredictedLTV(
  isTrial: boolean,
  currency?: string,
): { value: number; currency: SupportedPlusCurrency } {
  const ltvUSD = LIKER_PLUS_LTV || 100;
  const predictedLTVUSD = isTrial ? ltvUSD * (LIKER_PLUS_TRIAL_CONVERSION_RATE || 0.5) : ltvUSD;
  // convertUSDPriceToCurrency only knows Plus currencies and silently returns USD
  // for the rest; normalize so the returned currency always matches the value.
  const normalized = (currency || 'usd').toLowerCase();
  const ltvCurrency: SupportedPlusCurrency = (SUPPORTED_PLUS_CURRENCIES as readonly string[])
    .includes(normalized) ? (normalized as SupportedPlusCurrency) : 'usd';
  return {
    value: convertUSDPriceToCurrency(predictedLTVUSD, ltvCurrency),
    currency: ltvCurrency,
  };
}

interface PlusInvoiceContext {
  subscriptionId: string;
  evmWallet?: string;
  likeWallet?: string;
  user: UserCivicLikerProperties;
  likerId: string;
  subscription: Stripe.Subscription;
  stripeCustomer: Stripe.Customer;
  item: Stripe.SubscriptionItem;
  subscriptionMetadata: Stripe.Metadata;
  startDate: number;
  status: Stripe.Subscription.Status;
  productId: string;
  tier: LikerPlusTier;
}

// Resolve everything the invoice webhook needs to process a Plus subscription
// charge; warns and returns null for unprocessable invoices (no subscription,
// no wallet in metadata, unknown user, or a non-Plus product).
async function resolvePlusInvoiceContext(
  invoice: Stripe.Invoice,
): Promise<PlusInvoiceContext | null> {
  const { parent } = invoice;
  const subscriptionDetails = parent?.type === 'subscription_details' ? parent.subscription_details : null;
  const subscriptionId = subscriptionDetails?.subscription as string;
  if (!subscriptionId) {
    // eslint-disable-next-line no-console
    console.warn(`No subscription ID found in invoice parent: ${invoice.id}`);
    return null;
  }
  const {
    evmWallet,
    likeWallet,
  } = subscriptionDetails?.metadata || {};
  if (!evmWallet && !likeWallet) {
    // eslint-disable-next-line no-console
    console.warn(`No evmWallet or likeWallet found in subscription: ${subscriptionId}`);
    return null;
  }
  const user = await getUserWithCivicLikerPropertiesByWallet(evmWallet || likeWallet);
  if (!user) {
    // eslint-disable-next-line no-console
    console.warn(`No likerId found for evmWallet: ${evmWallet}, likeWallet: ${likeWallet}, subscription: ${subscriptionId}`);
    return null;
  }
  const stripe = getStripeClient();
  const subscription = await stripe.subscriptions.retrieve(subscriptionId, { expand: ['customer', 'discounts.source.coupon'] });
  const {
    start_date: startDate,
    items: { data: [item] },
    metadata: subscriptionMetadata,
    customer,
    status,
  } = subscription;
  const productId = item.price.product as string;
  const tier = derivePlusTierFromProductId(productId);
  if (!tier) {
    // eslint-disable-next-line no-console
    console.warn(`Unexpected product ID in stripe subscription: ${productId} ${subscription}`);
    return null;
  }
  return {
    subscriptionId,
    evmWallet,
    likeWallet,
    user,
    likerId: user.user,
    subscription,
    stripeCustomer: customer as Stripe.Customer,
    item,
    subscriptionMetadata: subscriptionMetadata || {},
    startDate,
    status,
    productId,
    tier,
  };
}

// Fetch the paid charge's balance transaction (real USD settlement) and the
// applied coupon. One helper on purpose: both lookups reuse the same expanded
// invoice fetch. Both are best-effort and return undefined on Stripe errors.
async function fetchInvoicePaymentDetails({
  invoice,
  subscriptionId,
  subscriptionDiscounts,
}: {
  invoice: Stripe.Invoice;
  subscriptionId: string;
  subscriptionDiscounts: Stripe.Subscription['discounts'];
}): Promise<{
  balanceTxAmount?: number;
  balanceTxExchangeRate?: number;
  coupon?: Stripe.Coupon;
}> {
  const stripe = getStripeClient();
  let balanceTxAmount: number | undefined;
  let balanceTxExchangeRate: number | undefined;
  let expandedInvoice: Stripe.Invoice | undefined;
  if (invoice.amount_paid > 0) {
    try {
      let defaultPayment = findStripeDefaultPayment(invoice.payments);
      if (!defaultPayment) {
        expandedInvoice = await stripe.invoices.retrieve(
          invoice.id,
          { expand: ['payments.data', 'discounts.source.coupon'] },
        );
        defaultPayment = findStripeDefaultPayment(expandedInvoice.payments);
      }
      const paymentIntent = defaultPayment?.payment?.payment_intent;
      if (paymentIntent) {
        const paymentIntentId = typeof paymentIntent === 'string'
          ? paymentIntent : paymentIntent.id;
        const paymentIntentObj = await stripe.paymentIntents.retrieve(
          paymentIntentId,
          { expand: STRIPE_PAYMENT_INTENT_EXPAND_OBJECTS },
        );
        const { latest_charge: latestCharge } = paymentIntentObj;
        if (latestCharge && typeof latestCharge !== 'string') {
          const { balance_transaction: balanceTx } = latestCharge;
          if (balanceTx && typeof balanceTx !== 'string') {
            balanceTxAmount = balanceTx.amount / 100;
            if (balanceTx.exchange_rate != null) {
              balanceTxExchangeRate = balanceTx.exchange_rate;
            }
          }
        }
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`Error retrieving balance transaction for invoice ${invoice.id} of subscription ${subscriptionId}:`, err);
    }
  }
  // Prefer the invoice's own discounts (immutable, correct for `once`/expired
  // coupons that Stripe removes from the subscription after applying them);
  // fall back to the subscription-level discount.
  let coupon: Stripe.Coupon | undefined;
  try {
    if (!expandedInvoice) {
      expandedInvoice = await stripe.invoices.retrieve(
        invoice.id,
        { expand: ['discounts.source.coupon'] },
      );
    }
    coupon = getCouponFromDiscounts(expandedInvoice.discounts);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`Error retrieving invoice discounts for invoice ${invoice.id}:`, err);
  }
  if (!coupon) coupon = getCouponFromDiscounts(subscriptionDiscounts);
  return { balanceTxAmount, balanceTxExchangeRate, coupon };
}

// Create the gift book cart for a yearly subscription and persist its pointers
// into the subscription metadata. Returns the new cart id, or '' when creation
// failed (metadata reverted so a later invoice can retry). Whether a gift cart
// is due at all is decided by the caller.
async function maybeCreateSubscriptionGiftCart({
  subscriptionId,
  giftClassId,
  giftPriceIndex,
  isUpgradingPrice,
  amountPaid,
  isTrialGift,
  evmWallet,
  email,
}: {
  subscriptionId: string;
  giftClassId: string;
  giftPriceIndex: string;
  isUpgradingPrice?: string;
  amountPaid: number;
  isTrialGift: boolean;
  evmWallet?: string;
  email: string | null;
}): Promise<string> {
  const stripe = getStripeClient();
  // Best-effort: drop the giftCartId pointer written before cart creation and
  // restore isUpgradingPrice, so a later invoice can retry the gift cart.
  const revertGiftCartMetadata = async () => {
    try {
      await stripe.subscriptions.update(subscriptionId, {
        metadata: {
          giftCartId: '',
          ...(isUpgradingPrice ? { isUpgradingPrice } : {}),
        },
      });
    } catch (revertError) {
      // eslint-disable-next-line no-console
      console.error(`Failed to revert gift cart metadata for subscription ${subscriptionId}:`, revertError);
    }
  };
  let giftCartId = '';
  try {
    giftCartId = uuidv4();
    const metadata: Stripe.MetadataParam = {
      giftCartId,
    };
    if (isUpgradingPrice) metadata.isUpgradingPrice = '';
    await stripe.subscriptions.update(subscriptionId, {
      metadata,
    });
    const result = await createFreeBookCartFromSubscription({
      cartId: giftCartId,
      classId: giftClassId,
      priceIndex: parseInt(giftPriceIndex, 10) || 0,
      amountPaid,
      isTrialGift,
    }, {
      evmWallet,
      email,
    });
    if (result) {
      const {
        cartId,
        paymentId: giftPaymentId,
        claimToken,
      } = result;
      // Best-effort: the cart already exists, so a failure persisting payment
      // pointers must not fall into the outer catch and revert giftCartId,
      // which would orphan the cart and let a later invoice duplicate it.
      try {
        // Don't respread subscriptionMetadata here; merging per-key keeps the
        // isUpgradingPrice key cleared above from being restored.
        await stripe.subscriptions.update(subscriptionId, {
          metadata: {
            giftClassId,
            giftCartId: cartId,
            giftPaymentId,
            giftClaimToken: claimToken,
          },
        });
      } catch (metadataError) {
        // eslint-disable-next-line no-console
        console.error(`Failed to persist gift cart payment metadata for subscription ${subscriptionId}:`, metadataError);
      }
    } else {
      giftCartId = '';
      await revertGiftCartMetadata();
    }
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Error creating gift cart from subscription:', error);
    giftCartId = '';
    await revertGiftCartMetadata();
  }
  return giftCartId;
}

// Write the user's likerPlus record (plus payment/affiliate fields) and accrue
// this term's USD value to the rev-share pool.
async function writePlusUserRecordAndAccrual({
  ctx,
  since,
  currentPeriodStart,
  currentPeriodEnd,
  isTrial,
  isFullTermInvoice,
  isSubscriptionCreation,
  amountPaid,
  amountPaidUSD,
  currency,
  giftPayment,
}: {
  ctx: PlusInvoiceContext;
  since: number;
  currentPeriodStart: number;
  currentPeriodEnd: number;
  isTrial: boolean;
  isFullTermInvoice: boolean;
  isSubscriptionCreation: boolean;
  amountPaid: number;
  amountPaidUSD: number;
  currency: string;
  // Set on a claimed gift's trial term: the giver's payment funds it instead of the invoice.
  giftPayment?: { amountUSD: number; currency: string };
}): Promise<void> {
  const {
    user,
    likerId,
    subscriptionId,
    stripeCustomer,
    item,
    subscriptionMetadata,
  } = ctx;
  const { affiliateFrom } = subscriptionMetadata;
  const isCivic = ctx.tier === 'civic';
  // A partial invoice keeps the stored funding only if it priced this same subscription.
  const storedLikerPlus = user.likerPlus?.subscriptionId === subscriptionId
    ? user.likerPlus
    : undefined;
  let fundingAmountPaid = isTrial ? 0 : amountPaid;
  let fundingAmountPaidUSD = isTrial ? 0 : amountPaidUSD;
  let fundingCurrency = currency;
  if (giftPayment) {
    fundingAmountPaid = giftPayment.amountUSD;
    fundingAmountPaidUSD = giftPayment.amountUSD;
    fundingCurrency = 'USD';
  } else if (isCivic && !isTrial && amountPaid > 0) {
    // Flat rev-share: Civic funds the pool at the Plus-tier USD price, so its
    // 10× sticker never inflates author payouts (see getPlusEquivalentUSDPrice).
    // A 100%-off Civic term pays nothing, so it keeps zero funding.
    fundingAmountPaid = getPlusEquivalentUSDPrice(item.plan.interval);
    fundingAmountPaidUSD = fundingAmountPaid;
    fundingCurrency = 'USD';
  }
  // A legacy term priced before dailyValue existed stays unpriced rather than 0,
  // so isPlusReadingFunded still reads it as paid.
  let dailyValue = storedLikerPlus ? storedLikerPlus.dailyValue : 0;
  if (isFullTermInvoice) {
    dailyValue = calculatePlusDailyValue({
      amountPaid: fundingAmountPaid,
      currentPeriodStart,
      currentPeriodEnd,
    });
  }
  const dailyValueCurrency = isFullTermInvoice
    ? fundingCurrency
    : (storedLikerPlus?.dailyValueCurrency ?? currency);
  // A user billed by both Stripe and the app keeps the app record while in period:
  // only it knows the app subscription, and a later Stripe cancellation would revoke it.
  // An expired app record is still replaced, as when a user moves from app to web.
  const isCurrentAppSubscription = user.likerPlus?.provider === 'revenuecat'
    && hasLivePlusAccess(user.likerPlus);
  if (isCurrentAppSubscription) {
    // eslint-disable-next-line no-console
    console.warn(`Stripe subscription ${subscriptionId} paid while ${likerId} holds a current app Plus record; keeping the app record`);
  }
  let currentType = isTrial ? 'trial' : 'paid';
  if (giftPayment) currentType = 'gift';
  const userUpdate: Record<string, unknown> = isCurrentAppSubscription ? {} : {
    likerPlus: {
      period: item.plan.interval,
      tier: ctx.tier,
      since,
      currentPeriodStart,
      currentPeriodEnd,
      currentType,
      ...(dailyValue !== undefined && { dailyValue }),
      dailyValueCurrency,
      subscriptionId,
      customerId: stripeCustomer.id,
      subscriptionStatus: 'active',
      provider: 'stripe',
    },
  };
  if (isSubscriptionCreation && affiliateFrom) {
    userUpdate.plusAffiliateFrom = await resolveAttributionUserId(affiliateFrom);
  }
  if (amountPaid > 0) {
    Object.assign(userUpdate, getPaymentUpdateFields(!!user.firstPaidAt));
  }
  // Firestore rejects an empty update, as a store-held record with no charge would send.
  if (Object.keys(userUpdate).length) {
    await userCollection.doc(likerId).update(userUpdate);
  }

  // Accrue this term's USD value to the rev-share pool. Full-term paid charges only:
  // proration invoices reuse the stored dailyValue (already accrued at the cycle), and
  // trials other than gifts fund nothing. The charge is normalized from its invoice currency
  // to USD so the pool stays single-currency.
  if (isFullTermInvoice && dailyValue && dailyValue > 0) {
    const dailyValueUSD = calculatePlusDailyValue({
      amountPaid: fundingAmountPaidUSD,
      currentPeriodStart,
      currentPeriodEnd,
    });
    // Best-effort: accrual is not yet used for payouts, so a transient Firestore
    // failure must not fail (and make Stripe retry) the subscription webhook.
    try {
      await recordPlusSubscriptionAccrual({
        likerId,
        subscriptionId,
        dailyValueUSD,
        currency: giftPayment?.currency ?? currency,
        currentPeriodStart,
        currentPeriodEnd,
        provider: 'stripe',
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`Error recording Plus reading accrual for ${likerId}:`, err);
    }
  }

  // Shared-membership seats follow the giver's Civic lifecycle: a Civic charge carries
  // claimed members into the new period; a Civic→Plus downgrade invoice revokes
  // them. Both helpers are best-effort and never fail the webhook.
  if (isCurrentAppSubscription) return;
  if (isCivic) {
    await extendSharedMemberAccess(likerId, { currentPeriodStart, currentPeriodEnd });
  } else if (user.likerPlus?.tier === 'civic') {
    await revokeSharedMemberAccess(likerId);
  }
}

// Emit every post-write notification for a processed subscription invoice:
// Intercom attributes/events, acquisition or renewal analytics, Slack,
// Airtable, and the PubSub log. The awaits are deliberately sequential, and
// failures propagate so the Stripe webhook retries.
async function emitPlusInvoiceAnalytics({
  req,
  invoice,
  ctx,
  isTrial,
  isNewSubscription,
  isTrialToPaidUpgrade,
  amountPaid,
  amountPaidUSD,
  currency,
  coupon,
  balanceTxAmount,
  balanceTxExchangeRate,
  since,
  currentPeriodStart,
  currentPeriodEnd,
  giftCartId,
}: {
  req: Express.Request;
  invoice: Stripe.Invoice;
  ctx: PlusInvoiceContext;
  isTrial: boolean;
  isNewSubscription: boolean;
  isTrialToPaidUpgrade: boolean;
  amountPaid: number;
  amountPaidUSD: number;
  currency: string;
  coupon?: Stripe.Coupon;
  balanceTxAmount?: number;
  balanceTxExchangeRate?: number;
  since: number;
  currentPeriodStart: number;
  currentPeriodEnd: number;
  giftCartId: string;
}) {
  const {
    user,
    likerId,
    subscriptionId,
    stripeCustomer,
    item,
    productId,
    subscriptionMetadata,
    evmWallet,
    likeWallet,
    tier,
  } = ctx;
  const {
    from,
    utmCampaign,
    utmSource,
    utmMedium,
    utmContent,
    utmTerm,
    paymentId,
    userAgent,
    clientIp,
    fbClickId,
    fbp,
    fbc,
    gaClientId,
    gaSessionId,
    referrer,
    isGift,
    giftCartId: claimedGiftCartId,
  } = subscriptionMetadata;
  const { billing_reason: billingReason } = invoice;
  const isSubscriptionCreation = billingReason === 'subscription_create';
  const customerId = stripeCustomer.id;
  const period = item.plan.interval;
  const priceWithCurrency = `${amountPaid.toFixed(2)} ${currency}`;
  // The subscription dimensions every invoice-driven emit reports; the acquisition
  // payload below adds $referrer, which a renewal has no first-touch claim to.
  const invoiceExtraProperties = {
    subscription_id: subscriptionId,
    provider: 'stripe',
    platform: 'web',
    period,
    tier,
    price_id: item.price.id,
    product_id: productId,
    ...mapAttributionExtraProperties(subscriptionMetadata),
  };

  // A live app record outranks this Stripe charge (see writePlusUserRecordAndAccrual),
  // so the person reports the tier that record still grants.
  const entitlementProperties = mapPlusEntitlementPersonProperties(
    user.likerPlus?.provider === 'revenuecat' && hasLivePlusAccess(user.likerPlus)
      ? user.likerPlus.tier || 'plus'
      : tier,
  );

  await updateIntercomUserAttributes(likerId, {
    is_liker_plus: true,
    is_liker_plus_trial: isTrial,
    liker_plus_tier: tier,
  });

  if (isSubscriptionCreation) {
    await sendIntercomEvent({
      userId: likerId,
      eventName: isTrial ? 'plus_trial_start' : 'plus_subscription_start',
    });
  } else if (isTrialToPaidUpgrade) {
    await sendIntercomEvent({
      userId: likerId,
      eventName: 'plus_trial_end',
    });
    await sendIntercomEvent({
      userId: likerId,
      eventName: 'plus_subscription_start',
    });
  }

  // Trial to paid upgrade is handled in processStripeSubscriptionUpdate
  if (isSubscriptionCreation || isTrialToPaidUpgrade) {
    const { value: predictedLTV } = getPlusPredictedLTV(isTrial, currency);
    // Shared payload for the Subscribe/StartTrial and PlusAcquisition events; they must
    // carry identical attribution and value so the browser pixel can dedup against them.
    const acquisitionEventPayload = {
      email: user.email || stripeCustomer.email || undefined,
      // Pairs with the clear in processStripeSubscriptionCancellation so a
      // resubscriber isn't left reading false until their next browser identify.
      set: entitlementProperties,
      items: [{
        productId: `${tier}-${period}ly`,
        quantity: 1,
      }],
      value: isTrial ? predictedLTV : amountPaid,
      currency,
      userAgent,
      clientIp,
      fbClickId,
      fbp,
      fbc,
      paymentId,
      evmWallet,
      likeWallet,
      predictedLTV,
      gaClientId,
      gaSessionId,
      customerType: isNewSubscription ? getCustomerType(user) : 'returning',
      extraProperties: {
        ...invoiceExtraProperties,
        $referrer: referrer,
      },
      setOnce: referrer ? { $initial_referrer: referrer } : undefined,
    };
    // Independent analytics emits — fire in parallel (matches the renewal/Airtable paths).
    const events = [logServerEvents(isTrial ? 'StartTrial' : 'Subscribe', acquisitionEventPayload)];
    // Unified acquisition event — fired once per new subscription (creation only,
    // NOT on trial→paid upgrade) so it counts each subscription exactly once. This is
    // the single signal to optimize Meta on; mirrored by the browser pixel.
    if (isSubscriptionCreation) {
      events.push(logServerEvents('PlusAcquisition', {
        ...acquisitionEventPayload,
        extraProperties: { ...acquisitionEventPayload.extraProperties, is_trial: isTrial },
      }));
    }
    await Promise.all(events);
  } else if (billingReason === 'subscription_cycle' && amountPaid > 0) {
    await logServerEvents('SubscriptionRenewed', {
      evmWallet,
      likeWallet,
      email: user.email || stripeCustomer.email || undefined,
      // Each renewal re-asserts the entitlement, so a person left stale by a
      // missed write heals within one billing period.
      set: entitlementProperties,
      value: amountPaid,
      currency,
      paymentId: invoice.id,
      items: [{
        productId: `${tier}-${period}ly`,
        quantity: 1,
      }],
      userAgent,
      clientIp,
      fbClickId,
      fbp,
      fbc,
      gaClientId,
      gaSessionId,
      customerType: 'returning',
      extraProperties: invoiceExtraProperties,
    });
  } else {
    // No event carries a $set here (a free renewal or a mid-term tier change).
    setPostHogPersonProperties({
      evmWallet,
      likeWallet,
      properties: entitlementProperties,
    });
  }

  // isGift is only set by a gift claim; giftCartId also marks a yearly plan's free-book cart.
  const isGiftClaimInvoice = isSubscriptionCreation && isGift === 'true';
  const paymentRecord = {
    subscriptionId,
    customerId,
    customerEmail: user.email || '',
    customerUserId: likerId,
    customerWallet: user.evmWallet || '',
    productId,
    priceId: item.price.id,
    priceName: item.price.nickname || '',
    price: amountPaid,
    currency,
    balanceTxAmount,
    balanceTxExchangeRate,
    invoiceId: invoice.id,
    couponId: coupon?.id || '',
    couponName: coupon?.name || '',
    since,
    periodInterval: period,
    periodStartAt: currentPeriodStart,
    periodEndAt: currentPeriodEnd,
    isNew: isNewSubscription,
    isTrial,
    channel: from,
    utmCampaign,
    utmMedium,
    utmSource,
    utmContent,
    utmTerm,
    fbc,
    referrer,
    giftCartId,
  };
  await Promise.all([
    // Renewals are routine and not announced, unlike a trial conversion.
    ...(isNewSubscription || isTrialToPaidUpgrade ? [sendPlusSubscriptionSlackNotification({
      subscriptionId,
      email: user.email || 'N/A',
      priceWithCurrency,
      event: getPlusAcquisitionSlackEvent({ isTrial, isTrialToPaidUpgrade }),
      userId: likerId,
      stripeCustomerId: customerId,
      method: 'stripe',
    })] : []),
    isGiftClaimInvoice
      ? createPlusGiftClaimPaymentRecord(paymentRecord, claimedGiftCartId)
      : createAirtableSubscriptionPaymentRecord(paymentRecord),
  ]);

  publisher.publish(PUBSUB_TOPIC_MISC, req, {
    logType: 'PlusSubscriptionInvoiceProcessed',
    subscriptionId,
    invoiceId: invoice.id,
    likerId,
    period,
    price: amountPaid,
    amountUSD: amountPaidUSD,
    customerId,
    evmWallet,
    likeWallet,
    utmCampaign,
    utmSource,
    utmMedium,
    utmContent,
    utmTerm,
  });
}

// Stripe retries a webhook for up to ~3 days; keep the dedupe marker past that so
// late retries stay deduped, then let a Firestore TTL policy (on `expireAt`) purge
// it so the subcollection doesn't grow unbounded. Matches the plusUsageReceipts window.
const PROCESSED_INVOICE_TTL_MS = 7 * ONE_DAY_IN_MS;
// gRPC ALREADY_EXISTS: create() of an existing doc rejects with this code — how the
// idempotency gate detects a duplicate delivery (mirrors revenueShare.ts).
const GRPC_ALREADY_EXISTS = 6;

// Atomically claim an invoice's side effects, returning the claim doc ref only for
// the first caller (null if already claimed). The caller releases the claim if the
// emit fails so a Stripe retry can re-run the side effects instead of dropping them.
async function claimPlusInvoiceEmit({
  likerId,
  invoiceId,
  subscriptionId,
}: {
  likerId: string;
  invoiceId: string;
  subscriptionId: string;
}) {
  const ref = userCollection
    .doc(likerId)
    .collection('processedStripeInvoices')
    .doc(invoiceId);
  try {
    await ref.create({
      subscriptionId,
      processedAt: FieldValue.serverTimestamp(),
      expireAt: Timestamp.fromMillis(Date.now() + PROCESSED_INVOICE_TTL_MS),
    });
    return ref;
  } catch (err) {
    if ((err as { code?: number }).code === GRPC_ALREADY_EXISTS) return null;
    throw err;
  }
}

export async function processStripeSubscriptionInvoice(
  invoice: Stripe.Invoice,
  req: Express.Request,
) {
  const { billing_reason: billingReason } = invoice;
  const ctx = await resolvePlusInvoiceContext(invoice);
  if (!ctx) return;
  const {
    subscriptionId,
    likerId,
    evmWallet,
    user,
    subscription,
    stripeCustomer,
    item,
    subscriptionMetadata,
    startDate,
    status,
  } = ctx;
  const {
    giftClassId,
    giftPriceIndex = '0',
    giftCartId: existingGiftCartId,
    isUpgradingPrice,
    affiliateGiftOnTrial,
    isGift,
  } = subscriptionMetadata;

  const since = startDate * 1000; // Convert to milliseconds
  const isNewSubscription = !user.likerPlus || user.likerPlus.since !== since;
  const amountPaid = invoice.amount_paid / 100;
  const isTrial = status === 'trialing';
  const {
    balanceTxAmount,
    balanceTxExchangeRate,
    coupon,
  } = await fetchInvoicePaymentDetails({
    invoice,
    subscriptionId,
    subscriptionDiscounts: subscription.discounts,
  });
  const currency = invoice.currency.toUpperCase();
  // Stripe settles in USD, so the charge's balance transaction amount is the real
  // converted USD value (actual FX, net of spread). Prefer it; fall back to tier-based
  // conversion only when the balance transaction couldn't be fetched.
  const amountPaidUSD = balanceTxAmount
    ?? convertCurrencyToUSDPrice(
      amountPaid,
      currency.toLowerCase() as SupportedPlusCurrency,
    );
  const isSubscriptionCreation = billingReason === 'subscription_create';
  const isYearlySubscription = item.plan.interval === 'year';

  const isTrialToPaidUpgrade = !!(subscription.trial_end
    && subscription.trial_end === item.current_period_start);
  const isAffiliateGiftOnTrial = affiliateGiftOnTrial === 'true';
  const canCreateGiftCart = (!isTrial && amountPaid > 0)
    || (isAffiliateGiftOnTrial && isSubscriptionCreation);
  let giftCartId = '';
  if ((isSubscriptionCreation || isTrialToPaidUpgrade || isUpgradingPrice)
      && isYearlySubscription
      && giftClassId
      && !existingGiftCartId
      && canCreateGiftCart) {
    giftCartId = await maybeCreateSubscriptionGiftCart({
      subscriptionId,
      giftClassId,
      giftPriceIndex,
      isUpgradingPrice,
      amountPaid,
      isTrialGift: isAffiliateGiftOnTrial && isTrial,
      evmWallet,
      email: stripeCustomer.email,
    });
  }

  const currentPeriodStart = item.current_period_start * 1000; // Convert to milliseconds
  const currentPeriodEnd = item.current_period_end * 1000; // Convert to milliseconds
  // A proration invoice pays a partial amount that doesn't match the full
  // current_period_start/end term, so dividing would understate per-day value;
  // recompute only for full-term charges, else preserve the stored value.
  const isFullTermInvoice = isSubscriptionCreation
    || isTrialToPaidUpgrade
    || billingReason === 'subscription_cycle';
  // isGift is only set by a gift claim, whose trial is the term the giver paid for.
  // Once the trial converts, the renewal is an ordinary paid term.
  const giftPayment = (isTrial && isGift === 'true' && existingGiftCartId)
    ? await getPlusGiftCartPayment(existingGiftCartId)
    : undefined;
  await writePlusUserRecordAndAccrual({
    ctx,
    since,
    currentPeriodStart,
    currentPeriodEnd,
    isTrial,
    isFullTermInvoice,
    isSubscriptionCreation,
    amountPaid,
    amountPaidUSD,
    currency,
    giftPayment,
  });

  // Ahead of the emit claim, which a retry returns early on: a crash after the
  // claim would otherwise drop the payout. It has its own once-only gate.
  await payPlusSubscriptionAirdrop({
    likerId,
    invoiceId: invoice.id,
    subscriptionId,
    wallet: evmWallet || user.evmWallet,
    amountPaidUSD,
    billingReason,
  });

  // Emit once per invoice so retries don't duplicate side effects.
  const claimRef = await claimPlusInvoiceEmit({ likerId, invoiceId: invoice.id, subscriptionId });
  if (!claimRef) {
    // eslint-disable-next-line no-console
    console.warn(`Stripe invoice ${invoice.id} already emitted for ${likerId}; skipping duplicate side effects.`);
    return;
  }

  try {
    await emitPlusInvoiceAnalytics({
      req,
      invoice,
      ctx,
      isTrial,
      isNewSubscription,
      isTrialToPaidUpgrade,
      amountPaid,
      amountPaidUSD,
      currency,
      coupon,
      balanceTxAmount,
      balanceTxExchangeRate,
      since,
      currentPeriodStart,
      currentPeriodEnd,
      giftCartId,
    });
  } catch (err) {
    // Release the claim so the retried webhook re-runs the side effects rather than
    // skipping them (emitPlusInvoiceAnalytics relies on Stripe retrying on failure).
    // A failed release strands the claim and permanently drops those effects — log it.
    await claimRef.delete().catch((delErr) => {
      // eslint-disable-next-line no-console
      console.error(`Failed to release Stripe invoice claim ${invoice.id} for ${likerId}:`, delErr);
    });
    throw err;
  }
}

// Look up the checkout user's email and Stripe customer id from their wallet,
// falling back to the user id for login tokens that carry no wallet claim.
// Throws 429 when the user already has an active Plus subscription.
async function resolvePlusCheckoutCustomer(wallet?: string, appUserId?: string): Promise<{
  userEmail?: string;
  customerId?: string;
  hasHadPlus: boolean;
}> {
  const userInfo = wallet ? await getBookUserInfoFromWallet(wallet) : null;
  const likerUserInfo = userInfo?.likerUserInfo
    || (appUserId ? await getUserWithCivicLikerProperties(appUserId) : null);
  // The record outlives cancellation, so any record means a past trial or subscription.
  const hasHadPlus = !!likerUserInfo?.likerPlus;
  if (likerUserInfo) {
    // A shared-granted member may buy their own subscription: the paid sub
    // supersedes the shared grant (renewals then skip them — the shared-member
    // extend/revoke helpers only touch records with currentType 'shared').
    const isSharedGranted = likerUserInfo.likerPlus?.currentType === 'shared';
    if (likerUserInfo.isLikerPlus && !isSharedGranted) {
      throw new ValidationError('User already has a Liker Plus subscription.', 429);
    }
  }
  return {
    userEmail: likerUserInfo?.email,
    customerId: userInfo?.bookUserInfo?.stripeCustomerId,
    hasHadPlus,
  };
}

type PlusCheckoutUTMInfo = {
  campaign?: string,
  source?: string,
  medium?: string,
  content?: string,
  term?: string,
};

// Client-side attribution forwarded into Stripe metadata and the checkout
// success/cancel URLs.
export type PlusCheckoutTrackingInfo = {
  from?: string,
  gaClientId?: string,
  gaSessionId?: string,
  gadClickId?: string,
  gadSource?: string,
  fbClickId?: string,
  fbp?: string,
  fbc?: string,
  referrer?: string,
  userAgent?: string,
  clientIp?: string,
  ipCountry?: string,
  utm?: PlusCheckoutUTMInfo,
  // First-touch (never overwritten once set on the client), kept separate from the
  // last-touch `utm` above so both survive into the subscription metadata. Only the
  // three fields PostHog persists as first-touch; it keeps no initial content/term.
  initialUtm?: Pick<PlusCheckoutUTMInfo, 'campaign' | 'source' | 'medium'>,
};

// Build the subscription metadata and the session metadata (a superset that
// additionally carries the Google Ads click info). Every key is set only when
// present, and fbp/fbc/referrer are truncated to Stripe's value limits.
function buildPlusCheckoutMetadata({
  likeWallet,
  evmWallet,
  appUserId,
  paymentId,
  tier,
  affiliateFrom,
  affiliateGiftOnTrial,
  giftClassId,
  giftPriceIndex,
  tracking,
}: {
  likeWallet?: string,
  evmWallet?: string,
  appUserId?: string,
  paymentId: string,
  tier: LikerPlusTier,
  affiliateFrom?: string,
  affiliateGiftOnTrial?: boolean,
  giftClassId?: string,
  giftPriceIndex?: string,
  tracking: PlusCheckoutTrackingInfo,
}): { subscriptionMetadata: Stripe.MetadataParam; metadata: Stripe.MetadataParam } {
  const {
    from,
    utm,
    initialUtm,
    userAgent,
    clientIp,
    ipCountry,
    fbClickId,
    fbp,
    fbc,
    gaClientId,
    gaSessionId,
    referrer,
    gadClickId,
    gadSource,
  } = tracking;
  const subscriptionMetadata: Stripe.MetadataParam = {
    store: 'plus',
    // Informational — the webhook derives the tier from the product id, not this.
    tier,
  };
  if (likeWallet) subscriptionMetadata.likeWallet = likeWallet;
  if (evmWallet) subscriptionMetadata.evmWallet = evmWallet;
  // Our internal user id is the RevenueCat app_user_id. Nothing reads it yet; it
  // lets a future RevenueCat Stripe integration map this web subscription to the
  // same identity the mobile app logs in with (see GET /plus/revenuecat/config).
  if (appUserId) subscriptionMetadata.appUserId = appUserId;
  if (from) subscriptionMetadata.from = from;
  if (paymentId) subscriptionMetadata.paymentId = paymentId;
  if (affiliateFrom) subscriptionMetadata.affiliateFrom = affiliateFrom;
  if (affiliateGiftOnTrial !== undefined) {
    subscriptionMetadata.affiliateGiftOnTrial = affiliateGiftOnTrial ? 'true' : 'false';
  }
  if (giftClassId) subscriptionMetadata.giftClassId = giftClassId;
  if (giftPriceIndex !== undefined) {
    subscriptionMetadata.giftPriceIndex = giftPriceIndex;
  }
  if (utm?.campaign) subscriptionMetadata.utmCampaign = utm.campaign;
  if (utm?.source) subscriptionMetadata.utmSource = utm.source;
  if (utm?.medium) subscriptionMetadata.utmMedium = utm.medium;
  if (utm?.content) subscriptionMetadata.utmContent = utm.content;
  if (utm?.term) subscriptionMetadata.utmTerm = utm.term;
  if (initialUtm?.campaign) subscriptionMetadata.initialUtmCampaign = initialUtm.campaign;
  if (initialUtm?.source) subscriptionMetadata.initialUtmSource = initialUtm.source;
  if (initialUtm?.medium) subscriptionMetadata.initialUtmMedium = initialUtm.medium;
  if (userAgent) subscriptionMetadata.userAgent = userAgent;
  if (clientIp) subscriptionMetadata.clientIp = clientIp;
  if (ipCountry) subscriptionMetadata.ipCountry = ipCountry;
  if (fbClickId) subscriptionMetadata.fbClickId = fbClickId;
  if (fbp) subscriptionMetadata.fbp = fbp.substring(0, 255);
  if (fbc) subscriptionMetadata.fbc = fbc.substring(0, 255);
  if (gaClientId) subscriptionMetadata.gaClientId = gaClientId;
  if (gaSessionId) subscriptionMetadata.gaSessionId = gaSessionId;
  if (referrer) subscriptionMetadata.referrer = referrer.substring(0, 500);
  const metadata: Stripe.MetadataParam = { ...subscriptionMetadata };
  if (gadClickId) metadata.gadClickId = gadClickId;
  if (gadSource) metadata.gadSource = gadSource;
  return { subscriptionMetadata, metadata };
}

// Pure assembly of the Stripe checkout session payload: line items (with the
// paid-trial one-time charge), trial settings, success/cancel URLs by UI mode,
// discounts vs promotion-code entry, and customer vs plain email.
function buildPlusCheckoutSessionPayload({
  period,
  tier,
  trialPeriodDays,
  mustCollectPaymentMethod,
  currency,
  isApp,
  uiMode,
  paymentId,
  subscriptionMetadata,
  metadata,
  discounts,
  customerId,
  userEmail,
  tracking,
}: {
  period: PlusPeriod,
  tier: LikerPlusTier,
  trialPeriodDays: number,
  mustCollectPaymentMethod: boolean,
  currency?: SupportedPlusCurrency,
  isApp?: boolean,
  uiMode: SupportedCheckoutUIMode,
  paymentId: string,
  subscriptionMetadata: Stripe.MetadataParam,
  metadata: Stripe.MetadataParam,
  discounts: Stripe.Checkout.SessionCreateParams.Discount[],
  customerId?: string,
  userEmail?: string,
  tracking: PlusCheckoutTrackingInfo,
}): Stripe.Checkout.SessionCreateParams {
  const {
    gaClientId, gaSessionId, gadClickId, gadSource, utm,
  } = tracking;
  const subscriptionData: Stripe.Checkout.SessionCreateParams.SubscriptionData = {
    metadata: subscriptionMetadata,
  };
  const hasFreeTrial = trialPeriodDays > 0;
  const now = Date.now();
  const isFreeTrialPeriod = (
    now >= Date.parse(PLUS_FREE_TRIAL_FROM)
    && now < Date.parse(PLUS_FREE_TRIAL_UNTIL)
  );
  const isPaidTrial = (
    trialPeriodDays >= PLUS_PAID_TRIAL_PERIOD_DAYS_THRESHOLD
    && !isFreeTrialPeriod
  );
  if (hasFreeTrial) {
    subscriptionData.trial_period_days = trialPeriodDays;
  }

  const priceId = getPlusPriceId(tier, period);
  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [
    {
      price: priceId,
      quantity: 1,
    },
  ];

  const checkoutCurrency = currency || 'usd';
  // Add $1 one-time charge if isPaidTrial
  if (isPaidTrial) {
    const trialPriceInCurrency = convertUSDPriceToCurrency(PLUS_PAID_TRIAL_PRICE, checkoutCurrency);
    lineItems.push({
      price_data: {
        currency: checkoutCurrency,
        product_data: {
          name: '3ook.com Plus (Trial)',
        },
        unit_amount: trialPriceInCurrency * 100,
      },
      quantity: 1,
    } as Stripe.Checkout.SessionCreateParams.LineItem);
  }

  const urlTrackingParams = {
    utmCampaign: utm?.campaign,
    utmSource: utm?.source,
    utmMedium: utm?.medium,
    gaClientId,
    gaSessionId,
    gadClickId,
    gadSource,
  };
  const successUrl = getPlusSuccessPageURL({
    period,
    tier,
    priceId,
    paymentId,
    hasFreeTrial,
    ...urlTrackingParams,
  });
  const payload: Stripe.Checkout.SessionCreateParams = {
    billing_address_collection: 'auto',
    line_items: lineItems,
    metadata,
    mode: 'subscription',
    subscription_data: subscriptionData,
    currency: checkoutCurrency,
    // A trial without a card on file can be farmed with throwaway accounts.
    payment_method_collection: (hasFreeTrial || mustCollectPaymentMethod) ? 'always' : 'if_required',
  };
  if (uiMode === 'embedded') {
    payload.ui_mode = 'embedded_page';
    payload.return_url = successUrl;
    payload.redirect_on_completion = 'if_required';
  } else {
    payload.success_url = successUrl;
    payload.cancel_url = getPlusPageURL(urlTrackingParams);
  }
  if (discounts.length) {
    payload.discounts = discounts;
  } else if (!isApp) {
    payload.allow_promotion_codes = true;
  }
  if (customerId) {
    payload.customer = customerId;
  } else {
    payload.customer_email = userEmail;
  }
  return payload;
}

export async function createNewPlusCheckoutSession(
  {
    period,
    tier = 'plus',
    trialPeriodDays = 0,
    mustCollectPaymentMethod = true,
    giftClassId,
    giftPriceIndex,
    coupon,
    currency,
    isApp,
    uiMode = 'hosted',
  }: {
    period: PlusPeriod,
    tier?: LikerPlusTier,
    trialPeriodDays?: number,
    mustCollectPaymentMethod?: boolean,
    giftClassId?: string,
    giftPriceIndex?: string,
    coupon?: string,
    currency?: SupportedPlusCurrency,
    isApp?: boolean,
    uiMode?: SupportedCheckoutUIMode,
  },
  tracking: PlusCheckoutTrackingInfo,
  req,
) {
  if (tier === 'civic') {
    // No trial for Civic (product decision) — its headline benefits (gifting,
    // premium voices) are instantly extractable, so a free window is an abuse vector.
    if (trialPeriodDays > 0) {
      throw new ValidationError('Civic subscriptions do not support trial periods.', 400);
    }
    // Inert until the Stripe product/prices are configured.
    if (!getPlusPriceId(tier, period)) {
      throw new ValidationError('CIVIC_TIER_NOT_AVAILABLE', 400);
    }
  }
  const paymentId = uuidv4();
  const {
    wallet,
    likeWallet,
    evmWallet,
    user: appUserId,
  } = req.user;
  const { from } = tracking;
  const {
    userEmail,
    customerId,
    hasHadPlus,
  } = await resolvePlusCheckoutCustomer(wallet, appUserId);

  const {
    giftClassId: resolvedGiftClassId,
    giftPriceIndex: resolvedGiftPriceIndex,
    affiliateFrom,
    affiliateGiftOnTrial,
  } = await resolveAffiliateGift({
    from, giftClassId, giftPriceIndex, period,
  });
  const { subscriptionMetadata, metadata } = buildPlusCheckoutMetadata({
    likeWallet,
    evmWallet,
    appUserId,
    paymentId,
    tier,
    affiliateFrom,
    affiliateGiftOnTrial,
    giftClassId: resolvedGiftClassId,
    giftPriceIndex: resolvedGiftPriceIndex,
    tracking,
  });

  const discounts = await resolveCheckoutDiscountsFromCoupon(coupon);
  const payload = buildPlusCheckoutSessionPayload({
    period,
    tier,
    // Checkout shows the real charge, so a returning member is billed rather than refused.
    trialPeriodDays: hasHadPlus ? 0 : trialPeriodDays,
    mustCollectPaymentMethod,
    currency,
    isApp,
    uiMode,
    paymentId,
    subscriptionMetadata,
    metadata,
    discounts,
    customerId,
    userEmail,
    tracking,
  });
  const session = await getStripeClient().checkout.sessions.create(payload);
  return {
    session,
    paymentId,
    priceId: getPlusPriceId(tier, period),
    email: userEmail,
  };
}

// Mirror of the RevenueCat side's isStripeSubscription/isForOtherSubscription
// guards: a stale or foreign cancellation must not revoke the record that
// currently grants access (the user moved to mobile IAP, or resubscribed on a new
// Stripe subscription). A record carrying neither field is legacy Stripe and
// still revokes, so a real cancellation is never missed.
export function isPlusRecordForOtherSubscription(
  likerPlus: LikerPlusData | undefined,
  subscriptionId: string,
): boolean {
  if (!likerPlus) return false;
  // A VIP grant has no subscription behind it, so no cancellation can end it.
  if (likerPlus.isVIP) return true;
  if (likerPlus.provider && likerPlus.provider !== 'stripe') return true;
  return !!likerPlus.subscriptionId && likerPlus.subscriptionId !== subscriptionId;
}

export async function processStripeSubscriptionCancellation(
  subscription: Stripe.Subscription,
) {
  const subscriptionId = subscription.id;
  const { evmWallet, likeWallet } = subscription.metadata || {};
  if (subscription.status !== 'canceled' && subscription.status !== 'unpaid') {
    return;
  }

  // User is optional here: wallet-less or unresolved cancellations still emit analytics below,
  // only the Firestore/Intercom writes are skipped.
  const user = (evmWallet || likeWallet)
    ? await getUserWithCivicLikerPropertiesByWallet(evmWallet || likeWallet)
    : null;
  const likerId = user?.user;
  const isTrialEnd = subscription.trial_end && subscription.cancel_at === subscription.trial_end;
  // A shared-granted record is owned by the giver's lifecycle, not this
  // (stale/foreign) Stripe subscription — never let it clobber the record.
  const isSharedGranted = isSharedGrantedLikerPlus(user?.likerPlus);
  const isForOtherSubscription = isPlusRecordForOtherSubscription(user?.likerPlus, subscriptionId);
  // An unresolved wallet leaves the user's state unknown, so claim no revocation.
  const hasClearedPlusEntitlement = !!user && !isSharedGranted && !isForOtherSubscription;

  if (user) {
    const currentPeriodEnd = user.likerPlus?.currentPeriodEnd;
    if (hasClearedPlusEntitlement) {
      // A cancelled subscription has no renewal for a pending switch to land on.
      if (currentPeriodEnd && currentPeriodEnd > Date.now()) {
        const likerPlusWithoutPendingTier = { ...user.likerPlus };
        delete likerPlusWithoutPendingTier.pendingTier;
        await userCollection.doc(user.user).update({
          likerPlus: {
            ...likerPlusWithoutPendingTier,
            currentPeriodEnd: Date.now(),
            subscriptionStatus: 'canceled',
          },
        });
      } else if (user.likerPlus) {
        // Past period end, e.g. a trial ended without payment: still stamp the
        // status, so the record never reads as a subscription about to renew.
        await userCollection.doc(user.user).update({
          'likerPlus.subscriptionStatus': 'canceled',
          'likerPlus.pendingTier': FieldValue.delete(),
        });
      }

      await updateIntercomUserAttributes(user.user, {
        is_liker_plus: false,
        is_liker_plus_trial: false,
        liker_plus_tier: '',
      });
    }

    // A canceled Civic sub takes its members' access with it — but only when this
    // subscription still owns the record; a record held by another provider is
    // still granting those members access.
    if (!isForOtherSubscription && user.likerPlus?.tier === 'civic') {
      await revokeSharedMemberAccess(user.user);
    }
  } else {
    // eslint-disable-next-line no-console
    console.warn(`No user record for evmWallet: ${evmWallet}, likeWallet: ${likeWallet}, subscription: ${subscriptionId}; emitting analytics only`);
  }

  const subscriptionItem = subscription.items?.data[0];
  const period = subscriptionItem?.plan?.interval;
  const priceId = subscriptionItem?.price?.id;
  // From the canceled subscription's own product: a record held by another
  // subscription (isForOtherSubscription) carries a tier this event isn't about.
  const tier = derivePlusTierFromProductId(subscriptionItem?.price?.product as string);
  // Wallet-less checkouts have no identity to attribute to; emit under a synthetic
  // customer-scoped id so the churn is still counted, flagged as unattributed.
  const customerId = typeof subscription.customer === 'string'
    ? subscription.customer
    : subscription.customer?.id;
  const isUnattributed = !evmWallet && !likeWallet;
  const cancellationExtraProperties = {
    subscription_id: subscriptionId,
    provider: 'stripe',
    platform: 'web',
    period,
    tier,
    price_id: priceId,
    cancel_reason: subscription.cancellation_details?.reason,
    cancel_feedback: subscription.cancellation_details?.feedback,
    cancel_comment: subscription.cancellation_details?.comment?.substring(0, 500),
    ...(isUnattributed ? { unattributed: true } : {}),
    ...mapAttributionExtraProperties(subscription.metadata || {}),
  };
  const analyticsOptions = {
    evmWallet,
    likeWallet,
    email: user?.email,
    paymentId: subscriptionId,
    // The PostHog mirror of the Intercom clear above.
    set: hasClearedPlusEntitlement ? mapPlusEntitlementPersonProperties(null) : undefined,
    posthogDistinctId: isUnattributed && customerId ? `stripe:${customerId}` : undefined,
    extraProperties: cancellationExtraProperties,
  };
  await Promise.all([
    ...(likerId ? [sendIntercomEvent({
      userId: likerId,
      eventName: isTrialEnd ? 'plus_trial_end' : 'plus_subscription_end',
    })] : []),
    logServerEvents(isTrialEnd ? 'TrialEnded' : 'SubscriptionCancelled', analyticsOptions),
    // Stripe stamps canceled_at the moment the user asks to cancel,
    // long before a cancel_at_period_end subscription reaches this handler.
    updateAirtableSubscriptionStatus({
      subscriptionId,
      providerStatus: subscription.status,
      canceledAt: subscription.canceled_at ?? subscription.ended_at,
      endedAt: subscription.ended_at,
    }),
  ]);
}

export async function processStripePaymentFailure(
  invoice: Stripe.Invoice,
) {
  const subscriptionDetails = invoice.parent?.type === 'subscription_details'
    ? invoice.parent.subscription_details : null;
  const subscriptionId = subscriptionDetails?.subscription as string;
  if (!subscriptionId) return;
  const {
    evmWallet,
    userAgent,
    clientIp,
    fbClickId,
    fbp,
    fbc,
    gaClientId,
    gaSessionId,
  } = subscriptionDetails?.metadata || {};
  if (!evmWallet) return;
  const lastError = invoice.last_finalization_error;
  const amountDue = (invoice.amount_remaining ?? invoice.amount_due ?? 0) / 100;
  const stripe = getStripeClient();
  const [subscription, user] = await Promise.all([
    stripe.subscriptions.retrieve(subscriptionId).catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`Failed to retrieve subscription ${subscriptionId} for PaymentFailed event:`, err);
      return null;
    }),
    getUserWithCivicLikerPropertiesByWallet(evmWallet),
  ]);
  const subscriptionItem = subscription?.items?.data[0];
  const logPromise = logServerEvents('PaymentFailed', {
    evmWallet,
    email: user?.email,
    paymentId: invoice.id,
    userAgent,
    clientIp,
    fbClickId,
    fbp,
    fbc,
    gaClientId,
    gaSessionId,
    extraProperties: {
      subscription_id: subscriptionId,
      provider: 'stripe',
      platform: 'web',
      period: subscriptionItem?.plan?.interval,
      tier: derivePlusTierFromProductId(subscriptionItem?.price?.product as string),
      price_id: subscriptionItem?.price?.id,
      product_id: subscriptionItem?.price?.product as string,
      // Not the top-level `value`/`currency`: those forward the event to Meta/GA (see
      // logServerEvents), and a failed charge is no conversion. logPostHogEvents also
      // overwrites any extraProperties copy of those keys with the top-level options.
      amount_due: amountDue,
      amount_currency: invoice.currency?.toUpperCase(),
      attempt_count: invoice.attempt_count,
      failure_code: lastError?.code,
      failure_type: lastError?.type,
      ...mapAttributionExtraProperties(subscriptionDetails?.metadata || {}),
    },
  }).catch((err) => {
    // eslint-disable-next-line no-console
    console.error('Failed to log PaymentFailed event:', err);
  });
  if (user && !isPlusRecordForOtherSubscription(user.likerPlus, subscriptionId)) {
    await userCollection.doc(user.user).update({
      'likerPlus.subscriptionStatus': 'past_due',
    });
  }
  await logPromise;
  // Smart Retries re-send this per attempt; a failed checkout is an incomplete signup.
  if (user
    && invoice.billing_reason === 'subscription_cycle'
    && invoice.attempt_count === 1
    && !isPlusRecordForOtherSubscription(user.likerPlus, subscriptionId)) {
    await sendPlusSubscriptionSlackNotification({
      subscriptionId,
      email: user.email || 'N/A',
      priceWithCurrency: `${amountDue.toFixed(2)} ${invoice.currency?.toUpperCase()}`,
      event: 'paymentFailed',
      userId: user.user,
      stripeCustomerId: typeof invoice.customer === 'string'
        ? invoice.customer
        : invoice.customer?.id,
      method: 'stripe',
    });
  }
}

const STRIPE_TO_SUBSCRIPTION_STATUS: Partial<Record<
  Stripe.Subscription.Status, LikerPlusSubscriptionStatus
>> = {
  active: 'active',
  trialing: 'active',
  past_due: 'past_due',
  canceled: 'canceled',
  unpaid: 'canceled',
  incomplete_expired: 'canceled',
};

// A billing-portal cancellation can set cancel_at without canceled_at,
// so the request time is taken from the event that first set cancel_at.
// Later updates return undefined to keep the date already recorded.
export function resolveStripeCanceledAt(
  subscription: Pick<Stripe.Subscription, 'canceled_at' | 'cancel_at'>,
  previousAttributes: Partial<Stripe.Subscription> | undefined,
  eventCreated: number | undefined,
): number | null | undefined {
  if (subscription.canceled_at !== null) return subscription.canceled_at;
  if (subscription.cancel_at === null) return null;
  if (previousAttributes && 'cancel_at' in previousAttributes && eventCreated !== undefined) {
    return eventCreated;
  }
  return undefined;
}

// True only for the update that turns auto-renew off.
// A billing-portal cancel may set only cancel_at; rescheduling an existing one is no new cancel.
export function isStripeCancellationScheduled(
  subscription: Pick<Stripe.Subscription, 'cancel_at' | 'cancel_at_period_end'>,
  previousAttributes: Partial<Stripe.Subscription> | undefined,
): boolean {
  if (!previousAttributes) return false;
  if (subscription.cancel_at_period_end && previousAttributes.cancel_at_period_end === false) {
    return true;
  }
  return subscription.cancel_at !== null && previousAttributes.cancel_at === null;
}

export async function processStripeSubscriptionStatusUpdate(
  subscription: Stripe.Subscription,
  previousAttributes?: Partial<Stripe.Subscription>,
  eventCreated?: number,
) {
  const { status } = subscription;
  const { evmWallet, likeWallet } = subscription.metadata || {};
  // Deliberately ahead of every early return below:
  // the Airtable row needs this even when no user can be resolved.
  await updateAirtableSubscriptionStatus({
    subscriptionId: subscription.id,
    providerStatus: status,
    canceledAt: resolveStripeCanceledAt(subscription, previousAttributes, eventCreated),
    endedAt: subscription.ended_at,
  });
  if (!evmWallet && !likeWallet) {
    // eslint-disable-next-line no-console
    console.warn(`Subscription ${subscription.id} has no wallet in metadata`);
    return;
  }
  const subscriptionStatus = STRIPE_TO_SUBSCRIPTION_STATUS[status];
  if (!subscriptionStatus) {
    // eslint-disable-next-line no-console
    console.warn(`Unhandled Stripe subscription status ${status} for subscription ${subscription.id}`, {
      evmWallet,
      likeWallet,
    });
    return;
  }
  const user = await getUserWithCivicLikerPropertiesByWallet(evmWallet || likeWallet);
  if (!user) return;
  if (user.likerPlus?.subscriptionStatus !== subscriptionStatus
    && !isPlusRecordForOtherSubscription(user.likerPlus, subscription.id)) {
    await userCollection.doc(user.user).update({
      'likerPlus.subscriptionStatus': subscriptionStatus,
    });
  }
  // Last, so a failed write above is retried by Stripe before anything is posted.
  if (isStripeCancellationScheduled(subscription, previousAttributes)
    && !isPlusRecordForOtherSubscription(user.likerPlus, subscription.id)) {
    const price = subscription.items?.data[0]?.price;
    await sendPlusSubscriptionSlackNotification({
      subscriptionId: subscription.id,
      email: user.email || 'N/A',
      priceWithCurrency: price?.unit_amount != null
        ? `${(price.unit_amount / 100).toFixed(2)} ${price.currency.toUpperCase()}`
        : 'N/A',
      event: status === 'trialing' ? 'unsubscribedTrial' : 'unsubscribed',
      userId: user.user,
      stripeCustomerId: typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer?.id,
      method: 'stripe',
    });
  }
}

export async function updateSubscriptionPeriod(
  subscriptionId: string,
  period: PlusPeriod,
  {
    // Required: a 'plus' default would silently downgrade Civic subscribers
    // on a period-only change. Callers resolve the current tier themselves.
    tier,
    giftClassId,
    giftPriceIndex,
  }: {
    tier: LikerPlusTier;
    giftClassId?: string;
    giftPriceIndex?: string;
  },
) {
  if (tier === 'civic' && !getPlusPriceId(tier, period)) {
    throw new ValidationError('CIVIC_TIER_NOT_AVAILABLE', 400);
  }
  const stripe = getStripeClient();
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const { metadata } = subscription;
  // The live price wins over metadata: a portal-initiated switch changes the item
  // without writing metadata.tier, and a stale value would make a later upgrade look
  // same-tier and skip its immediate invoice. Unknown ids read as 'plus'.
  const previousTier: LikerPlusTier = derivePlusTierFromProductId(
    subscription.items.data[0].price?.product as string | undefined,
  ) || (LIKER_PLUS_TIERS.includes(metadata.tier as LikerPlusTier)
    ? metadata.tier as LikerPlusTier
    : 'plus');
  // Firestore `tier` lags a pending downgrade or a portal switch, so only the live
  // price can tell whether this request would actually change anything.
  const previousInterval = subscription.items.data[0].price?.recurring?.interval;
  if (previousTier === tier && previousInterval === (period === 'yearly' ? 'year' : 'month')) {
    return false;
  }
  const isTierUpgrade = isLikerPlusTierUpgrade(previousTier, tier);
  metadata.tier = tier;
  if (giftClassId) metadata.giftClassId = giftClassId;
  if (giftPriceIndex) metadata.giftPriceIndex = giftPriceIndex;
  if (period === 'yearly') metadata.isUpgradingPrice = 'true';
  // Tier and period switches apply immediately; proration_behavior is resolved below.
  const updatePayload: Stripe.SubscriptionUpdateParams = {
    items: [
      {
        id: subscription.items.data[0].id,
        price: getPlusPriceId(tier, period),
      },
    ],
    metadata,
  };
  const isInTrial = subscription.status === 'trialing';
  if (isInTrial) {
    updatePayload.trial_end = 'now';
    updatePayload.proration_behavior = 'none';
    updatePayload.billing_cycle_anchor = 'now';
  } else if (isTierUpgrade) {
    // Force an immediate prorated invoice on a tier upgrade (e.g. Plus -> Civic)
    // so invoice.paid fires now and the webhook writes likerPlus.tier promptly.
    // Stripe's default proration would defer the charge, and the tier flip, to
    // the next renewal. Downgrades keep the default so they credit at renewal.
    updatePayload.proration_behavior = 'always_invoice';
  }
  await stripe.subscriptions.update(
    subscriptionId,
    updatePayload,
  );
  return true;
}

// The tier a subscription moves to at its next renewal. Only a downgrade needs one:
// an upgrade invoices immediately, so the webhook writes `tier` straight away. The
// renewal invoice replaces the whole likerPlus record, which clears this marker.
export async function updatePlusPendingTier(
  likerId: string,
  { currentTier, targetTier, pendingTier }: {
    currentTier: LikerPlusTier;
    targetTier: LikerPlusTier;
    pendingTier?: LikerPlusTier;
  },
) {
  const nextPendingTier = isLikerPlusTierDowngrade(currentTier, targetTier)
    ? targetTier
    : undefined;
  // A plain period change leaves both sides unset, so skip the billed write and the
  // document-version bump on the path that has no marker to move.
  if (nextPendingTier === pendingTier) return;
  await userCollection.doc(likerId).update({
    'likerPlus.pendingTier': nextPendingTier ?? FieldValue.delete(),
  });
}
