/* eslint-disable no-await-in-loop, no-restricted-syntax, import/prefer-default-export */
import type { DocumentSnapshot } from '@google-cloud/firestore';
import {
  FieldValue, Timestamp, configCollection, db, likeNFTBookUserCollection, userCollection,
} from '../../firebase';
import {
  fetchAirtableAffiliateSubscriptions,
  fetchAirtableSubscriptionPayments,
  updateAirtableAffiliatePayoutTx,
} from '../../airtable';
import type { AirtableAffiliateSubscription, AirtableSubscriptionPayment } from '../../airtable';
import { EVM_ADDRESS_REGEX } from '../../evm';
import { sendPlusAffiliatePayoutSlackReport } from '../../slack';
import { getStripeClient, getStripeTransferCapabilities } from '../../stripe';
import { ValidationError } from '../../ValidationError';
import { SUBSCRIPTION_AFFILIATE_PAYOUTS_COLLECTION } from '../likernft/book/user';
import type { NFTBookUserData } from '../../../types/book';
import type { UserData } from '../../../types/user';
import {
  AFFILIATE_PAYOUT_CURRENCY,
  formatAffiliatePayoutCSV,
  getGroupIdempotencyKey,
  getPreviousMonthPeriodId,
  groupByAccount,
  pickPayableInvoice,
  priceInvoice,
} from './affiliatePayout';
import type {
  AffiliatePayoutFix,
  AffiliatePayoutGroup,
  AffiliatePayoutOutcome,
  AffiliatePayoutRow,
  PayableAffiliatePayoutRow,
  PlusAffiliatePayoutReport,
} from './affiliatePayout';

// One doc per subscription, whatever wallet it pays,
// so an attribution change cannot open a second claim.
// `pending` is owed, `processing` is claimed by a transfer not recorded yet, `paid` is final.
// Kept out of the per-wallet payouts ledger, which the publisher report reads as paid only.
const getClaimsCollection = () => configCollection.doc('plusAffiliatePayout').collection('claims');

// First-party channel, never paid.
const EXCLUDED_CHANNELS = ['liker_land'];

// Stripe caps a metadata value at 500 characters; the full list is in Firestore.
const MAX_SUBSCRIPTION_IDS_LENGTH = 480;

// Errors that prove Stripe created nothing. Anything else, such as a timeout or a 5xx,
// may hide a transfer that went through.
// That includes a 429: the SDK retries by itself, so it may follow a timed-out attempt that paid.
const STRIPE_REJECTED_ERROR_TYPES = [
  'StripeInvalidRequestError',
  'StripeAuthenticationError',
  'StripePermissionError',
];

interface Destination {
  resolvedBy?: string;
  likerId?: string;
  // Known as soon as the affiliate is identified, even when they cannot be paid yet.
  wallet?: string;
  stripeConnectAccountId?: string;
  accountName?: string;
  capability?: string;
  isPayable: boolean;
  note: string;
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const getPayoutRef = ({ wallet, subscriptionId }: PayableAffiliatePayoutRow) => (
  likeNFTBookUserCollection.doc(wallet)
    .collection(SUBSCRIPTION_AFFILIATE_PAYOUTS_COLLECTION)
    .doc(subscriptionId)
);

// Queries the `handle` field rather than using resolveUserDocByHandle,
// so a renamed channel resolves, or is refused as ambiguous, as in the manual payout script.
async function resolveChannelUser(
  handle: string,
): Promise<{ userDoc: DocumentSnapshot<UserData>; resolvedBy: string } | { note: string }> {
  const lowered = handle.toLowerCase();
  for (const id of new Set([handle, lowered])) {
    const userDoc = await userCollection.doc(id).get();
    if (userDoc.exists) return { userDoc, resolvedBy: 'likerId' };
  }
  const { docs } = await userCollection.where('handle', '==', lowered).limit(2).get();
  if (docs.length === 1) return { userDoc: docs[0], resolvedBy: 'handle' };
  if (!docs.length) return { note: `no user with id or handle "${lowered}"` };
  return { note: `ambiguous: users [${docs.map((d) => d.id).join(' ')}] share handle "${lowered}"` };
}

async function resolveBookUser(channel: string): Promise<{
  resolvedBy: string; likerId?: string; wallet: string; bookUser?: NFTBookUserData;
} | { note: string }> {
  if (channel.startsWith('@')) {
    const user = await resolveChannelUser(channel.slice(1));
    if ('note' in user) return user;
    const likerId = user.userDoc.id;
    const wallet = user.userDoc.data()?.evmWallet;
    if (!wallet) return { note: `user ${likerId} has no evmWallet` };
    const bookUserDoc = await likeNFTBookUserCollection.doc(wallet).get();
    return {
      resolvedBy: user.resolvedBy, likerId, wallet, bookUser: bookUserDoc.data(),
    };
  }

  // Legacy Cosmos-keyed docs can share the channel with the live EVM-keyed one;
  // read them all, since a capped result could hide a second EVM match.
  const { docs } = await likeNFTBookUserCollection.where('fromString', '==', channel).get();
  if (!docs.length) return { note: `no book user with fromString "${channel}"` };
  const evmDocs = docs.filter((d) => EVM_ADDRESS_REGEX.test(d.id));
  if (docs.length > 1 && evmDocs.length !== 1) {
    return {
      note: `ambiguous: ${docs.length} book users with fromString "${channel}", ${evmDocs.length} of them EVM-keyed [${docs.map((d) => d.id).join(' ')}]`,
    };
  }
  const [bookUserDoc] = docs.length === 1 ? docs : evmDocs;
  return {
    resolvedBy: docs.length === 1 ? 'fromString' : 'fromString+evm',
    wallet: bookUserDoc.id,
    bookUser: bookUserDoc.data(),
  };
}

async function describeStripeAccount(stripeConnectAccountId: string) {
  try {
    const account = await getStripeClient().accounts.retrieve(stripeConnectAccountId);
    const capabilities = getStripeTransferCapabilities(account);
    const active = capabilities.find(({ status }) => status === 'active');
    return {
      accountName: account.business_profile?.name
        || account.settings?.dashboard?.display_name
        || stripeConnectAccountId,
      capability: active
        ? `${active.name}=active`
        : capabilities.map(({ name, status }) => `${name}=${status || 'not requested'}`).join('; '),
      isPayable: !!active,
    };
  } catch (err) {
    return { accountName: '', capability: `retrieve failed: ${getErrorMessage(err)}`, isPayable: false };
  }
}

async function resolveDestination(channel: string): Promise<Destination> {
  const resolved = await resolveBookUser(channel);
  if ('note' in resolved) return { isPayable: false, note: resolved.note };
  const { bookUser, ...identity } = resolved;
  if (!bookUser?.stripeConnectAccountId) {
    return { ...identity, isPayable: false, note: 'affiliate has not set up Stripe Connect' };
  }
  const { stripeConnectAccountId, isStripeConnectReady } = bookUser;
  const account = await describeStripeAccount(stripeConnectAccountId);
  // Stripe's live capability decides; our own flag can lag behind it.
  const notes = [
    isStripeConnectReady === false ? 'isStripeConnectReady=false' : '',
    account.isPayable ? '' : 'no active transfer capability',
  ];
  return {
    ...identity,
    stripeConnectAccountId,
    ...account,
    note: notes.filter(Boolean).join('; '),
  };
}

const toUnplannedRow = (subscription: AirtableAffiliateSubscription): AffiliatePayoutRow => ({
  airtableRecordId: subscription.recordId,
  subscriptionId: subscription.subscriptionId,
  channel: subscription.channel,
  subscribedAt: subscription.subscribedAt,
  status: subscription.status,
  note: '',
  outcome: 'blocked',
});

async function planRow(
  subscription: AirtableAffiliateSubscription,
  paymentsById: Map<string, AirtableSubscriptionPayment>,
  getDestination: (channel: string) => Promise<Destination>,
): Promise<AffiliatePayoutRow> {
  const { channel, paymentRecordIds } = subscription;
  const row = toUnplannedRow(subscription);
  if (!row.subscriptionId) return { ...row, note: 'missing Subscription ID' };

  const payments = paymentRecordIds.flatMap((id) => paymentsById.get(id) || []);
  if (payments.length < paymentRecordIds.length) {
    return {
      ...row,
      note: `${paymentRecordIds.length - payments.length} linked Subscription Payments record(s) not found - cannot tell which is first`,
      needsFix: true,
    };
  }
  const picked = await pickPayableInvoice(
    payments,
    () => getStripeClient().invoices.list({
      subscription: row.subscriptionId, status: 'paid', limit: 100,
    }),
  );
  if ('note' in picked) return { ...row, ...picked };

  const { payment } = picked;
  Object.assign(row, {
    invoiceId: payment['Invoice ID'],
    invoicePaidAt: payment.Date,
    interval: payment['Period Interval'],
    periodStart: payment['Period Start Date'],
    periodEnd: payment['Period End Date'],
    currency: payment.Currency,
    price: payment.Price,
    balanceTxAmount: payment['Balance Tx Amount'],
    stripeFee: payment['Stripe Fee'],
    exchangeRate: payment['Balance Tx Exchange Rate'],
  });

  const priced = priceInvoice(payment);
  if ('note' in priced) return { ...row, ...priced };
  row.netProfit = priced.netProfit.toFixed(2);
  row.rate = priced.rate;

  const { isPayable, ...destination } = await getDestination(channel);
  Object.assign(row, destination);
  if (!row.wallet) return row;
  return { ...row, amountCents: priced.amountCents, outcome: isPayable ? 'paid' : 'pending' };
}

/**
 * Marks payouts as owed (`pending`) or as claimed by a transfer about to be made (`processing`).
 * Writes nothing and returns false when any of them is already paid or claimed,
 * which is what stops two concurrent runs from both paying a subscription.
 */
function saveClaims(
  rows: PayableAffiliatePayoutRow[],
  { periodId, transferGroup }: { periodId: string; transferGroup?: string },
): Promise<boolean> {
  return db.runTransaction(async (t) => {
    const entries = await Promise.all(rows.map(async (row) => {
      const claimRef = getClaimsCollection().doc(row.subscriptionId);
      const [payoutDoc, claimDoc] = await Promise.all([t.get(getPayoutRef(row)), t.get(claimRef)]);
      const isTaken = payoutDoc.exists || ['processing', 'paid'].includes(claimDoc.data()?.status);
      return { row, claimRef, isTaken };
    }));
    if (entries.some(({ isTaken }) => isTaken)) return false;
    entries.forEach(({ row, claimRef }) => t.set(claimRef, {
      wallet: row.wallet,
      subscriptionId: row.subscriptionId,
      channel: row.channel,
      payoutCents: row.amountCents,
      currency: AFFILIATE_PAYOUT_CURRENCY,
      periodId,
      status: transferGroup ? 'processing' : 'pending',
      reason: row.note,
      ...(transferGroup ? { transferGroup } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true }));
    return true;
  });
}

async function releaseClaims(rows: PayableAffiliatePayoutRow[], reason: string) {
  const batch = db.batch();
  rows.forEach((row) => batch.set(getClaimsCollection().doc(row.subscriptionId), {
    status: 'pending',
    reason,
    rejectedAttempts: FieldValue.increment(1),
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true }));
  await batch.commit();
}

const toCents = (dollars?: number) => Math.round(Number(dollars || 0) * 100);

// Closes the claim in the same commit as the record, so a failure leaves it `processing`.
async function recordPayout(row: PayableAffiliatePayoutRow, transferId: string) {
  const payoutRef = getPayoutRef(row);
  const subscribedAt = new Date(row.subscribedAt);
  const batch = db.batch();
  batch.create(payoutRef, {
    wallet: row.wallet,
    transferId,
    subscriptionId: row.subscriptionId,
    interval: row.interval,
    commissionRate: row.rate,
    balanceTxCents: toCents(row.balanceTxAmount),
    feeCents: toCents(row.stripeFee),
    payoutCents: row.amountCents,
    currency: AFFILIATE_PAYOUT_CURRENCY,
    payoutAt: FieldValue.serverTimestamp(),
    // Omitted when absent, never null: the report schema rejects null.
    ...(row.invoiceId ? { invoiceId: row.invoiceId } : {}),
    ...(Number.isNaN(subscribedAt.getTime())
      ? {} : { subscribedAt: Timestamp.fromDate(subscribedAt) }),
  });
  batch.set(getClaimsCollection().doc(row.subscriptionId), {
    status: 'paid', transferId, updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  try {
    await batch.commit();
  } catch (err) {
    // A commit retried by the SDK can collide with its own first attempt.
    const existing = await payoutRef.get();
    if (existing.data()?.transferId !== transferId) throw err;
  }
}

/** Pays one account and returns its rows with how each resolved. Never throws. */
async function settleGroup(
  group: AffiliatePayoutGroup,
  periodId: string,
  needsFix: AffiliatePayoutFix[],
): Promise<AffiliatePayoutRow[]> {
  const idempotencyKey = getGroupIdempotencyKey(group);
  const resolveAll = (outcome: AffiliatePayoutOutcome, note: string) => {
    // eslint-disable-next-line no-console
    console.error(`Plus affiliate payout ${idempotencyKey} ${outcome}: ${note}`);
    return group.rows.map((row) => ({ ...row, outcome, note }));
  };

  try {
    const isClaimed = await saveClaims(
      group.rows,
      { periodId, transferGroup: idempotencyKey },
    );
    if (!isClaimed) return resolveAll('blocked', 'already paid or claimed by another run');
  } catch (err) {
    return resolveAll('blocked', `could not claim before transfer: ${getErrorMessage(err)}`);
  }

  let transferId: string;
  try {
    // Same parameters as the manual payout script,
    // or Stripe would reject the shared idempotency key instead of deduping.
    const transfer = await getStripeClient().transfers.create({
      amount: group.amountCents,
      currency: AFFILIATE_PAYOUT_CURRENCY,
      destination: group.stripeConnectAccountId,
      transfer_group: idempotencyKey,
      description: `Subscription affiliate commission (${periodId})`,
      metadata: {
        type: 'affiliateCommission',
        source: '3ook-com-subscriptions-affiliate-payout',
        channel: group.channel,
        subscriptionCount: String(group.rows.length),
        subscriptionIds: group.rows.map((row) => row.subscriptionId).join(',')
          .slice(0, MAX_SUBSCRIPTION_IDS_LENGTH),
      },
    }, { idempotencyKey });
    transferId = transfer.id;
  } catch (err) {
    const message = getErrorMessage(err);
    if (!STRIPE_REJECTED_ERROR_TYPES.includes((err as { type?: string }).type || '')) {
      return resolveAll(
        'unresolved',
        `transfer result unknown, look up transfer_group ${idempotencyKey} in Stripe: ${message}`,
      );
    }
    const note = `transfer rejected: ${message}`;
    try {
      await releaseClaims(group.rows, note);
    } catch (releaseErr) {
      return resolveAll('unresolved', `${note}; claim not released: ${getErrorMessage(releaseErr)}`);
    }
    return resolveAll('pending', note);
  }

  // The money has moved: from here a failure is reported, and the transfer is never retried.
  for (const row of group.rows) {
    const writes = [
      { name: 'Firestore payout record', run: () => recordPayout(row, transferId) },
      { name: 'Airtable Affiliate Payout Tx', run: () => updateAirtableAffiliatePayoutTx(row.airtableRecordId, transferId) },
    ];
    for (const { name, run } of writes) {
      try {
        await run();
      } catch (err) {
        const reason = `transferred, but ${name} not written: ${getErrorMessage(err)}`;
        // eslint-disable-next-line no-console
        console.error(`Plus affiliate payout ${row.subscriptionId} (${transferId}): ${reason}`);
        needsFix.push({ subscriptionId: row.subscriptionId, transferId, reason });
      }
    }
  }
  return group.rows.map((row) => ({ ...row, transferId }));
}

// Reads every wallet's payouts,
// so a subscription stays paid even if its affiliate's wallet changes.
async function loadLedgers() {
  const [payoutSnap, claimSnap] = await Promise.all([
    db.collectionGroup(SUBSCRIPTION_AFFILIATE_PAYOUTS_COLLECTION).get(),
    getClaimsCollection().get(),
  ]);
  const paidDocs = [
    ...claimSnap.docs.filter((doc) => doc.data().status === 'paid'),
    ...payoutSnap.docs,
  ];
  return {
    transferIdBySubscription: new Map<string, string>(
      paidDocs.map((doc) => [doc.id, String(doc.data().transferId || '')]),
    ),
    claimBySubscription: new Map(claimSnap.docs.map((doc) => [doc.id, doc.data()])),
  };
}

/** Reads everything and decides each unpaid subscription's outcome, without writing. */
async function planPayouts(): Promise<{
  rows: AffiliatePayoutRow[]; needsFix: AffiliatePayoutFix[];
}> {
  const [subscriptions, { transferIdBySubscription, claimBySubscription }] = await Promise.all([
    fetchAirtableAffiliateSubscriptions(),
    loadLedgers(),
  ]);
  // Two rows for one subscription can disagree on whom to pay, so nothing is paid until fixed.
  const subscriptionIds = subscriptions.map((s) => s.subscriptionId).filter(Boolean);
  const duplicateIds = subscriptionIds.filter((id, index) => subscriptionIds.indexOf(id) !== index);
  if (duplicateIds.length) {
    throw new ValidationError('AFFILIATE_PAYOUT_DUPLICATE_SUBSCRIPTION', 409, { subscriptionIds: duplicateIds });
  }

  const candidates = subscriptions.filter(({ payoutTx, channel }) => (
    !payoutTx && channel && !EXCLUDED_CHANNELS.includes(channel)
  ));
  const paymentsById = await fetchAirtableSubscriptionPayments(
    [...new Set(candidates.flatMap((s) => s.paymentRecordIds))],
  );

  const destinations = new Map<string, Promise<Destination>>();
  const getDestination = (channel: string) => {
    const destination = destinations.get(channel) || resolveDestination(channel);
    destinations.set(channel, destination);
    return destination;
  };

  const needsFix: AffiliatePayoutFix[] = [];
  const rows: AffiliatePayoutRow[] = [];
  for (const subscription of candidates) {
    const { subscriptionId } = subscription;
    const claim = claimBySubscription.get(subscriptionId);
    const isPaid = transferIdBySubscription.has(subscriptionId);
    // Paid or claimed ones are never priced again, whatever the rules say now.
    const row = isPaid || claim?.status === 'processing'
      ? toUnplannedRow(subscription)
      : await planRow(subscription, paymentsById, getDestination);
    if (isPaid) {
      row.outcome = 'settled';
      row.transferId = transferIdBySubscription.get(subscriptionId);
      row.note = 'already has a payout record';
      needsFix.push({
        subscriptionId,
        transferId: row.transferId,
        reason: 'paid earlier, but Airtable Affiliate Payout Tx is empty',
      });
    } else if (claim?.status === 'processing') {
      row.outcome = 'unresolved';
      row.note = `earlier transfer result unknown, look up transfer_group ${claim.transferGroup} in Stripe`;
    } else if (claim?.rejectedAttempts) {
      row.rejectedAttempts = claim.rejectedAttempts;
    }
    if (row.outcome === 'blocked' && row.needsFix) {
      needsFix.push({ subscriptionId, reason: row.note });
    }
    rows.push(row);
  }

  // Owed or claimed payouts the view no longer offers would otherwise go unnoticed.
  const candidateIds = new Set(candidates.map((s) => s.subscriptionId));
  const paidInAirtableIds = new Set(
    subscriptions.filter((s) => s.payoutTx).map((s) => s.subscriptionId),
  );
  claimBySubscription.forEach((claim, subscriptionId) => {
    if (transferIdBySubscription.has(subscriptionId) || candidateIds.has(subscriptionId)) return;
    if (claim.status === 'processing') {
      needsFix.push({
        subscriptionId,
        reason: `claimed by transfer_group ${claim.transferGroup}, but no Firestore payout record`,
      });
    } else if (!paidInAirtableIds.has(subscriptionId)) {
      needsFix.push({
        subscriptionId,
        reason: 'pending payout is no longer payable from the Affiliate view',
      });
    }
  });
  return { rows, needsFix };
}

async function recordOwedPayouts(rows: PayableAffiliatePayoutRow[], periodId: string) {
  const rowsByWallet = new Map<string, PayableAffiliatePayoutRow[]>();
  rows.forEach((row) => {
    rowsByWallet.set(row.wallet, [...(rowsByWallet.get(row.wallet) || []), row]);
  });
  for (const [wallet, walletRows] of rowsByWallet) {
    // Only bookkeeping: the next run plans these again from the view whether or not this lands.
    await saveClaims(walletRows, { periodId }).catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`Plus affiliate payout pending record failed for ${wallet}:`, err);
    });
  }
}

/**
 * Pays affiliate commission for the subscriptions in Airtable's Affiliate view,
 * one Stripe transfer per connected account, then reports to Slack.
 * Every unpaid subscription is planned afresh on each run,
 * so one left `pending` is paid by the first run after its affiliate can receive transfers.
 * `periodId` only labels the batch; it does not filter invoices.
 * `dryRun` returns the same plan without transferring, writing or posting anything.
 *
 * An `unresolved` subscription is never retried until a person checks Stripe:
 * if the transfer exists, set `Affiliate Payout Tx` and add the payout record;
 * if not, delete its `claims` doc and it is paid by the next run.
 */
export async function settlePlusAffiliatePayouts({
  periodId = getPreviousMonthPeriodId(),
  dryRun,
}: {
  periodId?: string;
  dryRun: boolean;
}): Promise<PlusAffiliatePayoutReport & { isReported: boolean }> {
  const { rows: plannedRows, needsFix } = await planPayouts();

  const transfers: PlusAffiliatePayoutReport['transfers'] = [];
  const settledRows = new Map<string, AffiliatePayoutRow>();
  for (const { rows: groupRows, ...transfer } of groupByAccount(
    plannedRows.filter((row) => row.outcome === 'paid'),
  )) {
    const settled = dryRun
      ? groupRows
      : await settleGroup({ ...transfer, rows: groupRows }, periodId, needsFix);
    settled.forEach((row) => settledRows.set(row.airtableRecordId, row));
    const [{ outcome, transferId }] = settled;
    if (outcome === 'paid') {
      transfers.push({
        ...transfer,
        subscriptionIds: groupRows.map((row) => row.subscriptionId),
        ...(transferId ? { transferId } : {}),
      });
    }
  }
  if (!dryRun) {
    await recordOwedPayouts(
      plannedRows.filter((row) => row.outcome === 'pending') as PayableAffiliatePayoutRow[],
      periodId,
    );
  }

  const rows = plannedRows.map((row) => settledRows.get(row.airtableRecordId) || row);
  const withOutcome = (outcome: AffiliatePayoutOutcome) => (
    rows.filter((row) => row.outcome === outcome)
  );
  const sumCents = (items: AffiliatePayoutRow[]) => (
    items.reduce((total, { amountCents = 0 }) => total + amountCents, 0)
  );
  const paidRows = withOutcome('paid');
  const pendingRows = withOutcome('pending');
  const unresolvedRows = withOutcome('unresolved');
  const report = {
    dryRun,
    periodId,
    currency: AFFILIATE_PAYOUT_CURRENCY,
    paidCents: sumCents(paidRows),
    pendingCents: sumCents(pendingRows),
    paidCount: paidRows.length,
    pendingCount: pendingRows.length,
    settledCount: withOutcome('settled').length,
    blockedCount: withOutcome('blocked').length,
    unresolvedCount: unresolvedRows.length,
    transfers,
    rows,
    needsFix: [
      ...needsFix,
      ...unresolvedRows.map(({ subscriptionId, note }) => ({ subscriptionId, reason: note })),
    ],
  };
  const isReported = !dryRun
    && await sendPlusAffiliatePayoutSlackReport(report, formatAffiliatePayoutCSV(paidRows));
  return { ...report, isReported };
}
