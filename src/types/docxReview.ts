import type { Timestamp } from 'firebase-admin/firestore';

export type DocxReviewFileKind = 'docx' | 'cover' | 'pdf' | 'epub' | 'details';

export interface DocxReviewFile {
  kind: DocxReviewFileKind;
  // As the author named it, for show only.
  name: string;
  size: number;
}

export interface DocxReviewData {
  wallet: string;
  status: 'uploading' | 'sent';
  files: DocxReviewFile[];
  // Kept only until the email is out, which then holds them.
  request?: { title: string; author: string; email: string; message: string };
  // One for each email sent, as a retry may send another; only the emails hold the tokens.
  tokenHashes: string[];
  // While a request is sending the email; past this time another may.
  sendingUntil?: Timestamp;
  downloads: { fileIndex: number; time: Timestamp }[];
  createdAt: Timestamp;
  sentAt?: Timestamp;
  // For a Firestore TTL policy.
  expireAt: Timestamp;
}
