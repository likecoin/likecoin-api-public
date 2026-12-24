import { checksumAddress } from 'viem';

import { FieldValue, likeNFTBookUserCollection } from '../../../firebase';
import { findUserDocByQuery } from '../../users';
import { ValidationError } from '../../../ValidationError';
import { isValidLikeAddress } from '../../../cosmos';
import { isValidEVMAddress } from '../../../evm';

type ToggleQuery<K extends string> = { query: string } & Record<K, boolean>;
type ToggleResult<K extends string> = { user: string | null; wallet: string } & Record<K, boolean>;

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

async function resolveUserWallet(query: string) {
  const { userDoc } = await findUserDocByQuery(query);
  const userData = userDoc?.data();
  if (!userDoc || !userData || userData.isDeleted) {
    throw new ValidationError(`User not found: ${query}`);
  }
  const wallet = userData.evmWallet || userData.likeWallet;
  if (!wallet) {
    throw new ValidationError(`User ${userDoc.id} has no wallet`);
  }
  return { user: userDoc.id, wallet };
}

// A wallet can sign in to the tools without a Liker account,
// so the address alone keys its quota, in the checksum form the login token carries.
async function resolveToolsWallet(query: string) {
  if (!isValidEVMAddress(query)) return resolveUserWallet(query);
  const wallet = checksumAddress(query as `0x${string}`);
  const { userDoc } = await findUserDocByQuery(wallet);
  const user = userDoc && !userDoc.data()?.isDeleted ? userDoc.id : null;
  return { user, wallet };
}

async function setBookFlags<K extends string>(
  { user, wallet }: { user: string | null; wallet: string },
  flags: Record<K, boolean>,
): Promise<ToggleResult<K>> {
  await likeNFTBookUserCollection.doc(wallet).set({
    ...flags,
    lastUpdateTimestamp: FieldValue.serverTimestamp(),
  }, { merge: true });
  return { user, wallet, ...flags };
}

// Exempts the wallet from the daily Arweave sponsored upload limits;
// usage still accumulates (see arweave/quota.ts).
export async function setUserUnlimitedSponsoredUpload({
  query,
  isUnlimitedSponsoredUpload,
}: UserUnlimitedUploadQuery): Promise<UserUnlimitedUploadResult> {
  return setBookFlags(await resolveUserWallet(query), { isUnlimitedSponsoredUpload });
}

// Exempts the wallet from the daily tool limits;
// usage still accumulates (see tools/quota.ts).
export async function setUserUnlimitedToolUsage({
  query,
  isUnlimitedToolUsage,
}: UserUnlimitedToolsQuery): Promise<UserUnlimitedToolsResult> {
  const target = await resolveToolsWallet(query);
  // The tools reject Like wallet logins, so an exemption on one would never apply.
  if (isValidLikeAddress(target.wallet)) {
    throw new ValidationError(`Like wallet is not supported for tools: ${target.wallet}`);
  }
  return setBookFlags(target, { isUnlimitedToolUsage });
}
