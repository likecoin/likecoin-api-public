import { Router } from 'express';
import { slackTokenChecker, slackCommandHandler } from '../../middleware/slack';
import {
  SLACK_COMMAND_TOKEN,
  USER_ALLOWED_CHANNEL_IDS,
  USER_ALLOWED_USER_IDS,
} from '../../../config/config';
import {
  formatPlusAffiliateListSlackText,
  getSlackAttachmentForMap,
} from '../../util/slack';
import {
  listPlusAffiliates,
  setUserPlusAffiliate,
  setUserVIPPlus,
  syncUserSubscription,
  linkSubscriptionToUser,
} from '../../util/api/plus/slack';

const router = Router();

router.post(
  '/plus',
  slackTokenChecker(SLACK_COMMAND_TOKEN, USER_ALLOWED_CHANNEL_IDS, USER_ALLOWED_USER_IDS),
  slackCommandHandler('/plus', {
    sync: async ({ command, params, res }) => {
      // /plus sync <evmWallet|subscriptionId>
      if (params.length < 1) {
        throw new Error(`Invalid params length. Usage: ${command} sync <evmWallet|subscriptionId>`);
      }

      const param = params[0];
      let data = {};

      if (param.startsWith('sub_')) {
        // It's a subscription ID
        data = { subscriptionId: param };
      } else if (param.startsWith('0x') && param.length === 42) {
        // It's an EVM wallet
        data = { evmWallet: param };
      } else {
        throw new Error('Invalid parameter. Must be either an evmWallet (0x...) or subscriptionId (sub_...)');
      }

      const result = await syncUserSubscription(data);

      const attachments = [
        getSlackAttachmentForMap('Sync Result', result),
      ];

      res.json({
        response_type: 'ephemeral',
        attachments,
      });
    },

    link: async ({ command, params, res }) => {
      // /plus link <subscriptionId> <evmWallet>
      if (params.length < 2) {
        throw new Error(`Invalid params length. Usage: ${command} link <subscriptionId> <evmWallet>`);
      }

      const subscriptionId = params[0];
      const evmWallet = params[1];

      if (!subscriptionId.startsWith('sub_')) {
        throw new Error('Invalid subscription ID format. Must start with "sub_"');
      }

      if (!evmWallet.startsWith('0x') || evmWallet.length !== 42) {
        throw new Error('Invalid EVM wallet format. Must be 42 characters starting with "0x"');
      }

      const result = await linkSubscriptionToUser(subscriptionId, evmWallet);

      const attachments = [
        getSlackAttachmentForMap('Link Result', result),
      ];

      res.json({
        response_type: 'ephemeral',
        attachments,
      });
    },

    affiliate: async ({ command, params, res }) => {
      const [subcommand] = params;
      if (subcommand === 'list') {
        // /plus affiliate list
        const entries = await listPlusAffiliates();
        res.json({
          response_type: 'ephemeral',
          text: formatPlusAffiliateListSlackText(entries),
        });
        return;
      }
      if (subcommand === 'set') {
        // /plus affiliate set <email|handle|userId|wallet> <affiliateHandle|affiliateUserId>
        if (params.length < 3) {
          throw new Error(`Invalid params length. Usage: ${command} affiliate set <email|handle|userId|wallet> <affiliateHandle|affiliateUserId>`);
        }
        const result = await setUserPlusAffiliate(params[1], params[2]);
        const voices = result.customVoices
          .map(({ name, language }) => `${name || '(unnamed)'} (${language || '?'})`);
        res.json({
          response_type: 'ephemeral',
          attachments: [getSlackAttachmentForMap('Affiliate Set Result', {
            user: result.user,
            previousPlusAffiliateFrom: result.previousPlusAffiliateFrom || '(none)',
            plusAffiliateFrom: result.plusAffiliateFrom,
            customVoices: voices.length ? voices : '(none)',
          })],
        });
        return;
      }
      throw new Error(`Invalid affiliate command. Usage: ${command} affiliate <list|set>`);
    },

    set: async ({ command, params, res }) => {
      // /plus set vip <email|handle|userId|wallet>
      if (params[0] !== 'vip' || params.length < 2) {
        throw new Error(`Invalid set command. Usage: ${command} set vip <email|handle|userId|wallet>`);
      }
      const result = await setUserVIPPlus(params[1]);
      res.json({
        response_type: 'ephemeral',
        attachments: [getSlackAttachmentForMap('VIP Plus Set Result', result)],
      });
    },

    help: ({ command, res }) => {
      res.json({
        response_type: 'ephemeral',
        text: `*Plus Legacy Member Management Commands*

\`${command} sync <evmWallet|subscriptionId>\`
Sync a Stripe subscription with proper evmWallet metadata. Can work with either:
- evmWallet (0x...): Find existing subscription for this wallet
- subscriptionId (sub_...): Update subscription metadata with wallet info

\`${command} link <subscriptionId> <evmWallet>\`
Create linkage between a Stripe subscription and an evmWallet.

\`${command} affiliate list\`
List active affiliates with their internal user ID, display name and voice count.

\`${command} affiliate set <email|handle|userId|wallet> <affiliateHandle|affiliateUserId>\`
Set the user's Plus affiliate, which decides whose custom voices they get. The affiliate must have an active config; its internal user ID is what gets stored.

\`${command} set vip <email|handle|userId|wallet>\`
Grant VIP Plus until 2046-06-30, outside Stripe and RevenueCat. Only for users without an active Plus (including trial, app and shared); an expired record is overwritten.

*Examples:*
\`${command} sync 0x1234567890abcdef1234567890abcdef12345678\`
\`${command} sync sub_1234567890abcdef\`
\`${command} link sub_1234567890abcdef 0x1234567890abcdef1234567890abcdef12345678\`
\`${command} affiliate list\`
\`${command} affiliate set reader@example.com karen\`
\`${command} affiliate set 0x1234567890abcdef1234567890abcdef12345678 karen\`
\`${command} set vip reader@example.com\``,
      });
    },
  }, (command) => `Invalid command. Use ${command} help for available commands.`),
);

export default router;
