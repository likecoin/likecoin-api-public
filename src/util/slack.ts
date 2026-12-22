/* eslint-disable no-await-in-loop, no-restricted-syntax */
import axios from 'axios';

import { getBook3NFTClassPageURL } from './liker-land';
import {
  getAuthorNameFromMetadata,
  getLocalizedTextWithFallback,
  getNFTBookStoreClassPageURL,
  getNFTBookStoreSendPageURL,
  getPublisherNameFromMetadata,
} from './api/likernft/book';
import {
  BOOK3_HOSTNAME,
  IS_TESTNET,
  NFT_BOOK_TEXT_DEFAULT_LOCALE,
} from '../constant';
import {
  NFT_BOOK_LISTING_HELD_MENTION_SLACK_USER_IDS,
  NFT_BOOK_LISTING_NOTIFICATION_CHANNEL_ID,
  NFT_BOOK_SALES_NOTIFICATION_CHANNEL_ID,
  NFT_BOOK_SALES_NOTIFICATION_WEBHOOK,
  NFT_BOOK_SALES_INVALID_CHANNEL_ID_NOTIFICATION_WEBHOOK,
  NFT_BOOK_SALES_OUT_OF_STOCK_NOTIFICATION_WEBHOOK,
  NFT_BOOK_SALES_TRANSFER_FAILED_NOTIFICATION_WEBHOOK,
  PLUS_AFFILIATE_PAYOUT_NOTIFICATION_CHANNEL_ID,
  PLUS_SUBSCRIPTION_NOTIFICATION_WEBHOOK,
  PUBLISHING_SLACK_BOT_TOKEN,
  PUBLISHING_SLACK_SIGNING_SECRET,
} from '../../config/config';
import { Timestamp } from './firebase';
import { isNFTBookPriceTippingEnabled } from './ValidationHelper';
import {
  FORCE_PING_REVIEW_ACTIONS,
  type BookComplianceReviewOutcome,
} from './api/likernft/book/complianceReview';
import {
  BOOK_LIST_FLAGS,
  describeBookListQuery,
  matchesBookListFlag,
  type AdminBookListItem,
  type BookListFlag,
  type BookListQuery,
  type BookListResult,
} from './api/likernft/book/adminList';
import type { AdminBookInfo } from './api/likernft/book/adminInfo';
import { getBookTimestampMillis } from './api/likernft/book/cms';
import type { BookTippingResult } from './api/likernft/book/tipping';
import type {
  AffiliatePayoutOutcome,
  AffiliatePayoutRow,
  PlusAffiliatePayoutReport,
} from './api/plus/affiliatePayout';
import type { PlusAffiliateListEntry } from './api/plus/slack';
import type { CommissionType, NFTBookPrice } from '../types/book';
import type { LikerPlusProvider } from '../types/user';

// RevenueCat has no per-customer URL without a project id, so link to the
// dashboard and search there for the transaction id shown in the message.
const REVENUECAT_DASHBOARD_URL = 'https://app.revenuecat.com/';

// Sale notifications are awaited ahead of buyer emails that webhook retries would skip,
// so a stalled Slack request must not hold them up.
const SLACK_WEBHOOK_TIMEOUT_MS = 5000;

const SLACK_REPORT_TIMEOUT_MS = 10000;

// Slack truncates message text past 40,000 characters and advises staying under 4,000.
const SLACK_REPORT_TEXT_LIMIT = 3500;

function getStripeDashboardURL(path: string) {
  return `https://dashboard.stripe.com${IS_TESTNET ? '/test' : ''}${path}`;
}

// A fully discounted checkout has no payment intent, so search for the fallback ID instead.
export function getStripePaymentDashboardURL(
  paymentIntentId: string | null | undefined,
  fallbackQuery: string,
) {
  return getStripeDashboardURL(paymentIntentId ? `/payments/${paymentIntentId}` : `/search?query=${fallbackQuery}`);
}

// Slack parses mrkdwn in message text, so `<!channel>`-style sequences in
// AI output derived from user metadata could ping the channel or spoof a link.
// Escaping the three reserved characters keeps the text readable but inert.
export function escapeSlackText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Listing notifications need both the bot token and the channel
const IS_LISTING_NOTIFICATION_ENABLED = !!(
  PUBLISHING_SLACK_BOT_TOKEN && NFT_BOOK_LISTING_NOTIFICATION_CHANNEL_ID
);

// Slack answers HTTP 200 even on failure, so check `ok` and throw.
async function callSlackBotAPI(
  method: string,
  body: Record<string, unknown> | URLSearchParams,
  timeout: number,
) {
  let data;
  try {
    ({ data } = await axios.post(`https://slack.com/api/${method}`, body, {
      headers: { Authorization: `Bearer ${PUBLISHING_SLACK_BOT_TOKEN}` },
      timeout,
    }));
  } catch (err) {
    // Axios errors carry the request config, so rethrow without the token header
    const { code, response } = err as { code?: string; response?: { status?: number } };
    throw new Error(`Slack ${method} request failed: ${response?.status || code || 'unknown'}`);
  }
  if (!data?.ok) throw new Error(`Slack ${method} failed: ${data?.error}`);
  return data;
}

// Callers await this before replying to slash commands, which Slack cuts off at 3s.
async function postSlackBotMessage({
  channel,
  text,
  blocks,
  threadTs,
}: {
  channel: string;
  text: string;
  blocks?: unknown[];
  threadTs?: string;
}): Promise<string> {
  const data = await callSlackBotAPI('chat.postMessage', {
    channel,
    text,
    blocks,
    thread_ts: threadTs,
    unfurl_links: false,
    unfurl_media: false,
  }, 2500);
  return data.ts;
}

// The upload URL is single-use and pre-signed, so the content request carries no token
async function uploadSlackThreadFile({
  channel, threadTs, filename, content,
}: {
  channel: string; threadTs: string; filename: string; content: string;
}) {
  const body = Buffer.from(content);
  const { upload_url: uploadUrl, file_id: id } = await callSlackBotAPI(
    'files.getUploadURLExternal',
    new URLSearchParams({ filename, length: String(body.length) }),
    SLACK_REPORT_TIMEOUT_MS,
  );
  try {
    await axios.post(uploadUrl, body, {
      headers: { 'Content-Type': 'application/octet-stream' },
      timeout: SLACK_REPORT_TIMEOUT_MS,
    });
  } catch (err) {
    const { code, response } = err as { code?: string; response?: { status?: number } };
    throw new Error(`Slack file upload failed: ${response?.status || code || 'unknown'}`);
  }
  await callSlackBotAPI('files.completeUploadExternal', {
    files: [{ id, title: filename }],
    channel_id: channel,
    thread_ts: threadTs,
  }, SLACK_REPORT_TIMEOUT_MS);
}

// response_url embeds its own token, so failures are rethrown without the request config
export async function postSlackResponseUrl(responseUrl: string, body: Record<string, unknown>) {
  try {
    await axios.post(responseUrl, body, { timeout: 2500 });
  } catch (err) {
    const { code, response } = err as { code?: string; response?: { status?: number } };
    throw new Error(`Slack response_url request failed: ${response?.status || code || 'unknown'}`);
  }
}

export const LISTING_REVIEW_BLOCK_ID = 'listing_review';
export const LISTING_REVIEW_ACTIONS = ['approve_with_ads', 'approve_no_ads', 'approve_hidden', 'reject'];

const LISTING_REVIEW_BUTTON_LABELS: Record<string, string> = {
  approve_with_ads: 'Approve with ads',
  approve_no_ads: 'Approve (no ads)',
  approve_hidden: 'Approve hidden',
  reject: 'Reject',
};

const LISTING_REVIEW_PROMPT = 'Review this listing';

function getListingReviewBlocks(classId: string) {
  return [
    { type: 'section', text: { type: 'mrkdwn', text: LISTING_REVIEW_PROMPT } },
    {
      type: 'actions',
      block_id: LISTING_REVIEW_BLOCK_ID,
      elements: LISTING_REVIEW_ACTIONS.map((action) => ({
        type: 'button',
        action_id: `${LISTING_REVIEW_BLOCK_ID}_${action}`,
        text: { type: 'plain_text', text: LISTING_REVIEW_BUTTON_LABELS[action] },
        value: JSON.stringify({ classId, action }),
        ...(action === 'approve_with_ads' && { style: 'primary' }),
        ...(action === 'reject' && {
          style: 'danger',
          confirm: {
            title: { type: 'plain_text', text: 'Reject listing?' },
            text: { type: 'plain_text', text: 'The book will be hidden and taken off sale.' },
            confirm: { type: 'plain_text', text: 'Reject' },
            deny: { type: 'plain_text', text: 'Cancel' },
          },
        }),
      })),
    },
  ];
}

// Swaps the review buttons for who did what and when, so nobody presses them twice
export function getReviewedListingBlocks(
  blocks: { 'block_id'?: string }[],
  {
    userId,
    action,
    reviewedAt,
    isDone = true,
  }: { userId: string; action: string; reviewedAt: Date; isDone?: boolean },
) {
  const seconds = Math.floor(reviewedAt.getTime() / 1000);
  const verb = isDone ? 'ran' : '⏳ is running';
  return [
    ...blocks.filter((block) => block.block_id !== LISTING_REVIEW_BLOCK_ID),
    {
      type: 'context',
      elements: [{
        type: 'mrkdwn',
        text: `<@${userId}> ${verb} \`${LISTING_REVIEW_BUTTON_LABELS[action]}\` <!date^${seconds}^{date_short_pretty} {time}|${reviewedAt.toISOString()}>`,
      }],
    },
  ];
}

function getListingHeadline(statusText: string, className: string, classLink: string): string {
  return `${statusText}《${escapeSlackText(className)}》on <${classLink}|${BOOK3_HOSTNAME}>`;
}

export async function sendNFTBookNewListingSlackNotification({
  wallet,
  classId,
  className,
  prices,
  isAutoApproved = false,
  isAdultOnly = false,
  fileRecords,
  contentFingerprints,
  aiReview,
}: {
  wallet: string;
  classId: string;
  className: string;
  prices: NFTBookPrice[];
  isAutoApproved?: boolean;
  isAdultOnly?: boolean;
  fileRecords?: {
    url: string;
    name?: string;
    contentType?: string;
    isEncrypted?: boolean;
  }[];
  contentFingerprints?: string[];
  aiReview?: BookComplianceReviewOutcome;
}) {
  if (!IS_LISTING_NOTIFICATION_ENABLED) return;
  try {
    const classLink = getBook3NFTClassPageURL({ classId });
    const editions = prices.map(
      (p) => {
        const priceWithCurrency = p.priceInDecimal === 0 ? 'FREE' : `${p.priceInDecimal / 100} USD`;
        return `Name: ${Object.values(p.name || {}).join(', ')}; Price: ${priceWithCurrency}; Stock: ${p.stock}`;
      },
    ).join('\n');

    const completedVerdict = aiReview?.status === 'completed' ? aiReview.verdict : undefined;
    const isPingedByAiReview = !!completedVerdict
      && (completedVerdict.needsHumanReview
        || FORCE_PING_REVIEW_ACTIONS.includes(completedVerdict.action));

    let aiReviewText = 'N/A';
    if (aiReview?.status === 'failed') {
      aiReviewText = '⚠️ AI review failed (published with defaults)';
    } else if (completedVerdict) {
      aiReviewText = [
        isPingedByAiReview ? '👀 Human review requested' : '',
        `${completedVerdict.action} | hkRisk: ${completedVerdict.hkRisk} | adult: ${completedVerdict.adult}`
          + ` | copyright: ${completedVerdict.copyrightFlag} | confidence: ${completedVerdict.confidence}`,
        escapeSlackText(completedVerdict.reason),
      ].filter(Boolean).join('\n');
    }

    let approvalStatusText = isAutoApproved
      ? '✅ Auto-approved (Trusted Publisher)'
      : '✅ Published';
    const isHeld = completedVerdict?.action === 'stop_sale_review';
    const needsReviewer = isHeld || isPingedByAiReview;
    if (isHeld) {
      // No `<a|b>` placeholder: bot mrkdwn would parse it as a link
      approvalStatusText = '🚫 Held for review by AI screen — release with'
        + ` \`/book approve ${classId} approve_with_ads|approve_no_ads|approve_hidden|reject\``;
    } else if (needsReviewer) {
      // The reason goes in the thread reply; the headline only flags the book
      approvalStatusText = '👀 Published, but the AI screen requests human review';
    }

    const filesText = (fileRecords || []).map((f) => {
      const label = [f.name, f.contentType, f.isEncrypted ? 'encrypted' : ''].filter(Boolean).join(', ');
      return label ? `${label}\n${f.url}` : f.url;
    }).join('\n\n') || 'N/A';

    const fingerprintsText = (contentFingerprints || []).join('\n') || 'N/A';

    // Deployed config.js replaces this file wholesale, so the key may be absent
    const mentions = needsReviewer
      ? (NFT_BOOK_LISTING_HELD_MENTION_SLACK_USER_IDS || []).map((id) => `<@${id}> `).join('')
      : '';
    const threadTs = await postSlackBotMessage({
      channel: NFT_BOOK_LISTING_NOTIFICATION_CHANNEL_ID,
      text: getListingHeadline(`${mentions}${approvalStatusText}`, className, classLink),
    });
    const details = [
      isAdultOnly ? '🔞 Adult Content (18+)' : '',
      `*Editions:*\n${escapeSlackText(editions) || 'N/A'}`,
      `*Files:*\n${escapeSlackText(filesText)}`,
      `*Fingerprints:*\n${escapeSlackText(fingerprintsText)}`,
      `*AI Review:*\n${aiReviewText}`,
      `*Owner:* <https://${BOOK3_HOSTNAME}/shelf/${wallet}|${wallet}>`,
    ].filter(Boolean).join('\n\n');
    const postReply = async (text: string, blocks?: unknown[]) => {
      try {
        await postSlackBotMessage({
          channel: NFT_BOOK_LISTING_NOTIFICATION_CHANNEL_ID,
          text,
          blocks,
          threadTs,
        });
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(err);
      }
    };
    // Without a signing secret the presses cannot be verified
    const hasReviewButtons = needsReviewer && !!PUBLISHING_SLACK_SIGNING_SECRET;
    // Listing requests wait on this call, so the thread replies are not awaited
    postReply(details).then(async () => {
      if (hasReviewButtons) await postReply(LISTING_REVIEW_PROMPT, getListingReviewBlocks(classId));
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(err);
  }
}

export async function sendNFTBookApprovalUpdateSlackNotification({
  classId,
  className,
  action,
  restrictedTerritories,
}: {
  classId: string;
  className: string;
  action: string;
  restrictedTerritories?: string[];
}) {
  if (!IS_LISTING_NOTIFICATION_ENABLED) return;
  try {
    const classLink = getBook3NFTClassPageURL({ classId });

    let actionText = '';
    switch (action) {
      case 'approve_with_ads':
        actionText = '✅ Approved for Listing & Ads';
        break;
      case 'approve_no_ads':
        actionText = '✓ Approved for Listing (No Ads)';
        break;
      case 'approve_hidden':
        actionText = '🙈 Approved but hidden';
        break;
      case 'reject':
        actionText = '❌ Rejected (404 to public)';
        break;
      case 'geoblock':
        actionText = `🌍 Territory restricted (${(restrictedTerritories || []).join(', ')})`;
        break;
      case 'clear_geoblock':
        actionText = '🌍 Territory restriction cleared';
        break;
      case 'adult_on':
        actionText = '🔞 Marked adult only (ads denied)';
        break;
      case 'adult_off':
        actionText = '🔞 Adult only cleared (ads stay denied)';
        break;
      default:
        actionText = action;
    }

    await postSlackBotMessage({
      channel: NFT_BOOK_LISTING_NOTIFICATION_CHANNEL_ID,
      text: getListingHeadline(actionText, className, classLink),
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(err);
  }
}

export async function sendNFTBookSalesSlackNotification({
  classId = '',
  bookName,
  paymentId,
  email,
  priceName,
  priceWithCurrency,
  method,
  from = '',
} : {
  classId?: string;
  bookName: string;
  paymentId: string;
  email: string | null;
  priceName: string;
  priceWithCurrency: string;
  method: string;
  from?: string;
}) {
  if (!NFT_BOOK_SALES_NOTIFICATION_WEBHOOK) return;
  try {
    const classLink = getBook3NFTClassPageURL({ classId });
    const paymentLink = getNFTBookStoreSendPageURL(classId, paymentId);
    await axios.post(NFT_BOOK_SALES_NOTIFICATION_WEBHOOK, {
      network: IS_TESTNET ? 'testnet' : 'mainnet',
      className: bookName,
      classLink,
      email: email || 'N/A',
      paymentLink,
      priceName,
      priceWithCurrency,
      method,
      from,
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(err);
  }
}

export interface MerchSalesSlackItem {
  classId: string;
  productName: string;
  priceName: string;
  quantity: number;
  unitPriceWithCurrency: string;
  isPlusPrice?: boolean;
}

// One message per order rather than per line, since the lines share one payment and shipment.
export async function sendMerchSalesSlackNotification({
  paymentId,
  paymentIntentId,
  email,
  items,
  totalWithCurrency,
  shippingCostWithCurrency,
  shippingCountry,
  from = '',
}: {
  paymentId: string;
  paymentIntentId?: string;
  email: string | null;
  items: MerchSalesSlackItem[];
  totalWithCurrency: string;
  shippingCostWithCurrency?: string;
  shippingCountry?: string;
  from?: string;
}) {
  try {
    const itemLines = items.map(({
      classId, productName, priceName, quantity, unitPriceWithCurrency, isPlusPrice,
    }) => {
      const productLink = getBook3NFTClassPageURL({ classId });
      const ordersLink = getNFTBookStoreClassPageURL(classId);
      return `• <${productLink}|${escapeSlackText(productName)}> (${escapeSlackText(priceName)}): ${quantity} × ${unitPriceWithCurrency}${isPlusPrice ? ' (member price)' : ''} · <${ordersLink}|Orders>`;
    });
    const shippingText = shippingCostWithCurrency ? ` incl. ${shippingCostWithCurrency} shipping` : '';
    const paymentLink = getStripePaymentDashboardURL(paymentIntentId, paymentId);
    const text = [
      `🛍️ *Merch Sales Notification*${IS_TESTNET ? ' (testnet)' : ''}`,
      ...itemLines,
      `Total *${totalWithCurrency}*${shippingText}, shipping to ${shippingCountry || 'N/A'}`,
      `Buyer: ${escapeSlackText(email || 'N/A')}${from ? ` · Channel: ${escapeSlackText(from)}` : ''}`,
      `Payment: <${paymentLink}|${paymentId}>`,
    ].join('\n');
    if (PUBLISHING_SLACK_BOT_TOKEN && NFT_BOOK_SALES_NOTIFICATION_CHANNEL_ID) {
      await postSlackBotMessage({ channel: NFT_BOOK_SALES_NOTIFICATION_CHANNEL_ID, text });
      return;
    }
    // Without the bot channel, keep reporting through the book webhook so no sale goes unannounced.
    if (!NFT_BOOK_SALES_NOTIFICATION_WEBHOOK) return;
    await axios.post(NFT_BOOK_SALES_NOTIFICATION_WEBHOOK, {
      network: IS_TESTNET ? 'testnet' : 'mainnet',
      className: `🛍️ Merch: ${items.map((i) => `${i.productName} × ${i.quantity}`).join(', ')}`,
      classLink: getBook3NFTClassPageURL({ classId: items[0].classId }),
      email: email || 'N/A',
      paymentLink: getNFTBookStoreClassPageURL(items[0].classId),
      priceName: items.map((i) => i.priceName).join(', '),
      priceWithCurrency: totalWithCurrency,
      method: 'Fiat',
      from,
    }, { timeout: SLACK_WEBHOOK_TIMEOUT_MS });
  } catch (err) {
    // Log the message only: an Axios error carries the webhook URL and buyer details in its config.
    // eslint-disable-next-line no-console
    console.error(`Merch sales Slack notification failed: ${(err as Error).message}`);
  }
}

const PLUS_SUBSCRIPTION_SLACK_EVENT_LABELS = {
  new: '🎉 New',
  newTrial: '✨ New trial',
  trialConverted: '🎉 New trial converted',
  unsubscribed: '❌ Unsubscribed',
  unsubscribedTrial: '❌ Unsubscribed (trial)',
  paymentFailed: '⚠️ Payment failed',
  giftPurchased: '🎁 Gift purchased',
} as const;

export type PlusSubscriptionSlackEvent = keyof typeof PLUS_SUBSCRIPTION_SLACK_EVENT_LABELS;

export function getPlusAcquisitionSlackEvent({ isTrial, isTrialToPaidUpgrade }: {
  isTrial: boolean;
  isTrialToPaidUpgrade: boolean;
}): PlusSubscriptionSlackEvent {
  if (isTrialToPaidUpgrade) return 'trialConverted';
  return isTrial ? 'newTrial' : 'new';
}

export async function sendPlusSubscriptionSlackNotification({
  subscriptionId,
  email,
  priceWithCurrency,
  event,
  eventDetail,
  userId,
  stripeCustomerId,
  stripeLink,
  method = 'stripe',
} : {
  subscriptionId: string;
  email: string;
  priceWithCurrency: string;
  event: PlusSubscriptionSlackEvent;
  // The Workflow template has no other free-text field, so extra detail rides on the event label.
  eventDetail?: string;
  userId: string;
  stripeCustomerId?: string;
  // Replaces the subscription page for a Stripe event without one, e.g. a gift purchase
  stripeLink?: string;
  method?: LikerPlusProvider;
}) {
  if (!PLUS_SUBSCRIPTION_NOTIFICATION_WEBHOOK) return;
  try {
    const eventLabel = PLUS_SUBSCRIPTION_SLACK_EVENT_LABELS[event];
    const subscriptionType = eventDetail ? `${eventLabel} (${eventDetail})` : eventLabel;
    const customerId = stripeCustomerId || 'N/A';
    // The Slack message renders these as link buttons, which reject an empty URL,
    // so every branch must resolve to a real page.
    const profileLink = `https://${BOOK3_HOSTNAME}/store/@${userId}`;
    let subscriptionLink = profileLink;
    if (method === 'stripe') {
      subscriptionLink = stripeLink || getStripeDashboardURL(`/subscriptions/${subscriptionId}`);
    } else if (method === 'revenuecat') {
      subscriptionLink = REVENUECAT_DASHBOARD_URL;
    }
    // A guest gift buyer has neither a Stripe customer nor a profile page
    let customerLink = userId ? profileLink : subscriptionLink;
    if (stripeCustomerId) customerLink = getStripeDashboardURL(`/customers/${stripeCustomerId}`);

    let methodDisplayName = method as string;
    if (method === 'stripe') {
      methodDisplayName = 'Stripe';
    } else if (method === 'revenuecat') {
      methodDisplayName = 'RevenueCat';
    } else if (method === 'shared') {
      methodDisplayName = 'shared by Civic';
    }

    await axios.post(PLUS_SUBSCRIPTION_NOTIFICATION_WEBHOOK, {
      network: IS_TESTNET ? 'testnet' : 'mainnet',
      subscriptionType,
      subscriptionId,
      subscriptionLink,
      email,
      userId: userId || 'N/A',
      customerId,
      customerLink,
      priceWithCurrency,
      method: methodDisplayName,
    }, { timeout: SLACK_WEBHOOK_TIMEOUT_MS });
  } catch (err) {
    // Log the message only: an Axios error carries the webhook URL and buyer details in its config.
    // eslint-disable-next-line no-console
    console.error(`Plus Slack notification failed: ${(err as Error).message}`);
  }
}

export async function sendNFTBookInvalidChannelIdSlackNotification({
  classId = '',
  bookName,
  email,
  from = '',
  hasStripeAccount = false,
  isStripeConnectReady = false,
  isInvalidChannelId = false,
  paymentId,
  paymentIntentId,
} : {
  classId?: string;
  bookName: string;
  email: string | null;
  from?: string;
  hasStripeAccount?: boolean;
  isStripeConnectReady?: boolean;
  isInvalidChannelId?: boolean;
  paymentId?: string;
  paymentIntentId?: string;
}) {
  if (!NFT_BOOK_SALES_INVALID_CHANNEL_ID_NOTIFICATION_WEBHOOK) return;
  try {
    const classLink = getBook3NFTClassPageURL({ classId });
    await axios.post(NFT_BOOK_SALES_INVALID_CHANNEL_ID_NOTIFICATION_WEBHOOK, {
      network: IS_TESTNET ? 'testnet' : 'mainnet',

      channelId: from,
      isValidChannelId: !isInvalidChannelId,
      hasStripeAccount,
      isStripeConnectReady,

      className: bookName,
      classLink,
      email: email || 'N/A',
      paymentId,
      paymentIntentId,
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(err);
  }
}

// A broken destination account fails on every sale until someone fixes it, and Slack
// rate-limits a hook to roughly one message per second. Report each account once per window;
// console.error still records every occurrence.
const TRANSFER_FAILED_NOTIFICATION_WINDOW = 10 * 60 * 1000;
const transferFailedNotifiedAt = new Map<string, number>();

function shouldReportTransferFailure(key: string) {
  const now = Date.now();
  transferFailedNotifiedAt.forEach((at, k) => {
    if (now - at > TRANSFER_FAILED_NOTIFICATION_WINDOW) transferFailedNotifiedAt.delete(k);
  });
  if (transferFailedNotifiedAt.has(key)) return false;
  transferFailedNotifiedAt.set(key, now);
  return true;
}

export async function sendStripeTransferFailedSlackNotification({
  type,
  wallet,
  stripeConnectAccountId,
  amount,
  currency,
  classId = '',
  bookName,
  paymentId,
  error,
}: {
  type: CommissionType;
  wallet: string;
  stripeConnectAccountId: string;
  amount: number;
  currency: string;
  classId?: string;
  bookName: string;
  paymentId?: string;
  error: string;
}) {
  if (!NFT_BOOK_SALES_TRANSFER_FAILED_NOTIFICATION_WEBHOOK) return;
  if (!shouldReportTransferFailure(`${type}:${stripeConnectAccountId}`)) return;
  try {
    const classLink = getBook3NFTClassPageURL({ classId });
    await axios.post(NFT_BOOK_SALES_TRANSFER_FAILED_NOTIFICATION_WEBHOOK, {
      network: IS_TESTNET ? 'testnet' : 'mainnet',

      type,
      wallet,
      stripeConnectAccountId,
      amount: `${(amount / 100).toFixed(2)} ${currency.toUpperCase()}`,
      error,

      className: bookName,
      classLink,
      paymentId,
    }, { timeout: 5000 });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(err);
  }
}

export async function sendNFTBookOutOfStockSlackNotification({
  priceIndex,
  email,
  classId = '',
  wallet,
  className,
  stock,
  priceName,
}: {
  wallet: string;
  classId?: string;
  className: string;
  priceIndex: number;
  email: string;
  stock: number;
  priceName: string;
}) {
  if (!NFT_BOOK_SALES_OUT_OF_STOCK_NOTIFICATION_WEBHOOK) return;
  try {
    const classLink = getBook3NFTClassPageURL({ classId });
    await axios.post(NFT_BOOK_SALES_OUT_OF_STOCK_NOTIFICATION_WEBHOOK, {
      network: IS_TESTNET ? 'testnet' : 'mainnet',
      priceIndex,
      classLink,
      wallet,
      className,
      stock,
      priceName,
      email,
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(err);
  }
}

export function getSlackAttachmentFromError(errMessage) {
  return {
    color: 'danger',
    title: 'Command failed',
    text: `${errMessage}`,
  };
}

function formatValueRecursively(key, value, depth = 0): string {
  const indent = '  '.repeat(depth);
  if (key === 'evmWallet') return `<https://${BOOK3_HOSTNAME}/shelf/${value}|${value}>`;
  switch (typeof value) {
    case 'object': {
      if (Array.isArray(value)) {
        return value.map((item) => formatValueRecursively(key, item, depth)).join(', ');
      } if (value instanceof Timestamp) {
        return value.toDate().toISOString();
      } if (value === null) {
        return 'null';
      }
      const entries = Object.entries(value);
      if (entries.length === 0) return '{}';

      const formattedEntries = entries.map(([subKey, val]) => `${indent}  ${subKey}: ${formatValueRecursively(subKey, val, depth + 1)}`);
      return `{\n${formattedEntries.join('\n')}\n${indent}}`;
    }
    case 'number':
      if (value > new Date('2020-01-01').getTime()) {
        return new Date(value).toISOString();
      }
      return String(value);
    default:
      return String(value);
  }
}

export function getSlackAttachmentForMap(title, map) {
  const orderedKeys = [
    'user',
    'evmWallet',
    'magicUserId',
    'email',
    'isEmailVerified',
    'isLikerPlus',
    'likerPlusSince',
    'civicLikerStatus',
  ];

  const orderedValues = orderedKeys.filter((key) => key in map);
  const otherValues = Object.keys(map).filter((key) => !orderedKeys.includes(key));
  const fields = orderedValues.concat(otherValues).map((key) => {
    const formattedValue = formatValueRecursively(key, map[key]);
    return {
      title: key,
      value: formattedValue,
    };
  });

  return {
    color: '#40bfa5',
    pretext: `*${title}*`,
    fields,
    mrkdwn_in: ['pretext', 'fields'],
  };
}

export function formatTransactionDetailsForBlockKit(data) {
  const {
    timestamp, id: paymentId, classId, sessionId,
    claimToken, from, priceInDecimal: price, status, email,
    wallet, txHash,
  } = data;

  const classLink = getBook3NFTClassPageURL({ classId });
  const text = `*Payment ID*\n<https://dashboard.stripe.com/test/search?query=${paymentId}|${paymentId}>\n\n*Class ID*\n<${classLink}|${classId}>\n\n*Session ID*\n\`${sessionId}\`\n\n*Claim Token*\n\`${claimToken}\``;

  const fields = [
    {
      type: 'mrkdwn',
      text: `*Timestamp*\n${timestamp.toDate().toLocaleString()}`,
    },
    {
      type: 'mrkdwn',
      text: `*Email*\n<https://dashboard.stripe.com/search?query=${email}|${email}>`,
    },
    {
      type: 'mrkdwn',
      text: `*Price*\n${price}`,
    },
    {
      type: 'mrkdwn',
      text: `*Status*\n${status}`,
    },
    {
      type: 'mrkdwn',
      text: `*Channel*\n\`${from}\``,
    },
  ];

  if (wallet) {
    fields.push({
      type: 'mrkdwn',
      text: `*Wallet*\n\`${wallet}\``,
    });
  }
  if (txHash) {
    fields.push({
      type: 'mrkdwn',
      text: `*Tx Hash*\n\`${txHash}\``,
    });
  }

  return {
    type: 'section',
    text: {
      type: 'mrkdwn',
      text,
    },
    fields,
  };
}

export function mapTransactionDocsToSlackSections(transactionDocs) {
  return transactionDocs.map((doc, index) => ({
    ...formatTransactionDetailsForBlockKit({
      ...doc.data(),
      id: doc.id,
    }),
    text: {
      type: 'mrkdwn',
      text: `💳 *Payment Record #${index + 1}*\n\n${formatTransactionDetailsForBlockKit({
        ...doc.data(),
        id: doc.id,
      }).text.text}`,
    },
  }));
}

export function createPaymentSlackBlocks({
  transactions,
  emailOrWallet = '',
  classId = '',
  cartId = '',
  paymentId = '',
  status = '',
}) {
  const isEmail = emailOrWallet && emailOrWallet.includes('@') && emailOrWallet.includes('.');
  const emailOrWalletDisplay = isEmail
    ? `<https://dashboard.stripe.com/search?query=${emailOrWallet}|${emailOrWallet}>`
    : emailOrWallet;

  const contextArray = [
    emailOrWallet && `for ${emailOrWalletDisplay}`,
    classId && `in class ${classId}`,
    cartId && `in cart ${cartId}`,
    paymentId && `for payment ${paymentId}`,
    status && `with status ${status}`,
  ].filter(Boolean);

  const titleText = `*${transactions.length} transaction(s) found ${contextArray.join(' ')}*`;

  const blocks = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: titleText,
      },
    },
    {
      type: 'divider',
    },
    ...transactions,
  ];

  return blocks;
}

// Slack caps a section's text at 3000 characters and a message at 50 blocks, so
// book lines are packed into as few sections as fit rather than one block each.
const SLACK_SECTION_TEXT_LIMIT = 2800;
// Names come from author-supplied metadata and are unbounded, so one listing
// could otherwise push a section past Slack's cap and sink the whole message.
const BOOK_LIST_NAME_LIMIT = 120;

function formatBookListPrice(minPriceInDecimal?: number): string {
  if (minPriceInDecimal === undefined) return '❓unknown price';
  if (minPriceInDecimal === 0) return '🆓free';
  return `💰US$${(minPriceInDecimal / 100).toFixed(2)}`;
}

function formatBookListDate(ms: number): string {
  if (!ms) return 'no date';
  return new Date(ms).toISOString().slice(0, 10);
}

// Keyed by flag so a new entry in BOOK_LIST_FLAGS is a compile error here until
// it gets a label, instead of silently rendering nothing.
const BOOK_LIST_FLAG_LABELS: Record<BookListFlag, (book: AdminBookListItem) => string> = {
  pending: () => '⏳pending',
  hidden: () => '🙈hidden',
  nosale: () => '🚷no-sale',
  noads: () => '🚫no-ads',
  noindex: () => '🔍no-index',
  geoblocked: (book) => `🌏${(book.restrictedTerritories || []).join(',')}`,
  adult: () => '🔞adult',
  plus: () => '✨plus',
  aireview: () => '👀ai-review',
};

function getBookListFlagLabels(book: AdminBookListItem): string[] {
  return (Object.keys(BOOK_LIST_FLAGS) as BookListFlag[])
    .filter((flag) => matchesBookListFlag(book, flag))
    .map((flag) => BOOK_LIST_FLAG_LABELS[flag](book));
}

export function createBookListSlackBlocks(
  query: BookListQuery,
  { books, total, isScanCapped }: BookListResult,
) {
  // The owner filter echoes raw slash-command input, so it can carry mrkdwn.
  const description = escapeSlackText(describeBookListQuery(query));
  const shownSuffix = total > books.length ? `, showing first ${books.length}` : '';
  // A capped scan knows it counted a floor, not a total — don't state it as one.
  const totalText = `${total}${isScanCapped ? '+' : ''}`;
  const blocks: any[] = [{
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: total
        ? `*${totalText} book(s)* — ${description}${shownSuffix}`
        : `No books found — ${description}`,
    },
  }];
  if (books.length) blocks.push({ type: 'divider' });
  const lines = books.map((book, index) => {
    const { classId } = book;
    const link = getBook3NFTClassPageURL({ classId });
    // Book names come from author-supplied metadata, so they can carry mrkdwn.
    const name = escapeSlackText((book.name || classId).slice(0, BOOK_LIST_NAME_LIMIT));
    const details = [
      `\`${classId}\``,
      formatBookListPrice(book.minPriceInDecimal),
      formatBookListDate(getBookTimestampMillis(book)),
      ...getBookListFlagLabels(book),
    ].join(' · ');
    return `*${index + 1}.* <${link}|${name}>\n${details}`;
  });
  const separator = '\n\n';
  let chunk: string[] = [];
  let chunkLength = 0;
  const flushChunk = () => {
    if (!chunk.length) return;
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: chunk.join(separator) } });
    chunk = [];
    chunkLength = 0;
  };
  lines.forEach((line) => {
    if (chunk.length && chunkLength + separator.length + line.length > SLACK_SECTION_TEXT_LIMIT) {
      flushChunk();
    }
    chunkLength += chunk.length ? separator.length + line.length : line.length;
    chunk.push(line);
  });
  flushChunk();
  if (isScanCapped) {
    blocks.push({
      type: 'context',
      elements: [{
        type: 'mrkdwn',
        text: '⚠️ Scan cap reached — results may be incomplete.',
      }],
    });
  }
  return blocks;
}

export function formatBookTippingSlackText({ classId, className, prices }: BookTippingResult) {
  const link = getBook3NFTClassPageURL({ classId });
  // Book and edition names are author-supplied, so they can carry mrkdwn.
  const formatFlag = (value?: boolean) => (value ? 'on' : 'off');
  const lines = prices.map(({
    name, priceInDecimal, isAllowCustomPrice, isTippingEnabled,
  }, index) => {
    const editionName = escapeSlackText(getLocalizedTextWithFallback(name || '', 'zh')) || '(unnamed)';
    const details = [
      `*#${index}* ${editionName}`,
      formatBookListPrice(priceInDecimal),
      `isAllowCustomPrice: \`${formatFlag(isAllowCustomPrice)}\``,
      `isTippingEnabled: \`${formatFlag(isTippingEnabled)}\``,
    ];
    if (!priceInDecimal) details.push('free, read as on');
    // The storefront offers tipping only when isAllowCustomPrice is on too.
    if (isNFTBookPriceTippingEnabled({ priceInDecimal, isTippingEnabled }) && !isAllowCustomPrice) {
      details.push('⚠️ hidden until isAllowCustomPrice is on');
    }
    return `• ${details.join(' · ')}`;
  });
  return `Tipping updated for <${link}|${escapeSlackText(className)}>
Class ID: \`${classId}\`
${lines.join('\n')}`;
}

export function formatPlusAffiliateListSlackText(entries: PlusAffiliateListEntry[]): string {
  if (!entries.length) return 'No active affiliates found';
  const lines = entries.map(({
    wallet, user, displayName, customVoiceCount,
  }) => {
    // Display names are user-supplied, so they can carry mrkdwn.
    const who = user
      ? `\`${user}\` ${escapeSlackText(displayName || '')}`
      : `⚠️ no liker user for wallet \`${wallet}\``;
    return `• ${who} · ${customVoiceCount} voice(s)`;
  });
  return `*${entries.length} active affiliate(s)*\n${lines.join('\n')}`;
}

function formatBookInfoEdition(price: NFTBookPrice, index: number): string {
  // Edition names are author-supplied and may be a plain string or a locale map.
  const label = getLocalizedTextWithFallback(price.name || '', NFT_BOOK_TEXT_DEFAULT_LOCALE)
    || `Edition ${index + 1}`;
  const name = escapeSlackText(label.slice(0, BOOK_LIST_NAME_LIMIT));
  const details = [
    formatBookListPrice(price.priceInDecimal),
    `sold ${price.sold ?? 0}`,
    // Auto-deliver mints on demand, so its stock is never decremented
    // and the stored number says nothing about availability.
    price.isAutoDeliver ? 'auto-deliver' : `stock ${price.stock ?? 0}`,
    ...(price.isUnlisted ? ['🙈unlisted'] : []),
  ];
  return `*${index + 1}. ${name}* — ${details.join(' · ')}`;
}

export function createBookInfoSlackBlocks(book: AdminBookInfo) {
  const { classId } = book;
  const link = getBook3NFTClassPageURL({ classId });
  // Book names come from author-supplied metadata, so they can carry mrkdwn.
  const name = escapeSlackText((book.name || classId).slice(0, BOOK_LIST_NAME_LIMIT));
  const flagLabels = getBookListFlagLabels(book);
  // Slack rejects the whole message when one field exceeds 2000 characters.
  const formatMetadata = (value?: string) => escapeSlackText((value || '').slice(0, BOOK_LIST_NAME_LIMIT)) || '—';
  // Slack renders at most 10 fields per section, so this grid is capped at ten;
  // editions and totals go into their own blocks below.
  const fields = [
    ['Class ID', `\`${classId}\``],
    ['Chain', book.chain || 'unknown'],
    ['Author', formatMetadata(getAuthorNameFromMetadata(book.author))],
    ['Publisher', formatMetadata(getPublisherNameFromMetadata(book.publisher))],
    ['Owner', book.ownerWallet ? `\`${book.ownerWallet}\`` : '—'],
    ['Listed', formatBookListDate(getBookTimestampMillis(book))],
    ['Language', formatMetadata(book.inLanguage)],
    ['ISBN', formatMetadata(book.isbn)],
    ['Status', book.approvalStatus || '—'],
    ['Flags', flagLabels.length ? flagLabels.join(' ') : 'none'],
  ].map(([title, value]) => ({ type: 'mrkdwn', text: `*${title}*\n${value}` }));

  const blocks: any[] = [
    { type: 'section', text: { type: 'mrkdwn', text: `*<${link}|${name}>*` } },
    { type: 'section', fields },
  ];

  const prices = book.prices || [];
  if (prices.length) {
    // minPriceInDecimal is the cheapest *listed* edition, so it is absent
    // when every edition is unlisted — say nothing rather than "unknown price".
    const cheapest = book.minPriceInDecimal === undefined
      ? '' : ` — from ${formatBookListPrice(book.minPriceInDecimal)}`;
    const heading = `*${prices.length} edition(s)*${cheapest}`;
    const lines = prices.map(formatBookInfoEdition);
    let text = [heading, ...lines].join('\n');
    if (text.length > SLACK_SECTION_TEXT_LIMIT) {
      text = `${text.slice(0, SLACK_SECTION_TEXT_LIMIT)}\n…`;
    }
    blocks.push({ type: 'divider' });
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text } });
    const totalSold = prices.reduce((sum, price) => sum + (price.sold ?? 0), 0);
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `Total sold: ${totalSold}` }],
    });
  }
  return blocks;
}

function formatUnpaidAffiliateLines(
  rows: AffiliatePayoutRow[],
  outcome: AffiliatePayoutOutcome,
): string[] {
  const idsByReason = new Map<string, string[]>();
  rows.filter((row) => row.outcome === outcome).forEach((row) => {
    const key = `${row.channel} — ${row.note}`;
    idsByReason.set(key, [...(idsByReason.get(key) || []), row.subscriptionId]);
  });
  return [...idsByReason].flatMap(([reason, ids]) => [
    `• ${escapeSlackText(reason)} (${ids.length})`,
    ...ids.map((id) => `    ${id}`),
  ]);
}

function chunkLines(lines: string[], limit: number): string[] {
  const chunks: string[] = [];
  lines.forEach((line) => {
    const last = chunks.length - 1;
    if (last >= 0 && chunks[last].length + line.length < limit) chunks[last] += `\n${line}`;
    else chunks.push(line);
  });
  return chunks;
}

/**
 * Posts one payout run: the total, with the applied CSV and the unpaid subscriptions in its thread.
 * Never throws, since the transfers are already made; returns whether all of it was delivered.
 */
export async function sendPlusAffiliatePayoutSlackReport(
  report: PlusAffiliatePayoutReport,
  appliedCSV: string,
): Promise<boolean> {
  const channel = PLUS_AFFILIATE_PAYOUT_NOTIFICATION_CHANNEL_ID;
  if (!PUBLISHING_SLACK_BOT_TOKEN || !channel) return false;
  const {
    periodId, rows, needsFix, paidCents, paidCount, pendingCents, pendingCount, transfers,
  } = report;
  const formatUSD = (cents: number) => `${(cents / 100).toFixed(2)} USD`;

  let isDelivered = true;
  const attempt = async (send: () => Promise<unknown>) => {
    try {
      await send();
    } catch (err) {
      isDelivered = false;
      // eslint-disable-next-line no-console
      console.error('Plus affiliate payout Slack report failed:', err);
    }
  };

  const thread = { ts: '' };
  await attempt(async () => {
    thread.ts = await postSlackBotMessage({
      channel,
      text: [
        `3ook.com Subscriptions Affiliate Payout - ${periodId.replace('-', '/')}`,
        `Total: ${formatUSD(paidCents)}`,
        `${transfers.length} transfer(s), ${paidCount} subscription(s)`,
        pendingCount ? `Pending: ${formatUSD(pendingCents)}, ${pendingCount} subscription(s)` : '',
        needsFix.length ? `⚠️ ${needsFix.length} item(s) need a manual fix, see thread` : '',
      ].filter(Boolean).join('\n'),
    });
  });
  const threadTs = thread.ts;
  if (!threadTs) return false;

  if (paidCount) {
    await attempt(() => uploadSlackThreadFile({
      channel, threadTs, filename: `affiliate-payout-${periodId}-applied.csv`, content: appliedCSV,
    }));
  }
  const messages = [
    {
      title: '⚠️ Needs manual fix',
      lines: needsFix.map(({ subscriptionId, transferId, reason }) => (
        `• ${subscriptionId}${transferId ? ` (${transferId})` : ''}: ${escapeSlackText(reason)}`
      )),
    },
    { title: 'Pending', lines: formatUnpaidAffiliateLines(rows, 'pending') },
    { title: 'Blocked', lines: formatUnpaidAffiliateLines(rows, 'blocked') },
  ].filter(({ lines }) => lines.length)
    .flatMap(({ title, lines }) => chunkLines([`*${title}*`, ...lines], SLACK_REPORT_TEXT_LIMIT));
  for (const text of messages) {
    await attempt(() => postSlackBotMessage({ channel, text, threadTs }));
  }
  return isDelivered;
}
