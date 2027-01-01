import Stripe from 'stripe';
import { STRIPE_KEY } from '../../config/config';
import { STRIPE_PAYMENT_INTENT_EXPAND_OBJECTS } from '../constant';

let stripeClient: Stripe | null = null;

export function getStripeClient(): Stripe {
  if (!stripeClient) {
    stripeClient = new Stripe(STRIPE_KEY, { apiVersion: '2026-06-24.dahlia', typescript: true });
  }
  return stripeClient;
}

// Stripe refuses a destination transfer unless the account has one of these capabilities.
// `charges_enabled` is no substitute: it flips true as soon as onboarding is submitted,
// while the transfers capability can still be under review.
const STRIPE_TRANSFER_CAPABILITIES = ['transfers', 'crypto_transfers', 'legacy_payments'];

export function getStripeTransferCapabilities(
  account: Stripe.Account,
): { name: string; status?: string }[] {
  // `crypto_transfers` is absent from the SDK typings, so read the map untyped.
  const capabilities = (account.capabilities || {}) as Record<string, string | undefined>;
  return STRIPE_TRANSFER_CAPABILITIES.map((name) => ({ name, status: capabilities[name] }));
}

export function checkIsStripeConnectAccountReady(account: Stripe.Account): boolean {
  return getStripeTransferCapabilities(account).some(({ status }) => status === 'active');
}

export function calculateStripeFee(inputAmount: number, currency = 'usd'): number {
  if (inputAmount === 0) return 0;
  // 2.9% + 30 cents, 1.5% for international cards
  const flatFee = 30;
  // 1% for currency conversion
  const fxFee = currency !== 'usd' ? 0.01 : 0;
  return Math.ceil(inputAmount * (0.029 + 0.015 + fxFee) + flatFee);
}

export async function getStripePromotionFromCode(code: string) {
  const stripe = getStripeClient();
  const promotionCode = await stripe.promotionCodes.list({
    limit: 1,
    active: true,
    code,
  });
  if (promotionCode.data.length === 0) {
    return null;
  }
  return promotionCode.data[0];
}

// Resolve a user-facing coupon code into checkout discounts. Best-effort: an
// invalid or failing promotion lookup logs and falls through to no discount.
export async function resolveCheckoutDiscountsFromCoupon(
  coupon?: string,
): Promise<Stripe.Checkout.SessionCreateParams.Discount[]> {
  const discounts: Stripe.Checkout.SessionCreateParams.Discount[] = [];
  if (coupon) {
    try {
      const promotion = await getStripePromotionFromCode(coupon);
      if (promotion) {
        discounts.push({ promotion_code: promotion.id });
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(e);
    }
  }
  return discounts;
}

export async function getStripePromotionCodesFromCheckoutSession(sessionId: string) {
  const stripe = getStripeClient();
  const session = await stripe.checkout.sessions.retrieve(sessionId, {
    expand: ['total_details.breakdown.discounts.discount'],
  });
  const promotionCodeIds = session.total_details?.breakdown?.discounts
    .map((d) => (d.discount.promotion_code as string)) || [];
  const promotionCodeObjects = await Promise.all(promotionCodeIds
    .filter((id) => !!id)
    .map((id) => stripe.promotionCodes.retrieve(id)));
  const promotionCodes = promotionCodeObjects
    .map((p) => p.code)
    .filter((p) => !!p);
  return promotionCodes;
}

// Expects a payment intent retrieved with STRIPE_PAYMENT_INTENT_EXPAND_OBJECTS.
export function getStripeFeeFromPaymentIntent(paymentIntent: Stripe.PaymentIntent) {
  const balanceTx = (paymentIntent.latest_charge as Stripe.Charge)
    ?.balance_transaction as Stripe.BalanceTransaction;
  // balanceTx can be null when capture is automatic_async
  if (!balanceTx) {
    // eslint-disable-next-line no-console
    console.warn(`No balance transaction found for payment intent ${paymentIntent.id}`);
    return 0;
  }
  if (balanceTx.currency !== 'usd') {
    // eslint-disable-next-line no-console
    console.warn(`Balance transaction currency is not USD for payment intent ${paymentIntent.id}`);
  }
  const stripeFees = balanceTx.fee_details.filter((fee) => fee.type === 'stripe_fee' && fee.currency === balanceTx.currency);
  const stripeFee = stripeFees.reduce((prev, curr) => prev + curr.amount, 0);
  return stripeFee;
}

export async function getStripeFeeFromCheckoutSession(session: Stripe.Checkout.Session) {
  const stripe = getStripeClient();
  const paymentIntent = session.payment_intent;
  if (!paymentIntent) {
    return 0;
  }
  const expandedPaymentIntent = await stripe.paymentIntents.retrieve(paymentIntent as string, {
    expand: STRIPE_PAYMENT_INTENT_EXPAND_OBJECTS,
  });
  return getStripeFeeFromPaymentIntent(expandedPaymentIntent);
}

export function normalizeLanguageForStripeLocale(
  language: string | undefined,
): Stripe.Checkout.SessionCreateParams.Locale {
  switch (language) {
    case 'zh':
    case 'zh-Hant':
      return 'zh-TW';
    case 'en':
    case 'zh-HK':
    case 'zh-TW':
      return language;
    default:
      // Let Stripe detect language
      return 'auto';
  }
}
