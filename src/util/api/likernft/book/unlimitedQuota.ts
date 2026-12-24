import { FieldValue, likeNFTBookUserCollection } from '../../../firebase';
import { findUserDocByQuery } from '../../users';
import { ValidationError } from '../../../ValidationError';

type ToggleQuery<K extends string> = { query: string } & Record<K, boolean>;
type ToggleResult<K extends string> = { user: string; wallet: string } & Record<K, boolean>;

export type UserUnlimitedUploadQuery = ToggleQuery<'isUnlimitedSponsoredUpload'>;
export type UserUnlimitedUploadResult = ToggleResult<'isUnlimitedSponsoredUpload'>;
export type UserUnlimitedToolsQuery = ToggleQuery<'isUnlimitedToolUsage'>;
export type UserUnlimitedToolsResult = ToggleResult<'isUnlimitedToolUsage'>;

const getToggleUsage = (command: string, subcommand: string) => `${command} ${subcommand} <email|handle|userId|wallet> <on|off>`;

export const getUserUnlimitedUploadUsage = (command: string) => getToggleUsage(command, 'unlimited-upload');

export const getUserUnlimitedToolsUsage = (command: string) => getToggleUsage(command, 'unlimited-tools');

function parseToggleQuery(params: string[], usage: string) {
  const [query, toggle, ...rest] = params;
  if (!query || !toggle || rest.length) {
    throw new Error(`Invalid params. Usage: ${usage}`);
  }
  const normalizedToggle = toggle.toLowerCase();
  if (normalizedToggle !== 'on' && normalizedToggle !== 'off') {
    throw new Error(`Invalid toggle: ${toggle}. Must be on or off`);
  }
  return { query, isOn: normalizedToggle === 'on' };
}

export function parseUserUnlimitedUploadQuery(
  params: string[],
  command: string,
): UserUnlimitedUploadQuery {
  const { query, isOn } = parseToggleQuery(params, getUserUnlimitedUploadUsage(command));
  return { query, isUnlimitedSponsoredUpload: isOn };
}

export function parseUserUnlimitedToolsQuery(
  params: string[],
  command: string,
): UserUnlimitedToolsQuery {
  const { query, isOn } = parseToggleQuery(params, getUserUnlimitedToolsUsage(command));
  return { query, isUnlimitedToolUsage: isOn };
}

async function setUserBookFlags<K extends string>(
  query: string,
  flags: Record<K, boolean>,
): Promise<ToggleResult<K>> {
  const { userDoc } = await findUserDocByQuery(query);
  const userData = userDoc?.data();
  if (!userDoc || !userData || userData.isDeleted) {
    throw new ValidationError(`User not found: ${query}`);
  }
  const wallet = userData.evmWallet || userData.likeWallet;
  if (!wallet) {
    throw new ValidationError(`User ${userDoc.id} has no wallet`);
  }
  await likeNFTBookUserCollection.doc(wallet).set({
    ...flags,
    lastUpdateTimestamp: FieldValue.serverTimestamp(),
  }, { merge: true });
  return { user: userDoc.id, wallet, ...flags };
}

// Exempts the wallet from the daily Arweave sponsored upload limits;
// usage still accumulates (see arweave/quota.ts).
export function setUserUnlimitedSponsoredUpload({
  query,
  isUnlimitedSponsoredUpload,
}: UserUnlimitedUploadQuery): Promise<UserUnlimitedUploadResult> {
  return setUserBookFlags(query, { isUnlimitedSponsoredUpload });
}

// Exempts the wallet from the daily tool limits;
// usage still accumulates (see tools/quota.ts).
export function setUserUnlimitedToolUsage({
  query,
  isUnlimitedToolUsage,
}: UserUnlimitedToolsQuery): Promise<UserUnlimitedToolsResult> {
  return setUserBookFlags(query, { isUnlimitedToolUsage });
}
