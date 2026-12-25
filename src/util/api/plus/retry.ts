import Stripe from 'stripe';
import { getStripeClient } from '../../stripe';
import { ValidationError } from '../../ValidationError';

const AUTHENTICATION_REQUIRED_CODES = [
  'authentication_required',
  'invoice_payment_intent_requires_action',
  'payment_intent_action_required',
  'payment_intent_authentication_failure',
];

export async function retryPlusOpenInvoice(subscriptionId: string): Promise<void> {
  const stripe = getStripeClient();
  const { data: [invoice] } = await stripe.invoices.list({
    subscription: subscriptionId,
    status: 'open',
    limit: 1,
  });
  if (!invoice) {
    throw new ValidationError('No open invoice found for this subscription.', 404);
  }
  try {
    await stripe.invoices.pay(invoice.id);
  } catch (error) {
    // Only failures the customer can fix become 4xx;
    // API key, permission and connection errors must stay 5xx.
    if (
      error instanceof Stripe.errors.StripeError
      && [error.code, error.decline_code].some(
        (code) => code && AUTHENTICATION_REQUIRED_CODES.includes(code),
      )
    ) {
      throw new ValidationError('PAYMENT_AUTHENTICATION_REQUIRED', 402);
    }
    if (error instanceof Stripe.errors.StripeCardError) {
      throw new ValidationError('PAYMENT_DECLINED', 402);
    }
    // Stripe may settle or void the invoice after it was listed,
    // so the latest status decides whether the rejection is a real failure.
    if (error instanceof Stripe.errors.StripeInvalidRequestError) {
      const status = await stripe.invoices.retrieve(invoice.id)
        .then((latestInvoice) => latestInvoice.status)
        .catch(() => null);
      if (status === 'paid') return;
      if (status === 'void') {
        throw new ValidationError('No open invoice found for this subscription.', 404);
      }
    }
    throw error;
  }
}

export default retryPlusOpenInvoice;
