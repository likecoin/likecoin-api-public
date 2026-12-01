import { Router } from 'express';
import { slackTokenChecker, slackCommandHandler } from '../../middleware/slack';
import {
  SLACK_COMMAND_TOKEN,
  USER_ALLOWED_CHANNEL_IDS,
  USER_ALLOWED_USER_IDS,
} from '../../../config/config';
import {
  getSlackAttachmentForMap,
} from '../../util/slack';
import { findUserDocByQuery, formatUserCivicLikerProperies } from '../../util/api/users';
import { getBookUserInfo } from '../../util/api/likernft/book/user';
import {
  getUserUnlimitedUploadUsage,
  parseUserUnlimitedUploadQuery,
  setUserUnlimitedSponsoredUpload,
} from '../../util/api/likernft/book/unlimitedUpload';
import { ValidationError } from '../../util/ValidationError';
import publisher from '../../util/gcloudPub';
import { PUBSUB_TOPIC_MISC } from '../../constant';

const router = Router();

// Defaults the flag to false so an existing book user shows the quota exemption
// state at a glance; without a book user doc there is no attachment at all.
async function getBookPressUserInfo(wallet: string) {
  const bookUser = await getBookUserInfo(wallet);
  if (!bookUser) return null;
  return {
    ...bookUser,
    isUnlimitedSponsoredUpload: bookUser.isUnlimitedSponsoredUpload === true,
  };
}

async function getUserInfo(req, res, query) {
  const { queryType, userDoc } = await findUserDocByQuery(query);
  let userInfo: any = {};
  if (queryType === 'likeWallet' || queryType === 'evmWallet') {
    const bookUser = await getBookPressUserInfo(query);
    if (bookUser) {
      userInfo.bookInfo = bookUser;
    }
  }
  if (!userDoc && !userInfo.bookInfo) throw new ValidationError(`User not found: ${query}`);
  if (userDoc) {
    const user = userDoc.id;
    userInfo = { user, ...userInfo };
    const userData = userDoc.data();
    if (!userData) throw new Error('USER_DATA_NOT_FOUND');
    const {
      evmWallet,
      likeWallet,
    } = userData;
    const walletQuery = evmWallet || likeWallet;
    if (walletQuery && !userInfo.bookInfo) {
      const bookUser = await getBookPressUserInfo(walletQuery);
      if (bookUser) {
        userInfo.bookInfo = {
          id: walletQuery,
          ...bookUser,
        };
      }
    }
    const civicInfo = formatUserCivicLikerProperies(userDoc);
    Object.assign(userInfo, userData, civicInfo);
  }
  const attachments: Array<ReturnType<typeof getSlackAttachmentForMap>> = [];
  if (userInfo.civicLiker) {
    attachments.push(getSlackAttachmentForMap('CivicLiker Info', userInfo.civicLiker));
    delete userInfo.civicLiker;
  }
  if (userInfo.likerPlus) {
    attachments.push(getSlackAttachmentForMap('Liker Plus Info', userInfo.likerPlus));
    delete userInfo.likerPlus;
  }
  if (userInfo.bookInfo) {
    attachments.push(getSlackAttachmentForMap('Book Press User Info', userInfo.bookInfo));
    delete userInfo.bookInfo;
  }
  attachments.unshift(getSlackAttachmentForMap('User Info', userInfo));

  res.json({
    response_type: 'ephemeral',
    attachments,
  });
}

const getUserCommand = async ({ params, req, res }) => {
  if (params.length < 1) {
    throw new Error('Invalid params length. Missing id.');
  }
  await getUserInfo(req, res, params.join(' '));
};

router.post(
  '/user',
  slackTokenChecker(SLACK_COMMAND_TOKEN, USER_ALLOWED_CHANNEL_IDS, USER_ALLOWED_USER_IDS),
  slackCommandHandler('/user', {
    get: getUserCommand,
    find: getUserCommand,
    'unlimited-upload': async ({
      command, params, req, res,
    }) => {
      const query = parseUserUnlimitedUploadQuery(params, command);
      const result = await setUserUnlimitedSponsoredUpload(query);
      await publisher.publish(PUBSUB_TOPIC_MISC, null, {
        logType: 'BookUserUnlimitedUploadUpdate',
        slackUserId: req.body.user_id,
        ...result,
      });
      res.json({
        response_type: 'ephemeral',
        attachments: [getSlackAttachmentForMap('Unlimited Upload Set Result', result)],
      });
    },
    help: ({ command, res }) => {
      res.json({
        response_type: 'ephemeral',
        text: `\`${command} get \${handle or liker id}\` Get user info e.g. \`${command} get likerid\`
\`${command} find \${param}\` Find user by email/wallet/cosmosWallet e.g. \`${command} find team@like.co\`
\`${getUserUnlimitedUploadUsage(command)}\` Exempt user's wallet from daily Arweave sponsored upload limits (isUnlimitedSponsoredUpload) e.g. \`${command} unlimited-upload team@like.co on\``,
      });
    },
  }),
);

export default router;
