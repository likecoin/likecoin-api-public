import { createHash } from 'crypto';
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
  // Blocked by Airtable data that a person has to complete.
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
function hasNetProfit(payment: AirtableSubscriptionPayment): boolean {
  return (
    payment['Balance Tx Amount'] !== undefined
    && payment['Stripe Fee'] !== undefined
    && Object.values(getNetProfit(payment)).every(Number.isFinite)
  );
}

function isUnpaidInvoice(payment: AirtableSubscriptionPayment): boolean {
  if (payment['Is Trial']) return true;
  return hasNetProfit(payment) ? getNetProfit(payment).netProfit <= 0 : payment.Price === 0;
}

const getInvoiceId = (payment: AirtableSubscriptionPayment) => payment['Invoice ID'] || '(no id)';

const needsFix = (note: string) => ({ note, needsFix: true as const });

const toTime = (date?: string) => new Date(date || '').getTime();

/**
 * The first invoice the subscriber actually paid for, the only one that earns commission.
 * Skips the trial invoice and any period zeroed by a 100%-off coupon,
 * which looks like an ordinary invoice but nets 0.
 * `Date` is when Airtable got the row, so it only orders invoices of the same period;
 * when the first one or its net cannot be told for sure, a person has to fix the data.
 */
export function pickPayableInvoice(
  payments: AirtableSubscriptionPayment[],
): { payment: AirtableSubscriptionPayment } | { note: string; needsFix?: true } {
  if (!payments.length) return { note: 'no linked Subscription Payments found' };
  const paid = payments.filter((p) => !isUnpaidInvoice(p));
  if (!paid.length) {
    const trialCount = payments.filter((p) => p['Is Trial']).length;
    return {
      note: `no paid invoice yet (${payments.length} invoice(s): ${trialCount} trial, ${payments.length - trialCount} zero-value)`,
    };
  }

  const undated = paid.find((p) => Number.isNaN(toTime(p['Period Start Date'])));
  if (undated) {
    return needsFix(`invoice ${getInvoiceId(undated)} has no Period Start Date - cannot tell which is first`);
  }
  const firstStart = Math.min(...paid.map((p) => toTime(p['Period Start Date'])));
  const [first, second] = paid
    .filter((p) => toTime(p['Period Start Date']) === firstStart)
    // An undated row sorts first, so it is the one compared below.
    .sort((a, b) => (toTime(a.Date) || 0) - (toTime(b.Date) || 0));
  if (second && !(toTime(first.Date) < toTime(second.Date))) {
    return needsFix(`invoices ${getInvoiceId(first)} and ${getInvoiceId(second)} start together with no Date order - cannot tell which is first`);
  }
  if (!hasNetProfit(first)) {
    return needsFix(`first paid invoice ${getInvoiceId(first)} has no Balance Tx Amount, Stripe Fee or Net Profit`);
  }
  return { payment: first };
}

export function priceInvoice(
  payment: AirtableSubscriptionPayment,
): { interval: AffiliatePayoutInterval; rate: number; netProfit: number; amountCents: number }
  | { note: string } {
  const interval = payment['Period Interval'];
  if (interval !== 'month' && interval !== 'year') {
    return { note: `unsupported Period Interval "${interval || '(empty)'}" - cannot pick a rate` };
  }
  const { rate, minDays, maxDays } = INTERVAL_RULES[interval];

  // Catches the Airtable formula changing under us.
  const { balanceTxAmount, stripeFee, netProfit } = getNetProfit(payment);
  if (Math.abs(netProfit - (balanceTxAmount - stripeFee)) > 0.01) {
    return {
      note: `Net Profit ${netProfit} != Balance Tx Amount ${balanceTxAmount} - Stripe Fee ${stripeFee}`,
    };
  }

  const periodMs = toTime(payment['Period End Date']) - toTime(payment['Period Start Date']);
  const periodDays = periodMs / ONE_DAY_IN_MS;
  if (Number.isNaN(periodDays) || periodDays < minDays || periodDays > maxDays) {
    return {
      note: `invoice period is ${Number.isNaN(periodDays) ? 'unparseable' : `${periodDays.toFixed(1)}d`}, `
        + `not a full ${interval} (${minDays}-${maxDays}d) - looks prorated/partial`,
    };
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
