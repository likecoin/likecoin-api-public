import { createHash, randomBytes, randomInt } from 'crypto';

import {
  API_EXTERNAL_HOSTNAME,
  IS_TESTNET,
  NFT_BOOKSTORE_HOSTNAME,
} from '../../../../constant';
import {
  db, docxReviewCollection, FieldValue, Timestamp,
} from '../../../firebase';
import {
  deleteDocxReviewObject,
  getDocxReviewDownloadUrl,
  getDocxReviewObject,
  hasDocxReviewBucket,
  startDocxReviewUpload,
} from '../../../gcloudStorage';
import { sendDocxReviewEmail } from '../../../ses';
import { ValidationError } from '../../../ValidationError';
import type { DocxReviewData, DocxReviewFile } from '../../../../types/docxReview';
import type { DocxReviewBody } from './schemas';

const DAY_MS = 24 * 60 * 60 * 1000;
// As long as the bucket keeps the files.
const RETENTION_MS = 90 * DAY_MS;
// The session URL that GCS gives is good for a week.
const UPLOAD_WINDOW_MS = 6 * DAY_MS;
// How long one request has to send the email before another may take over from it.
const SEND_LEASE_MS = 5 * 60 * 1000;
const MAX_DOWNLOADS_KEPT = 500;
const STORAGE_CONCURRENCY = 10;

// Without the letters and digits that are read for one another, as the author may quote it.
const ID_LETTERS = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
const createId = () => Array.from({ length: 10 }, () => ID_LETTERS[randomInt(ID_LETTERS.length)]).join('');

export const isDocxReviewEnabled = () => !!docxReviewCollection && hasDocxReviewBucket();

function reviewRef(id: string) {
  if (!docxReviewCollection) throw new ValidationError('DOCX_REVIEW_NOT_CONFIGURED', 501);
  return docxReviewCollection.doc(id);
}

const isLastOf = ({ tokenHashes }: DocxReviewData, hash: string) => (
  tokenHashes[tokenHashes.length - 1] === hash
);

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

// Made of our own parts only: a path never holds anything the browser sent.
const objectPathOf = (id: string, index: number, { kind }: DocxReviewFile) => `reviews/${id}/${index}-${kind}`;

async function mapFiles<T, R>(items: T[], fn: (item: T, index: number) => Promise<R>) {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += STORAGE_CONCURRENCY) {
    // eslint-disable-next-line no-await-in-loop
    results.push(...await Promise.all(
      items.slice(i, i + STORAGE_CONCURRENCY).map((item, n) => fn(item, i + n)),
    ));
  }
  return results;
}

// GCS answers the uploads for this origin only.
function getUploadOrigin(requestOrigin?: string): string {
  if (IS_TESTNET && requestOrigin === 'http://localhost:3000') return requestOrigin;
  return `https://${NFT_BOOKSTORE_HOSTNAME}`;
}

export async function createDocxReview(
  wallet: string,
  { files, ...request }: DocxReviewBody,
  requestOrigin?: string,
): Promise<{ id: string; uploadUrls: string[] }> {
  const id = createId();
  const ref = reviewRef(id);
  const createdAt = Timestamp.now();
  const origin = getUploadOrigin(requestOrigin);
  let uploadUrls: string[];
  try {
    uploadUrls = await mapFiles(files, (file, index) => (
      startDocxReviewUpload(objectPathOf(id, index, file), file.size, origin)
    ));
  } catch {
    // The error may quote an upload URL, so it goes no further.
    throw new ValidationError('DOCX_REVIEW_STORAGE_FAILED', 502);
  }
  await ref.create({
    wallet,
    status: 'uploading',
    files,
    request,
    tokenHashes: [],
    downloads: [],
    createdAt,
    expireAt: Timestamp.fromMillis(createdAt.toMillis() + RETENTION_MS),
  });
  return { id, uploadUrls };
}

// Checks what the bucket really holds; a file of another size than declared is deleted.
async function checkUploads(id: string, files: DocxReviewFile[]) {
  const states = await mapFiles(files, async (file, index) => {
    const path = objectPathOf(id, index, file);
    const object = await getDocxReviewObject(path);
    if (!object) return 'missing';
    if (object.size === file.size) return 'ok';
    await deleteDocxReviewObject(path, object.generation);
    return 'mismatched';
  });
  if (states.includes('mismatched')) throw new ValidationError('DOCX_REVIEW_SIZE_MISMATCH', 400);
  const missing = states.flatMap((state, index) => (state === 'missing' ? [index] : []));
  if (missing.length) throw new ValidationError('DOCX_REVIEW_INCOMPLETE', 409, { missing });
}

// Lets the author try again at once, unless another request has taken over since.
async function releaseSend(ref: ReturnType<typeof reviewRef>, tokenHash: string) {
  try {
    await db.runTransaction(async (t) => {
      const latest = (await t.get(ref)).data() as DocxReviewData;
      if (isLastOf(latest, tokenHash)) {
        t.update(ref, { sendingUntil: FieldValue.delete() });
      }
    });
  } catch {
    // It runs out by itself.
  }
}

/**
 * Once every file has arrived, tells the team. The email goes out before the request
 * is marked as sent: a failure in between sends another on the author's next try, not none.
 * Only one request at a time may send; `sendingUntil` runs out should that one die.
 */
export async function completeDocxReview(wallet: string, id: string): Promise<{ id: string }> {
  const ref = reviewRef(id);
  const data = (await ref.get()).data();
  if (!data || data.wallet !== wallet) throw new ValidationError('DOCX_REVIEW_NOT_FOUND', 404);
  if (data.status === 'sent') return { id };
  if (!data.request || Date.now() > data.createdAt.toMillis() + UPLOAD_WINDOW_MS) {
    throw new ValidationError('DOCX_REVIEW_EXPIRED', 410);
  }
  await checkUploads(id, data.files);

  const token = randomBytes(32).toString('base64url');
  const tokenHash = hashOf(token);
  const isOurs = await db.runTransaction(async (t) => {
    const latest = (await t.get(ref)).data() as DocxReviewData;
    if (latest.status === 'sent') return false;
    // Firestore may run this again after a commit whose answer was lost.
    if (isLastOf(latest, tokenHash)) return true;
    if (latest.sendingUntil && latest.sendingUntil.toMillis() > Date.now()) {
      throw new ValidationError('DOCX_REVIEW_SENDING', 409);
    }
    t.update(ref, {
      // Added to, not replaced, so that the links of an email already sent go on working.
      tokenHashes: [...latest.tokenHashes, tokenHash],
      sendingUntil: Timestamp.fromMillis(Date.now() + SEND_LEASE_MS),
    });
    return true;
  });
  if (!isOurs) return { id };
  try {
    try {
      await sendDocxReviewEmail({
        id,
        wallet,
        ...data.request,
        files: data.files.map(({ name, size }, index) => ({
          name,
          size,
          // After the hash, so that no server or proxy sees the token in a request line.
          url: `https://${API_EXTERNAL_HOSTNAME}/likernft/book/docx/review/${id}/files/${index}#${token}`,
        })),
        expireDate: data.expireAt.toDate().toISOString().slice(0, 10),
      });
    } catch {
      // Not passed on: an SDK error may hold the message, and the links in it.
      throw new ValidationError('DOCX_REVIEW_EMAIL_FAILED', 502);
    }
    await ref.update({
      status: 'sent',
      sentAt: Timestamp.now(),
      request: FieldValue.delete(),
      sendingUntil: FieldValue.delete(),
    } as any);
  } catch (err) {
    await releaseSend(ref, tokenHash);
    throw err;
  }
  return { id };
}

export async function openDocxReviewFile(
  id: string,
  index: number,
  token: string,
): Promise<{ url: string }> {
  const ref = reviewRef(id);
  const data = (await ref.get()).data();
  const file = data?.files[index];
  // One answer for all of these, so that it tells nothing about which requests there are.
  if (!data || !file || !data.tokenHashes.includes(hashOf(token))) {
    throw new ValidationError('DOCX_REVIEW_LINK_INVALID', 404);
  }
  if (Date.now() > data.expireAt.toMillis()) {
    throw new ValidationError('DOCX_REVIEW_EXPIRED', 410);
  }
  const url = await getDocxReviewDownloadUrl(objectPathOf(id, index, file), file.name);
  await db.runTransaction(async (t) => {
    const { downloads } = (await t.get(ref)).data() as DocxReviewData;
    t.update(ref, {
      downloads: [...downloads, { fileIndex: index, time: Timestamp.now() }]
        .slice(-MAX_DOWNLOADS_KEPT),
    });
  });
  return { url };
}
