import { IS_TESTNET } from '../../../constant';
import { db, likeNFTBookUserCollection, FieldValue } from '../../firebase';
import { ValidationError } from '../../ValidationError';
import { TOOL_DAILY_LIMITS } from '../../../../config/config';
import { getTodayUTC } from '../arweave/quota';

// The deployed config.js overrides the repo one,
// so a newly added key reads as undefined in prod until ops adds it.
const DEFAULT_TOOL_DAILY_LIMITS = {
  docxParagraphs: 30000,
  docxReviews: 5,
  // About five books of 40 pages with pictures to judge; the test site converts many in a day.
  inddPages: IS_TESTNET ? 2000 : 200,
};

export type ToolName = keyof typeof DEFAULT_TOOL_DAILY_LIMITS;

// A reply that arrived was paid for, so the work sets keepQuotaCharged even when it is unusable.
export class ToolFailureError extends ValidationError {
  cause: unknown;

  keepQuotaCharged: boolean;

  constructor(message: string, status: number, cause: unknown, keepQuotaCharged: boolean) {
    super(message, status);
    this.cause = cause;
    this.keepQuotaCharged = keepQuotaCharged;
  }
}

export const getToolDailyLimit = (tool: ToolName): number => (
  (TOOL_DAILY_LIMITS as Partial<Record<ToolName, number>> | undefined)?.[tool]
    ?? DEFAULT_TOOL_DAILY_LIMITS[tool]
);

async function checkAndReserveToolQuota(
  wallet: string,
  tool: ToolName,
  amount: number,
): Promise<string> {
  const docRef = likeNFTBookUserCollection.doc(wallet);
  return db.runTransaction(async (t) => {
    const doc = await t.get(docRef);
    // Read after the snapshot on every attempt,
    // so a retry past midnight cannot overwrite the new day's count with a stale date.
    const today = getTodayUTC();
    const data = doc.data();
    const usage = data?.toolUsageDate === today ? { ...data.toolUsage } : {};
    const used = (usage[tool] || 0) + amount;
    const limit = getToolDailyLimit(tool);
    if (data?.isUnlimitedToolUsage !== true && used > limit) {
      throw new ValidationError('DAILY_QUOTA_EXCEEDED', 403);
    }
    const fields = {
      toolUsage: { ...usage, [tool]: used },
      toolUsageDate: today,
      lastUpdateTimestamp: FieldValue.serverTimestamp(),
    };
    // set() with merge deep-merges maps,
    // which would keep another tool's count from a previous day.
    if (doc.exists) {
      t.update(docRef, fields);
    } else {
      t.set(docRef, fields);
    }
    return today;
  });
}

async function rollbackToolQuota(
  wallet: string,
  tool: ToolName,
  amount: number,
  reservedDate: string,
): Promise<void> {
  const docRef = likeNFTBookUserCollection.doc(wallet);
  await db.runTransaction(async (t) => {
    const doc = await t.get(docRef);
    const data = doc.data();
    // Past midnight the reservation belongs to a day that has already reset,
    // and today's usage may already hold other requests.
    if (data?.toolUsageDate !== reservedDate) return;
    t.update(docRef, {
      [`toolUsage.${tool}`]: Math.max(0, (data.toolUsage?.[tool] || 0) - amount),
      lastUpdateTimestamp: FieldValue.serverTimestamp(),
    });
  });
}

// The rollback is best-effort: a failed one only overcharges the wallet.
export async function withReservedToolQuota<T>(
  wallet: string,
  tool: ToolName,
  amount: number,
  fn: () => Promise<T>,
): Promise<T> {
  const reservedDate = await checkAndReserveToolQuota(wallet, tool, amount);
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ToolFailureError && err.keepQuotaCharged) throw err;
    await rollbackToolQuota(wallet, tool, amount, reservedDate).catch((e) => {
      // eslint-disable-next-line no-console
      console.error('Failed to rollback tool quota', e);
    });
    throw err;
  }
}
