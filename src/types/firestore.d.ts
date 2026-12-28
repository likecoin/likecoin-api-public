// Firestore collection document types
// These represent the raw data structures stored in Firestore collections

import type { Timestamp } from 'firebase-admin/firestore';
import type { UserCivicLikerProperties } from './user';
import type { NFTBookUserData } from './book';
import type { McpScope } from '../util/api/mcp/scopes';

export interface ConfigData {
  key: string;
  value: any;
  ts?: number;
  [key: string]: any;
}

export interface OAuthClientInfo {
  avatar?: string;
  audience?: string;
  description?: string;
  shortName?: string;
  displayName?: string;
  secret?: string;
  redirectWhiteList?: string[];
  scopeWhiteList?: string[];
  defaultScopes?: string[];
  domain?: string;
  platform?: string;
  isTrusted?: boolean;
}

export interface BookUserInfoResult {
  wallet: string;
  bookUserInfo: NFTBookUserData | null;
  likerUserInfo: UserCivicLikerProperties | null;
}

export interface OAuthCodeData {
  wallet: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  scopes: McpScope[];
  codeChallenge: string;
  resource: string;
  expiresAt: number;
  expireAt: Timestamp;
  grantId: string | null;
}

export interface OAuthGrantData {
  wallet: string;
  clientId: string;
  clientName: string;
  scopes: McpScope[];
  resource: string;
  accessTokenHash: string;
  accessTokenExpiresAt: number;
  refreshTokenHash: string;
  refreshTokenExpiresAt: number;
  refreshFamilyKey: string;
  expireAt: Timestamp;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}
