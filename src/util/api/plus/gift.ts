import crypto from 'crypto';
import type Stripe from 'stripe';
import uuidv4 from 'uuid/v4';

import {
  getStripeClient,
  getStripeFeeFromPaymentIntent,
  getStripePromotionCodesFromCheckoutSession,
  resolveCheckoutDiscountsFromCoupon,
} from '../../stripe';
import type { PlusCheckoutTrackingInfo, PlusPeriod } from '.';
import {
  FieldValue, likeNFTBookUserCollection, likePlusGiftCartCollection, userCollection, db,
} from '../../firebase';
import {
  LIKER_PLUS_GIFT_MONTHLY_PRICE_ID,
  LIKER_PLUS_GIFT_YEARLY_PRICE_ID,
  LIKER_PLUS_MONTHLY_PRICE_ID,
  LIKER_PLUS_YEARLY_PRICE_ID,
} from '../../../../config/config';
import { ValidationError } from '../../ValidationError';
import { sendPlusGiftClaimedEmail, sendPlusGiftPendingClaimEmail } from '../../ses';
import { getBookUserInfoFromWallet } from '../likernft/book/user';
import { fetchUserInfoByEmail } from '../users';
import { getUserWithCivicLikerPropertiesByWallet } from '../users/getPublicInfo';
import { getCustomerType, getPaymentUpdateFields } from '../users/payment';
import { getPlusGiftPageURL, getPlusPageURL } from '../../liker-land';
import type { BookGiftInfo, PlusGiftCartData } from '../../../types/book';
import type { LikerPlusData, UserData } from '../../../types/user';
import { STRIPE_PAYMENT_INTENT_EXPAND_OBJECTS } from '../../../constant';
import type { SupportedPlusCurrency } from '../../../constant';
import { convertCurrencyToUSDPrice } from '../../pricing';
import logServerEvents from '../../logServerEvents';
import { sendIntercomEvent, updateIntercomUserAttributes } from '../../intercom';
import { getStripePaymentDashboardURL, sendPlusSubscriptionSlackNotification } from '../../slack';
import {
  createAirtablePlusGiftSalesRecord,
  createAirtableSubscriptionPaymentRecord,
  updateAirtablePlusGiftSalesRecord,
} from '../../airtable';

export async function createPlusGiftCheckoutSession(
  {
    period = 'yearly',
    quantity = 1,
    giftInfo,
    coupon,
    language,
    currency,
    isApp,
  }: {
    period: PlusPeriod,
    quantity?: number,
    giftInfo: BookGiftInfo,
    coupon?: string,
    language?: 'en' | 'zh',
    currency?: SupportedPlusCurrency,
    isApp?: boolean,
  },
  {
    from,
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
    utm,
  }: PlusCheckoutTrackingInfo,
  req,
) {
  const paymentId = uuidv4();
  const cartId = paymentId;
  const claimToken = crypto.randomBytes(32).toString('hex');
  const {
    wallet,
    likeWallet,
    evmWallet,
  } = req.user;
  let userEmail;
  let customerId;
  if (wallet) {
    const userInfo = await getBookUserInfoFromWallet(wallet);
    if (userInfo) {
      const { bookUserInfo, likerUserInfo } = userInfo;
      if (likerUserInfo) {
        userEmail = likerUserInfo.email;
      }
      if (bookUserInfo) {
        customerId = bookUserInfo.stripeCustomerId;
      }
    }
  }
  const sessionMetadata: Stripe.MetadataParam = {
    store: 'plus_gift',
    paymentId,
    cartId: paymentId,
    claimToken,
    quantity: quantity.toString(),
  };
  if (likeWallet) sessionMetadata.likeWallet = likeWallet;
  if (evmWallet) sessionMetadata.evmWallet = evmWallet;
  if (from) sessionMetadata.from = from;
  if (giftInfo) {
    sessionMetadata.giftInfo = giftInfo.toEmail;
    sessionMetadata.giftToEmail = giftInfo.toEmail;
    if (giftInfo.fromName) sessionMetadata.giftFromName = giftInfo.fromName;
    if (giftInfo.toName) sessionMetadata.giftToName = giftInfo.toName;
    if (giftInfo.message) sessionMetadata.giftMessage = giftInfo.message;
  }
  if (utm?.campaign) sessionMetadata.utmCampaign = utm.campaign;
  if (utm?.source) sessionMetadata.utmSource = utm.source;
  if (utm?.medium) sessionMetadata.utmMedium = utm.medium;
  if (utm?.content) sessionMetadata.utmContent = utm.content;
  if (utm?.term) sessionMetadata.utmTerm = utm.term;
  if (userAgent) sessionMetadata.userAgent = userAgent;
  if (clientIp) sessionMetadata.clientIp = clientIp;
  if (ipCountry) sessionMetadata.ipCountry = ipCountry;
  if (fbClickId) sessionMetadata.fbClickId = fbClickId;
  if (fbp) sessionMetadata.fbp = fbp.substring(0, 255);
  if (fbc) sessionMetadata.fbc = fbc.substring(0, 255);
  if (gaClientId) sessionMetadata.gaClientId = gaClientId;
  if (gaSessionId) sessionMetadata.gaSessionId = gaSessionId;
  if (gadClickId) sessionMetadata.gadClickId = gadClickId;
  if (gadSource) sessionMetadata.gadSource = gadSource;
  if (referrer) sessionMetadata.referrer = referrer.substring(0, 500);
  if (language) sessionMetadata.language = language;

  const discounts = await resolveCheckoutDiscountsFromCoupon(coupon);

  const isYearly = period === 'yearly';
  const priceId = isYearly ? LIKER_PLUS_GIFT_YEARLY_PRICE_ID : LIKER_PLUS_GIFT_MONTHLY_PRICE_ID;

  const payload: Stripe.Checkout.SessionCreateParams = {
    billing_address_collection: 'auto',
    line_items: [
      {
        price: priceId,
        quantity,
      },
    ],
    metadata: sessionMetadata,
    payment_intent_data: {
      capture_method: 'automatic',
      metadata: sessionMetadata,
    },
    mode: 'payment',
    currency: currency || 'usd',
    success_url: getPlusGiftPageURL({
      period,
      quantity,
      cartId,
      paymentId,
      token: claimToken,
      language,
      redirect: true,
      utmCampaign: utm?.campaign,
      utmSource: utm?.source,
      utmMedium: utm?.medium,
      gaClientId,
      gaSessionId,
      gadClickId,
      gadSource,
    }),
    cancel_url: getPlusPageURL({
      language,
      utmCampaign: utm?.campaign,
      utmSource: utm?.source,
      utmMedium: utm?.medium,
      gaClientId,
      gaSessionId,
      gadClickId,
      gadSource,
    }),
  };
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
  const session = await getStripeClient().checkout.sessions.create(payload);
  return {
    session,
    paymentId,
    priceId,
    email: userEmail,
  };
}

const PLUS_GIFT_CART_UTM_KEYS = ['utmCampaign', 'utmSource', 'utmMedium', 'utmContent', 'utmTerm'] as const;
type PlusGiftCartUTM = Pick<PlusGiftCartData, typeof PLUS_GIFT_CART_UTM_KEYS[number]>;

function pickPlusGiftCartUTM(source: PlusGiftCartUTM | undefined): PlusGiftCartUTM {
  const utm: PlusGiftCartUTM = {};
  PLUS_GIFT_CART_UTM_KEYS.forEach((key) => {
    if (source?.[key]) utm[key] = source[key];
  });
  return utm;
}

async function checkPlusGiftCartExists(
  paymentId: string,
) {
  const cartDoc = await likePlusGiftCartCollection.doc(paymentId).get();
  return cartDoc.exists;
}

export async function getPlusGiftCartData(
  cartId: string,
) {
  const cartDoc = await likePlusGiftCartCollection.doc(cartId).get();
  const cartData = cartDoc.data();
  if (!cartData) {
    throw new ValidationError('Plus gift cart not found', 404);
  }
  return cartData;
}

export async function createPlusGiftCart({
  period = 'yearly',
  quantity = 1,
  giftInfo,
  email,
  paymentId,
  sessionId,
  claimToken,
  ipCountry,
  fbc,
  utm,
}: {
  period?: PlusPeriod,
  quantity?: number,
  giftInfo: BookGiftInfo,
  email: string,
  paymentId: string,
  sessionId: string,
  claimToken: string,
  ipCountry?: string,
  fbc?: string,
  utm?: PlusGiftCartUTM,
}) {
  const payload: any = {
    id: paymentId,
    email,
    period,
    quantity,
    giftInfo,
    status: 'paid',
    sessionId,
    claimToken,
    timestamp: FieldValue.serverTimestamp(),
  };
  if (ipCountry) payload.ipCountry = ipCountry;
  // The recipient's payment record is written from the trial invoice after the claim,
  // long after the purchase session that carried the buyer's ad click and UTM.
  if (fbc) payload.fbc = fbc;
  Object.assign(payload, pickPlusGiftCartUTM(utm));
  await likePlusGiftCartCollection.doc(paymentId).create(payload);
}

// The trial invoice webhook writes the complete gift record (with its dailyValue), so the claim
// only fills the gap until it lands and never overwrites it, whichever arrives first.
export async function writePlusGiftClaimRecord(likerId: string, likerPlus: LikerPlusData) {
  const userRef = userCollection.doc(likerId);
  await db.runTransaction(async (transaction) => {
    const userDoc = await transaction.get(userRef);
    const current = (userDoc.data() as UserData | undefined)?.likerPlus;
    if (current?.subscriptionId === likerPlus.subscriptionId) return;
    transaction.update(userRef, { likerPlus });
  });
}

/**
 * What the giver paid for a gift cart, in USD and in the checkout currency. Prefers the charge's
 * balance transaction (the settled USD amount) and falls back to tier-based conversion.
 */
export async function getPlusGiftCartPayment(
  cartId: string,
): Promise<{ amountUSD: number; currency: string }> {
  const cartDoc = await likePlusGiftCartCollection.doc(cartId).get();
  const sessionId = cartDoc.data()?.sessionId;
  if (!sessionId) return { amountUSD: 0, currency: 'USD' };
  const session = await getStripeClient().checkout.sessions.retrieve(sessionId, {
    expand: ['payment_intent.latest_charge.balance_transaction'],
  });
  const currency = (session.currency || 'usd').toUpperCase();
  const amount = (session.amount_total || 0) / 100;
  if (!(amount > 0)) return { amountUSD: 0, currency };
  const paymentIntent = session.payment_intent as Stripe.PaymentIntent | null;
  const balanceTx = (paymentIntent?.latest_charge as Stripe.Charge | null)?.balance_transaction;
  const amountUSD = balanceTx && typeof balanceTx !== 'string'
    ? balanceTx.amount / 100
    : convertCurrencyToUSDPrice(amount, currency.toLowerCase() as SupportedPlusCurrency);
  return { amountUSD, currency };
}

export async function claimPlusGiftCart({
  cartId,
  token,
  wallet,
}: {
  cartId: string,
  token: string,
  wallet: string,
}) {
  const cartDoc = await likePlusGiftCartCollection.doc(cartId).get();
  const cartData = cartDoc.data();
  if (!cartData) {
    throw new ValidationError('Plus gift cart not found');
  }
  const {
    claimToken,
    email,
    status,
    giftInfo,
    period,
    quantity,
  } = cartData;
  if (claimToken !== token) {
    throw new ValidationError('Invalid claim token for plus gift cart');
  }
  if (status !== 'paid') {
    throw new ValidationError('Plus gift cart is not in a claimable state');
  }

  const user = await getBookUserInfoFromWallet(wallet);
  if (!user) {
    throw new ValidationError('User not found for the provided wallet');
  }
  const { likerUserInfo, bookUserInfo } = user;
  if (!likerUserInfo) {
    throw new ValidationError('Liker user info not found for the provided wallet');
  }
  if (likerUserInfo.isLikerPlus) {
    throw new ValidationError('User already has a Liker Plus subscription.', 409);
  }
  const likerId = likerUserInfo.user;

  let stripeCustomerId = bookUserInfo?.stripeCustomerId;
  if (!stripeCustomerId) {
    const customer = await getStripeClient().customers.create({
      email: likerUserInfo.email || undefined,
    });
    stripeCustomerId = customer.id;
    await likeNFTBookUserCollection.doc(wallet).set({
      stripeCustomerId,
    }, { merge: true });
  }

  await db.runTransaction(async (transaction) => {
    const cartRef = likePlusGiftCartCollection.doc(cartId);
    const transactionCartDoc = await transaction.get(cartRef);
    const transactionCartData = transactionCartDoc.data();

    if (!transactionCartData) {
      throw new ValidationError('Plus gift cart not found');
    }

    if (transactionCartData.status === 'error') {
      throw new ValidationError(`Plus gift cart encountered an error: ${transactionCartData.errorMessage || 'Unknown error'}`);
    }

    if (transactionCartData.status !== 'paid') {
      throw new ValidationError('Plus gift cart is not available or already being claimed');
    }

    transaction.update(cartRef, {
      status: 'pending',
    });
  });

  try {
    const isYearly = period === 'yearly';
    // Gifts ride the recurring price with a quantity × period-length trial.
    const trialPeriodDays = (isYearly ? 365 : 30) * (quantity || 1);

    const subscription = await getStripeClient().subscriptions.create({
      customer: stripeCustomerId,
      items: [
        {
          price: isYearly ? LIKER_PLUS_YEARLY_PRICE_ID : LIKER_PLUS_MONTHLY_PRICE_ID,
        },
      ],
      metadata: {
        evmWallet: likerUserInfo.evmWallet || '',
        likeWallet: likerUserInfo.likeWallet || '',
        giftFromEmail: email || '',
        giftToEmail: giftInfo.toEmail || '',
        giftCartId: cartId,
        isGift: 'true',
      },
      trial_period_days: trialPeriodDays,
      trial_settings: {
        end_behavior: {
          missing_payment_method: 'cancel',
        },
      },
    });

    await likePlusGiftCartCollection.doc(cartId).update({
      status: 'completed',
      wallet,
      claimTimestamp: FieldValue.serverTimestamp(),
    });

    const {
      start_date: startDate,
      items: { data: [item] },
    } = subscription;
    const subscriptionPeriod = item.plan.interval;
    const since = startDate * 1000; // Convert to milliseconds
    const currentPeriodStart = item.current_period_start * 1000; // Convert to milliseconds
    const currentPeriodEnd = item.current_period_end * 1000; // Convert to milliseconds
    await writePlusGiftClaimRecord(likerId, {
      period: subscriptionPeriod,
      since,
      currentPeriodStart,
      currentPeriodEnd,
      currentType: 'gift',
      subscriptionId: subscription.id,
      customerId: stripeCustomerId,
    });

    await Promise.all([
      updateIntercomUserAttributes(likerId, {
        is_liker_plus: true,
        is_liker_plus_trial: true,
      }),
      sendIntercomEvent({
        userId: likerId,
        eventName: 'plus_subscription_start',
      }),
    ]);

    // Skip the "accepted your gift" email when the purchaser claims it themselves.
    const normalizedEmail = (email || '').toLowerCase();
    const shouldNotifySender = !!normalizedEmail
      && normalizedEmail !== (likerUserInfo.email || '').toLowerCase()
      && normalizedEmail !== (giftInfo.toEmail || '').toLowerCase();

    let senderLocale: string | undefined;
    try {
      if (email && shouldNotifySender) {
        const senderInfo = await fetchUserInfoByEmail(email);
        senderLocale = senderInfo.locale;
      }
    } catch { /* ignore */ }

    if (shouldNotifySender) {
      await sendPlusGiftClaimedEmail({
        fromEmail: email || '',
        toName: giftInfo.toName,
        fromName: giftInfo.fromName,
        language: senderLocale || 'zh',
      });
    }

    await updateAirtablePlusGiftSalesRecord({
      giftCartId: cartId,
      status: 'claimed',
      claimedSubscriptionId: subscription.id,
      claimerEmail: likerUserInfo.email,
      claimerUserId: likerId,
    });
  } catch (error) {
    await likePlusGiftCartCollection.doc(cartId).update({
      status: 'error',
      errorMessage: error instanceof Error ? error.message : String(error),
      errorTimestamp: FieldValue.serverTimestamp(),
    });
    await updateAirtablePlusGiftSalesRecord({ giftCartId: cartId, status: 'error' });
    throw error;
  }
}

// Only the trial invoice's webhook writes a claimed gift's payment row:
// it alone has the Invoice ID, and a claim racing it on an Airtable lookup could add a second row.
export async function createPlusGiftClaimPaymentRecord(
  record: Parameters<typeof createAirtableSubscriptionPaymentRecord>[0],
  giftCartId: string,
) {
  const cartData = (await likePlusGiftCartCollection.doc(giftCartId).get()).data();
  const claimPaymentRecordId = await createAirtableSubscriptionPaymentRecord({
    ...record,
    // The claim may have written the user's Plus record first, so the webhook sees it as old.
    isNew: true,
    fbc: cartData?.fbc || record.fbc,
    ...pickPlusGiftCartUTM(cartData),
  });
  if (claimPaymentRecordId) {
    await updateAirtablePlusGiftSalesRecord({ giftCartId, claimPaymentRecordId });
  }
}

// Written right after the cart so a later failure, which webhook retries skip, cannot lose the row.
async function createPlusGiftSalesRecord(
  session: Stripe.Checkout.Session,
  {
    giftCartId,
    period,
    quantity,
    price,
  }: {
    giftCartId: string,
    period: PlusPeriod,
    quantity: number,
    price: Stripe.Price,
  },
) {
  const logAndSkip = (error: unknown) => {
    // eslint-disable-next-line no-console
    console.error(error);
    return undefined;
  };
  // The Stripe lookups only add fee and coupon detail, so the sale is still recorded without them.
  const paymentIntentId = session.payment_intent as string | null;
  const [pi, coupon] = await Promise.all([
    paymentIntentId
      ? getStripeClient().paymentIntents.retrieve(paymentIntentId, {
        expand: STRIPE_PAYMENT_INTENT_EXPAND_OBJECTS,
      }).catch(logAndSkip)
      : undefined,
    getStripePromotionCodesFromCheckoutSession(session.id)
      .then(([code]) => code)
      .catch(logAndSkip),
  ]);
  await createAirtablePlusGiftSalesRecord({
    giftCartId,
    session,
    pi,
    stripeFeeAmount: pi ? getStripeFeeFromPaymentIntent(pi) : 0,
    coupon,
    period,
    quantity,
    price,
  });
}

export async function processPlusGiftStripePurchase(
  session: Stripe.Checkout.Session,
) {
  const {
    amount_total: amountTotal,
    currency: sessionCurrency,
    customer_details: customer,
    id: sessionId,
    metadata = {},
  } = session;
  const {
    cartId,
    paymentId,
    giftToName = '',
    giftToEmail = '',
    giftFromName = '',
    giftMessage = '',
    userAgent,
    clientIp,
    ipCountry,
    referrer,
    fbClickId,
    fbp,
    fbc,
    evmWallet,
    claimToken: metadataClaimToken,
    language: metadataLanguage,
    gaClientId,
    gaSessionId,
  } = metadata || {};
  const lineItems = await getStripeClient().checkout.sessions.listLineItems(sessionId);
  const lineItem = lineItems.data[0];
  if (!lineItem || !lineItem.price?.id) {
    throw new ValidationError('No line item found in Stripe session');
  }
  const priceId = lineItem.price.id;
  if (priceId !== LIKER_PLUS_GIFT_YEARLY_PRICE_ID && priceId !== LIKER_PLUS_GIFT_MONTHLY_PRICE_ID) {
    throw new ValidationError('Invalid price ID for plus gift purchase');
  }
  const isYearly = priceId === LIKER_PLUS_GIFT_YEARLY_PRICE_ID;
  const period = isYearly ? 'yearly' : 'monthly';
  const quantity = lineItem.quantity || 1;
  // Trial length is quantity × period, and Stripe caps trials at 730 days.
  if (quantity < 1 || quantity > (isYearly ? 2 : 11)) {
    throw new ValidationError('Invalid quantity for plus gift purchase');
  }

  const email = customer?.email || '';
  const exists = await checkPlusGiftCartExists(paymentId);
  if (exists) {
    // eslint-disable-next-line no-console
    console.info(`Plus gift cart ${paymentId} already exists for session ID: ${sessionId}`);
    return;
  }
  const claimToken = metadataClaimToken || crypto.randomBytes(32).toString('hex');
  await createPlusGiftCart({
    email,
    period,
    quantity,
    giftInfo: {
      toName: giftToName,
      toEmail: giftToEmail,
      fromName: giftFromName,
      message: giftMessage,
    },
    paymentId,
    sessionId,
    claimToken,
    ipCountry,
    fbc,
    utm: metadata || undefined,
  });

  await createPlusGiftSalesRecord(session, {
    giftCartId: paymentId,
    period,
    quantity,
    price: lineItem.price,
  });

  // Webhook retries skip an existing cart, so a failed lookup must not block the claim email below.
  const buyer = evmWallet
    ? await getUserWithCivicLikerPropertiesByWallet(evmWallet).catch((err) => {
      // eslint-disable-next-line no-console
      console.error(err);
      return null;
    })
    : null;
  // Sent right after the cart like the sales row, since webhook retries skip an existing cart.
  await sendPlusSubscriptionSlackNotification({
    subscriptionId: paymentId,
    email: email || 'N/A',
    priceWithCurrency: `${((amountTotal || 0) / 100).toFixed(2)} ${(sessionCurrency || 'usd').toUpperCase()}`,
    event: 'giftPurchased',
    eventDetail: `${period} × ${quantity}`,
    userId: buyer?.user || '',
    stripeCustomerId: typeof session.customer === 'string' ? session.customer : session.customer?.id,
    stripeLink: getStripePaymentDashboardURL(session.payment_intent as string | null, sessionId),
    method: 'stripe',
  });

  await sendPlusGiftPendingClaimEmail({
    fromName: giftFromName,
    fromEmail: email,
    toName: giftToName,
    toEmail: giftToEmail,
    message: giftMessage,
    cartId,
    paymentId,
    claimToken,
    language: metadataLanguage || 'zh',
  });

  await logServerEvents('Purchase', {
    email: email || undefined,
    items: [{
      productId: `plus-gift-${period}`,
      quantity,
    }],
    userAgent,
    clientIp,
    value: (amountTotal || 0) / 100,
    currency: (sessionCurrency || 'usd').toUpperCase(),
    paymentId,
    referrer,
    fbClickId,
    fbp,
    fbc,
    evmWallet,
    gaClientId,
    gaSessionId,
    customerType: getCustomerType(buyer),
  });

  if (buyer && (amountTotal || 0) > 0) {
    await userCollection.doc(buyer.user)
      .update(getPaymentUpdateFields(!!buyer.firstPaidAt));
  }
}
