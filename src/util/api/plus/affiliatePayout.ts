import { createHash } from 'crypto';
import type Stripe from 'stripe';
import { ONE_DAY_IN_MS } from '../../../constant';
import { buildCSV } from '../../csv';
import type { AirtableSubscriptionPayment } from '../../airtable';

export const AFFILIATE_PAYOUT_CURRENCY = 'usd';

// The first month is commissioned in full but only 30% of the first year;
// a period outside the day bounds is prorated and never paid.
const INTERVAL_RULES = {
  month: { rate: 1, minDays: 27, maxDays: 32 },
  year: { rate: 0.3, minDays: 360, maxDays: 372 },
};

export type AffiliatePayoutInterval = keyof typeof INTERVAL_RULES;

// - paid: transferred by this run, or would be on a dry run
// - pending: owed, but the affiliate cannot receive a transfer yet; retried by every later run
// - settled: an earlier run already paid it
// - blocked: nothing to pay, or no destination
// - unresolved: a transfer may have gone through, so a person has to check before it is retried
export type AffiliatePayoutOutcome = 'paid' | 'pending' | 'settled' | 'blocked' | 'unresolved';

export interface AffiliatePayoutRow {
  airtableRecordId: string;
  subscriptionId: string;
  channel: string;
  resolvedBy?: string;
  likerId?: string;
  wallet?: string;
  stripeConnectAccountId?: string;
  invoiceId?: string;
  subscribedAt: string;
  invoicePaidAt?: string;
  interval?: AffiliatePayoutInterval;
  periodStart?: string;
  periodEnd?: string;
  currency?: string;
  price?: number;
  balanceTxAmount?: number;
  stripeFee?: number;
  netProfit?: string;
  exchangeRate?: number;
  rate?: number;
  amountCents?: number;
  accountName?: string;
  capability?: string;
  status: string;
  note: string;
  outcome: AffiliatePayoutOutcome;
  transferId?: string;
  // How many transfers Stripe has definitely refused for this subscription.
  rejectedAttempts?: number;
  // Blocked by missing or unclear data that a person has to check.
  needsFix?: true;
}

// A row that reached pricing and destination lookup, so everything a transfer needs is known.
export type PayableAffiliatePayoutRow = AffiliatePayoutRow & Required<Pick<
  AffiliatePayoutRow,
  'wallet' | 'interval' | 'rate' | 'amountCents'
>>;

export interface AffiliatePayoutGroup {
  stripeConnectAccountId: string;
  channel: string;
  accountName: string;
  amountCents: number;
  rows: PayableAffiliatePayoutRow[];
}

export interface AffiliatePayoutFix {
  subscriptionId: string;
  transferId?: string;
  reason: string;
}

export interface PlusAffiliatePayoutReport {
  dryRun: boolean;
  periodId: string;
  currency: string;
  paidCents: number;
  pendingCents: number;
  paidCount: number;
  pendingCount: number;
  settledCount: number;
  blockedCount: number;
  unresolvedCount: number;
  transfers: Array<Omit<AffiliatePayoutGroup, 'rows'> & {
    subscriptionIds: string[];
    transferId?: string;
  }>;
  rows: AffiliatePayoutRow[];
  // Discrepancies a person has to settle; no later run repairs these by itself.
  needsFix: AffiliatePayoutFix[];
}

export function getPreviousMonthPeriodId(now = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
    .toISOString().slice(0, 7);
}

function getNetProfit(payment: AirtableSubscriptionPayment) {
  const balanceTxAmount = Number(payment['Balance Tx Amount'] || 0);
  const stripeFee = Number(payment['Stripe Fee'] || 0);
  const netProfit = payment['Net Profit'] !== undefined
    ? Number(payment['Net Profit'])
    : balanceTxAmount - stripeFee;
  return { balanceTxAmount, stripeFee, netProfit };
}

// A blank cell means the settlement data never arrived, which is not the same as netting 0.
// The subtraction catches the Airtable formula changing under us.
function hasReliableNetProfit(payment: AirtableSubscriptionPayment): boolean {
  const { balanceTxAmount, stripeFee, netProfit } = getNetProfit(payment);
  return (
    payment['Balance Tx Amount'] !== undefined
    && payment['Stripe Fee'] !== undefined
    && Math.abs(netProfit - (balanceTxAmount - stripeFee)) <= 0.01
  );
}

function isUnpaidInvoice(payment: AirtableSubscriptionPayment): boolean {
  if (payment['Is Trial']) return true;
  return hasReliableNetProfit(payment)
    ? getNetProfit(payment).netProfit <= 0
    : payment.Price === 0;
}

const COMMISSION_FIELDS = [
  'Is Trial', 'Period Interval', 'Balance Tx Amount', 'Stripe Fee', 'Net Profit',
] as const;

const needsFix = (note: string) => ({ note, needsFix: true as const });

const toTime = (date?: string) => new Date(date || '').getTime();

const isInterval = (interval?: string): interval is AffiliatePayoutInterval => (
  interval === 'month' || interval === 'year'
);

function isFullPeriod(interval: AffiliatePayoutInterval, periodDays: number): boolean {
  const { minDays, maxDays } = INTERVAL_RULES[interval];
  return periodDays >= minDays && periodDays <= maxDays;
}

/**
 * Whether an invoice charges for a whole month or year, or only for a mid-term plan change.
 * Read from the lines because neither other source can tell:
 * Airtable stores the subscription's whole period on both,
 * and a switch from monthly to yearly bills a whole year as `subscription_update` too.
 */
export function getInvoiceCoverage(
  { lines }: Pick<Stripe.Invoice, 'lines'>,
  interval?: string,
): 'full' | 'partial' | 'unknown' {
  const items = lines.data.map(({
    amount, discount_amounts: discounts, parent, period,
  }) => ({
    isProration: (parent?.subscription_item_details || parent?.invoice_item_details)?.proration,
    isCharged: amount > (discounts || []).reduce((total, discount) => total + discount.amount, 0),
    periodDays: ((period.end - period.start) * 1000) / ONE_DAY_IN_MS,
  }));
  if (items.some(({ isProration, isCharged, periodDays }) => (
    isProration === false
    && isCharged
    && isInterval(interval)
    && isFullPeriod(interval, periodDays)
  ))) return 'full';

  // A whole period discounted to nothing is not paid for, so only the prorations count.
  const isPartial = (
    !lines.has_more
    && items.some(({ isProration, isCharged }) => isProration && isCharged)
    && items.every(({ isProration, isCharged }) => isProration || !isCharged)
  );
  return isPartial ? 'partial' : 'unknown';
}

/**
 * The first invoice that paid for a whole month or year,
 * the only one that earns commission.
 * Skips the trial invoice, any period zeroed by a 100%-off coupon,
 * which looks like an ordinary invoice but nets 0, and the top-up for a mid-term upgrade.
 * Taken from Stripe's own list, because Airtable can mislead about which is first:
 * a failed write leaves no row, and a late webhook stores a later period.
 * When the first one or its net cannot be told for sure, a person has to check.
 */
export async function pickPayableInvoice(
  payments: AirtableSubscriptionPayment[],
  listPaidInvoices: () => Promise<Pick<Stripe.ApiList<Stripe.Invoice>, 'data' | 'has_more'>>,
): Promise<{ payment: AirtableSubscriptionPayment } | { note: string; needsFix?: true }> {
  if (!payments.length) return { note: 'no linked Subscription Payments found' };
  const paid = payments.filter((p) => !isUnpaidInvoice(p));
  if (!paid.length) {
    const trialCount = payments.filter((p) => p['Is Trial']).length;
    return {
      note: `no paid invoice yet (${payments.length} invoice(s): ${trialCount} trial, ${payments.length - trialCount} zero-value)`,
    };
  }

  if (paid.some((p) => !p['Invoice ID'])) {
    return needsFix('a paid invoice has no Invoice ID - cannot tell which is the first full period');
  }
  let stripeInvoices;
  try {
    stripeInvoices = await listPaidInvoices();
  } catch (err) {
    return needsFix(`could not read the paid invoices from Stripe: ${err instanceof Error ? err.message : err}`);
  }
  // Newest first, so a cut-off list is missing the very invoices that matter.
  if (stripeInvoices.has_more) return needsFix('too many Stripe invoices to tell which is first');
  const charged = stripeInvoices.data.filter((invoice) => invoice.amount_paid > 0);
  const chargedIds = new Set(charged.map(({ id }) => id));
  const unlisted = paid.find((p) => !chargedIds.has(p['Invoice ID'] as string));
  if (unlisted) {
    return needsFix(`invoice ${unlisted['Invoice ID']} is not a paid Stripe invoice of this subscription`);
  }

  const [first, second] = charged
    .map((invoice) => {
      const records = payments.filter((p) => p['Invoice ID'] === invoice.id);
      return {
        id: invoice.id,
        created: invoice.created,
        records,
        coverage: getInvoiceCoverage(invoice, records[0]?.['Period Interval']),
      };
    })
    .filter(({ records, coverage }) => (
      coverage !== 'partial' && !(records.length && records.every(isUnpaidInvoice))
    ))
    .sort((a, b) => a.created - b.created);
  if (!first) {
    return { note: 'only mid-term upgrade charges so far - waiting for the first full month or year' };
  }
  if (second?.created === first.created) {
    return needsFix(`invoices ${first.id} and ${second.id} were created together - cannot tell which is first`);
  }
  const [payment, ...duplicates] = first.records;
  if (!payment) {
    return needsFix(`first paid invoice ${first.id} has no linked Subscription Payments record`);
  }
  if (duplicates.some((p) => COMMISSION_FIELDS.some((field) => p[field] !== payment[field]))) {
    return needsFix(`Subscription Payments records of first paid invoice ${first.id} disagree on its amounts`);
  }
  if (first.coverage === 'unknown') {
    return needsFix(`cannot tell from Stripe whether invoice ${first.id} covers a full ${payment['Period Interval'] || 'period'}`);
  }
  if (!hasReliableNetProfit(payment)) {
    return needsFix(`first paid invoice ${first.id} has a missing or inconsistent Balance Tx Amount, Stripe Fee or Net Profit`);
  }
  return { payment };
}

export function priceInvoice(
  payment: AirtableSubscriptionPayment,
): { interval: AffiliatePayoutInterval; rate: number; netProfit: number; amountCents: number }
  | { note: string; needsFix?: true } {
  const interval = payment['Period Interval'];
  if (!isInterval(interval)) {
    return { note: `unsupported Period Interval "${interval || '(empty)'}" - cannot pick a rate` };
  }
  const { rate, minDays, maxDays } = INTERVAL_RULES[interval];

  const { netProfit } = getNetProfit(payment);
  const periodMs = toTime(payment['Period End Date']) - toTime(payment['Period Start Date']);
  const periodDays = periodMs / ONE_DAY_IN_MS;
  if (!isFullPeriod(interval, periodDays)) {
    return needsFix(
      `invoice period in Airtable is ${Number.isNaN(periodDays) ? 'unparseable' : `${periodDays.toFixed(1)}d`}, `
        + `not a full ${interval} (${minDays}-${maxDays}d)`,
    );
  }

  // Rounded once, from dollars, exactly as the manual payout script did:
  // rounding the net to cents first gives a different cent for some yearly amounts.
  const amountCents = Math.round(netProfit * 100 * rate);
  if (amountCents <= 0) return { note: 'commission rounds to 0 cents' };
  return {
    interval, rate, netProfit, amountCents,
  };
}

// One transfer per connected account, however many subscriptions or channels lead to it.
export function groupByAccount(rows: AffiliatePayoutRow[]): AffiliatePayoutGroup[] {
  const groups = new Map<string, AffiliatePayoutGroup>();
  rows.forEach((row) => {
    const key = row.stripeConnectAccountId as string;
    const group = groups.get(key) || {
      stripeConnectAccountId: key,
      channel: row.channel,
      accountName: row.accountName || '',
      amountCents: 0,
      rows: [],
    };
    group.rows.push(row as PayableAffiliatePayoutRow);
    group.amountCents += row.amountCents as number;
    groups.set(key, group);
  });
  return [...groups.values()];
}

// Same key as the manual payout script, so Stripe also dedupes a batch run by both.
// A refused attempt moves on to a new key,
// because Stripe replays the stored refusal for the old one.
export function getGroupIdempotencyKey(group: AffiliatePayoutGroup): string {
  const ids = group.rows.map((row) => row.subscriptionId).sort().join(',');
  const hash = createHash('sha256').update(ids).digest('hex').slice(0, 16);
  const rejectedAttempts = Math.max(...group.rows.map((row) => row.rejectedAttempts || 0));
  const retrySuffix = rejectedAttempts ? `-retry${rejectedAttempts}` : '';
  return `affiliate-payout-${group.stripeConnectAccountId}-${hash}${retrySuffix}`;
}

// Starts with the manual script's scan columns in the same order, so the two files can be diffed.
const AFFILIATE_PAYOUT_CSV_COLUMNS = [
  'airtableRecordId',
  'subscriptionId',
  'channel',
  'resolvedBy',
  'likerId',
  'wallet',
  'stripeConnectAccountId',
  'invoiceId',
  'subscribedAt',
  'invoicePaidAt',
  'interval',
  'periodStart',
  'periodEnd',
  'currency',
  'price',
  'balanceTxAmount',
  'stripeFee',
  'netProfit',
  'exchangeRate',
  'rate',
  'amountCents',
  'accountName',
  'capability',
  'status',
  'note',
  'transferId',
  'outcome',
  'pendingCents',
] as const;

/**
 * `amountCents` is filled only on paid rows, so the column sums to the run's total;
 * commission still owed is in `pendingCents`.
 */
export function formatAffiliatePayoutCSV(rows: AffiliatePayoutRow[]): string {
  const items = rows.map((row) => {
    const cells: Record<string, unknown> = {
      ...row,
      amountCents: row.outcome === 'paid' ? row.amountCents : undefined,
      pendingCents: row.outcome === 'pending' ? row.amountCents : undefined,
    };
    return Object.fromEntries(AFFILIATE_PAYOUT_CSV_COLUMNS.map((column) => [
      column, String(cells[column] ?? ''),
    ])) as Record<typeof AFFILIATE_PAYOUT_CSV_COLUMNS[number], string>;
  });
  return buildCSV([...AFFILIATE_PAYOUT_CSV_COLUMNS], items);
}
