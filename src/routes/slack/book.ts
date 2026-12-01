import { Router } from 'express';
import { slackTokenChecker, slackCommandHandler } from '../../middleware/slack';
import {
  SLACK_COMMAND_TOKEN,
  BOOK_ADMIN_ALLOWED_CHANNEL_IDS,
  BOOK_ADMIN_ALLOWED_USER_IDS,
} from '../../../config/config';
import {
  createBookInfoSlackBlocks,
  createBookListSlackBlocks,
  escapeSlackText,
  formatBookTippingSlackText,
  sendNFTBookApprovalUpdateSlackNotification,
} from '../../util/slack';
import {
  BOOK_INFO_USAGE,
  getBookInfoForAdmin,
  parseBookInfoClassId,
} from '../../util/api/likernft/book/adminInfo';
import {
  BOOK_LIST_CHAIN,
  BOOK_LIST_DEFAULT_LIMIT,
  BOOK_LIST_FLAGS,
  BOOK_LIST_MAX_LIMIT,
  listBooksForAdmin,
  parseBookListQuery,
} from '../../util/api/likernft/book/adminList';
import {
  getBookAdultOnlyUsage,
  parseBookAdultOnlyQuery,
  setBookAdultOnly,
} from '../../util/api/likernft/book/adultOnly';
import {
  getBookCommissionUsage,
  parseBookCommissionQuery,
  setBookCommission,
} from '../../util/api/likernft/book/commission';
import {
  getBookMetadataUsage,
  parseBookMetadataQuery,
  setBookManualMetadata,
} from '../../util/api/likernft/book/manualMetadata';
import {
  getBookTippingUsage,
  parseBookTippingQuery,
  setBookTippingEnabled,
} from '../../util/api/likernft/book/tipping';
import { FieldValue, likeNFTBookCollection } from '../../util/firebase';
import publisher from '../../util/gcloudPub';
import {
  BOOK3_HOSTNAME, BOOK_REJECTED_STATUS, ISO_ALPHA2_COUNTRY_CODES, PUBSUB_TOPIC_MISC,
} from '../../constant';
import { expandRestrictedTerritories } from '../../util/api/likernft/book/restrictedTerritories';
import { updateAirtablePublicationRecord } from '../../util/airtable';
import { splitByComma } from '../../util/misc';
import { isBookInLibrary } from '../../util/ValidationHelper';

const router = Router();

const BOOK_APPROVAL_ACTIONS = [
  'approve_with_ads', 'approve_no_ads', 'approve_hidden', 'pending_review', 'reject',
  'geoblock', 'clear_geoblock',
];
const BOOK_APPROVAL_USAGE = `<${BOOK_APPROVAL_ACTIONS.join('|')}>`;
const DEFAULT_GEOBLOCK_COUNTRY = 'HK';
const BOOK_LIST_FLAG_USAGE = Object.keys(BOOK_LIST_FLAGS).join('|');

// Validated against the storefront's ISO list, not just a 2-letter shape: a
// code it does not know — 'UK' rather than 'GB' — would report success and
// gate nobody. Slack pre-splits on whitespace, so empty segments are dropped.
function getRestrictedTerritories(countryCodeList?: string) {
  const codes = splitByComma(countryCodeList || DEFAULT_GEOBLOCK_COUNTRY)
    .map((code) => code.toUpperCase());
  if (!codes.length) {
    throw new Error('No country code given. Expect 2-letter ISO codes, e.g. HK or HK,JP');
  }
  codes.forEach((code) => {
    if (!ISO_ALPHA2_COUNTRY_CODES.has(code)) {
      throw new Error(`Invalid country code: ${code}. Expect a 2-letter ISO code (GB, not UK)`);
    }
  });
  return expandRestrictedTerritories(codes);
}

export async function approveBook(
  classId: string,
  action: string,
  slackUserId: string,
  countryCodeList?: string,
) {
  const bookDoc = await likeNFTBookCollection.doc(classId).get();

  if (!bookDoc.exists) {
    throw new Error(`Book class ${classId} not found`);
  }

  const bookData = bookDoc.data();
  const className = bookData?.name || classId;
  const { isAdultOnly } = bookData || {};

  // Manual geoblock lever: sets restrictedTerritories without touching the
  // approval flags. No Airtable mirror — restrictedTerritories has no Airtable column.
  if (action === 'geoblock') {
    const restrictedTerritories = getRestrictedTerritories(countryCodeList);
    await likeNFTBookCollection.doc(classId).update({
      restrictedTerritories,
      restrictedTerritoriesSetBy: 'admin',
    });
    await Promise.all([
      publisher.publish(PUBSUB_TOPIC_MISC, null, {
        logType: 'BookNFTApprovalUpdate',
        slackUserId,
        classId,
        action,
        restrictedTerritories,
      }),
      sendNFTBookApprovalUpdateSlackNotification({
        classId,
        className,
        action,
        restrictedTerritories,
      }),
    ]);
    // approvalStatus is display-only here; the stored field is untouched.
    return {
      classId,
      className,
      approvalStatus: `geoblocked (${restrictedTerritories.join(', ')})`,
    };
  }

  // Recovery lever for a territory restriction applied by the AI pre-screen or
  // a batch run: clears restrictedTerritories without touching the approval
  // flags. No Airtable mirror — restrictedTerritories has no Airtable column.
  if (action === 'clear_geoblock') {
    await likeNFTBookCollection.doc(classId).update({
      restrictedTerritories: FieldValue.delete(),
      restrictedTerritoriesSetBy: FieldValue.delete(),
    });
    await Promise.all([
      publisher.publish(PUBSUB_TOPIC_MISC, null, {
        logType: 'BookNFTApprovalUpdate',
        slackUserId,
        classId,
        action,
      }),
      sendNFTBookApprovalUpdateSlackNotification({
        classId,
        className,
        action,
      }),
    ]);
    // approvalStatus is display-only here; the stored field is untouched.
    return { classId, className, approvalStatus: 'geoblock_cleared' };
  }

  let approvalUpdate: any = {};

  switch (action) {
    case 'pending_review':
      approvalUpdate = {
        isPendingReview: true,
        isApprovedForSale: false,
        isApprovedForIndexing: false,
        isApprovedForAds: false,
        approvalStatus: 'pending_review',
      };
      break;
    case 'approve_with_ads':
      approvalUpdate = {
        isPendingReview: false,
        isHidden: false,
        isApprovedForSale: true,
        isApprovedForIndexing: true,
        isApprovedForAds: !isAdultOnly,
        approvalStatus: 'approved',
      };
      break;
    case 'approve_no_ads':
      approvalUpdate = {
        isPendingReview: false,
        isHidden: false,
        isApprovedForSale: true,
        isApprovedForIndexing: true,
        isApprovedForAds: false,
        approvalStatus: 'approved_no_ads',
      };
      break;
    case 'approve_hidden':
      approvalUpdate = {
        isPendingReview: false,
        isHidden: true,
        isApprovedForSale: true,
        isApprovedForIndexing: false,
        isApprovedForAds: false,
        approvalStatus: 'approved_hidden',
      };
      break;
    case 'reject':
      approvalUpdate = {
        isPendingReview: false,
        isHidden: true,
        isApprovedForSale: false,
        isApprovedForIndexing: false,
        isApprovedForAds: false,
        approvalStatus: BOOK_REJECTED_STATUS,
      };
      break;
    default:
      throw new Error(`Invalid approval action: ${action}`);
  }

  await likeNFTBookCollection.doc(classId).update(approvalUpdate);
  await updateAirtablePublicationRecord({
    id: classId,
    isHidden: approvalUpdate.isHidden,
    isPendingReview: approvalUpdate.isPendingReview,
    isPlusReadingEnabled: isBookInLibrary({ ...bookData, ...approvalUpdate }),
  });

  await Promise.all([
    publisher.publish(PUBSUB_TOPIC_MISC, null, {
      logType: 'BookNFTApprovalUpdate',
      slackUserId,
      classId,
      action,
      ...approvalUpdate,
    }),
    sendNFTBookApprovalUpdateSlackNotification({
      classId,
      className,
      action,
    }),
  ]);

  return {
    classId,
    className,
    ...approvalUpdate,
  };
}

router.post(
  '/book',
  slackTokenChecker(
    SLACK_COMMAND_TOKEN,
    BOOK_ADMIN_ALLOWED_CHANNEL_IDS,
    BOOK_ADMIN_ALLOWED_USER_IDS,
  ),
  slackCommandHandler('/book', {
    approve: async ({
      command, params, req, res,
    }) => {
      const slackUserId = req.body.user_id;
      const [classId, action = 'approve_with_ads', ...countryCodes] = params;
      if (!classId) {
        throw new Error(`Missing classId. Usage: ${command} approve <classId> ${BOOK_APPROVAL_USAGE}`);
      }
      if (!BOOK_APPROVAL_ACTIONS.includes(action)) {
        throw new Error(`Invalid action. Must be one of ${BOOK_APPROVAL_ACTIONS.join(', ')}`);
      }
      const result = await approveBook(classId, action, slackUserId, countryCodes.join(','));

      res.json({
        response_type: 'in_channel',
        text: `Book approval updated for *${result.className}*\nClass ID: \`${result.classId}\`\nStatus: \`${result.approvalStatus}\``,
      });
    },
    info: async ({ command, params, res }) => {
      const classId = parseBookInfoClassId(params[0], command);
      const book = await getBookInfoForAdmin(classId);

      res.json({
        response_type: 'ephemeral',
        blocks: createBookInfoSlackBlocks(book),
      });
    },
    list: async ({ params, res }) => {
      const query = parseBookListQuery(params);
      const result = await listBooksForAdmin(query);

      res.json({
        response_type: 'ephemeral',
        blocks: createBookListSlackBlocks(query, result),
      });
    },
    adult: async ({
      command, params, req, res,
    }) => {
      const query = parseBookAdultOnlyQuery(params, command);
      const result = await setBookAdultOnly(query);
      await Promise.all([
        updateAirtablePublicationRecord({ id: result.classId, isAdultOnly: result.isAdultOnly }),
        publisher.publish(PUBSUB_TOPIC_MISC, null, {
          logType: 'BookNFTAdultOnlyUpdate',
          slackUserId: req.body.user_id,
          ...query,
        }),
        sendNFTBookApprovalUpdateSlackNotification({
          classId: result.classId,
          className: result.className,
          action: result.isAdultOnly ? 'adult_on' : 'adult_off',
        }),
      ]);

      res.json({
        response_type: 'in_channel',
        text: `Adult only is \`${result.isAdultOnly ? 'on' : 'off'}\` for *${escapeSlackText(result.className)}*\nClass ID: \`${result.classId}\``,
      });
    },
    tipping: async ({
      command, params, req, res,
    }) => {
      const query = parseBookTippingQuery(params, command);
      const result = await setBookTippingEnabled(query);
      publisher.publish(PUBSUB_TOPIC_MISC, null, {
        logType: 'BookNFTTippingUpdate',
        slackUserId: req.body.user_id,
        ...query,
      });

      res.json({
        response_type: 'in_channel',
        text: formatBookTippingSlackText(result),
      });
    },
    commission: async ({
      command, params, req, res,
    }) => {
      const query = parseBookCommissionQuery(params, command);
      const result = await setBookCommission(query);
      publisher.publish(PUBSUB_TOPIC_MISC, null, {
        logType: 'BookNFTCommissionUpdate',
        slackUserId: req.body.user_id,
        classId: query.classId,
        ...(query.ratios || { isReset: true }),
      });

      const { ratios } = result;
      const change = ratios
        ? `Platform: \`${ratios.platformCommissionRatio}\`, channel: \`${ratios.channelCommissionRatio}\``
        : 'Ratios cleared: a book takes the default commission again, merch none';
      res.json({
        response_type: 'in_channel',
        text: `Commission updated for *${escapeSlackText(result.className)}*\nClass ID: \`${result.classId}\`\n${change}`,
      });
    },
    metadata: async ({
      command, params, req, res,
    }) => {
      const query = parseBookMetadataQuery(params, command);
      const result = await setBookManualMetadata(query);
      if (query.action === 'set') {
        await updateAirtablePublicationRecord({ id: result.classId, [query.field]: query.value });
      }
      publisher.publish(PUBSUB_TOPIC_MISC, null, {
        logType: 'BookNFTManualMetadataUpdate',
        slackUserId: req.body.user_id,
        ...query,
      });

      const change = query.action === 'set'
        ? `\`${query.field}\` set to \`${escapeSlackText(query.value)}\`; refresh keeps it`
        : `\`${query.field}\` follows chain again from the next refresh`;
      res.json({
        response_type: 'in_channel',
        text: `${change} for *${escapeSlackText(result.className)}*\nClass ID: \`${result.classId}\`\nManual fields: ${result.manualMetadataFields.map((f) => `\`${f}\``).join(', ') || 'none'}`,
      });
    },
    help: ({ command, res }) => {
      res.json({
        response_type: 'ephemeral',
        text: `\`${command} approve <classId> ${BOOK_APPROVAL_USAGE}\` Approve or reject a book listing

Examples:
  \`${command} approve 0x1234...5678 \` - Approve for listing & ads (default)
  \`${command} approve 0x1234...5678  approve_with_ads\` - Approve for listing & ads
  \`${command} approve 0x1234...5678  approve_no_ads\` - Approve for listing (no ads)
  \`${command} approve 0x1234...5678  approve_hidden\` - Unlist; purchasable by URL only (no ads)
  \`${command} approve 0x1234...5678  pending_review\` - Hold for review; 404 to public until approved
  \`${command} approve 0x1234...5678  reject\` - Reject; 404 to public, owner & moderators excepted
  \`${command} approve 0x1234...5678  geoblock\` - Restrict purchase in HK & CN (default countries; approval flags untouched)
  \`${command} approve 0x1234...5678  geoblock JP\` - Restrict purchase in the given 2-letter ISO country (GB, not UK)
  \`${command} approve 0x1234...5678  geoblock HK,JP,GB\` - Restrict several countries; replaces the whole list, HK still implies CN
  \`${command} approve 0x1234...5678  clear_geoblock\` - Remove territory restriction (approval flags untouched)

\`${command} info ${BOOK_INFO_USAGE}\` Show one book listing's metadata, status and editions

Examples:
  \`${command} info 0x1234...5678\` - Look up by class ID
  \`${command} info https://${BOOK3_HOSTNAME}/store/0x1234...5678\` - Look up by store link

\`${command} list [asc|desc] [<flag>...] [owner:<wallet>] [limit:<n>]\` List ${BOOK_LIST_CHAIN}-chain book listings
Flags (combinable, all must match): \`${BOOK_LIST_FLAG_USAGE}\`
Newest first, ${BOOK_LIST_DEFAULT_LIMIT} results by default (limit max ${BOOK_LIST_MAX_LIMIT}). Legacy \`like\`-chain listings are never shown.

Examples:
  \`${command} list pending\` - Listings held for review
  \`${command} list geoblocked limit:50\` - Every territory-restricted listing
  \`${command} list noads asc\` - Listings with ads denied, oldest first
  \`${command} list aireview\` - Listings the AI pre-screen flagged for a human read

\`${getBookAdultOnlyUsage(command)}\` Turn adult only (isAdultOnly) on or off
On also denies ads. Off keeps ads denied; run \`approve_with_ads\` to re-enable.

Examples:
  \`${command} adult 0x1234...5678 on\` - Mark as adult only and deny ads
  \`${command} adult 0x1234...5678 off\` - Clear adult only (ads stay denied)

\`${getBookTippingUsage(command)}\` Turn tipping (isTippingEnabled) on or off for a priced book
Without a priceIndex, every edition is set. Tipping shows only on editions with isAllowCustomPrice on.

Examples:
  \`${command} tipping 0x1234...5678 on\` - Enable tipping on every edition
  \`${command} tipping 0x1234...5678 off 1\` - Disable tipping on edition #1 only

\`${getBookCommissionUsage(command)}\` Set a listing's commission ratios on the price paid
Platform is kept by 3ook.com on every order; channel goes to the affiliate only when \`from\` is one. With the 5% fee, they must not exceed 1.
Unset, a book takes the default commission and merch none; once either is set, the other counts as 0. \`reset\` unsets both.

Examples:
  \`${command} commission boox-go-7 0.3148 0\` - Keep 31.48%, pay affiliates nothing
  \`${command} commission boox-go-7 0.3148 0.1\` - Also pay affiliates 10%
  \`${command} commission 0x1234...5678 0 0\` - Take no commission on a book
  \`${command} commission 0x1234...5678 reset\` - Back to the default book commission

\`${getBookMetadataUsage(command)}\` Correct the listing name, subtitle (alternativeHeadline) or ISBN
A set field is kept on refresh until reset, so publish.3ook.com can prompt the publisher to sign it to chain.

Examples:
  \`${command} metadata 0x1234...5678 set isbn 978-626-653-162-5\` - Set the ISBN, stored without hyphens
  \`${command} metadata 0x1234...5678 set alternativeHeadline A Subtitle\` - Set the subtitle
  \`${command} metadata 0x1234...5678 reset name\` - Let refresh copy the name from chain again`,
      });
    },
  }, (command) => `Invalid command. Use \`${command} help\` for usage.`),
);

export default router;
