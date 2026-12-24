export const { IS_TESTNET } = process.env;

export const HOST = process.env.HOST || '127.0.0.1';
export const PORT = process.env.PORT || '3000';

export const TEST_MODE = process.env.NODE_ENV !== 'production' || process.env.CI;

export const ETH_NETWORK_NAME = IS_TESTNET ? 'rinkeby' : 'mainnet';

export const MIN_USER_ID_LENGTH = 5;

export const MAX_USER_ID_LENGTH = 20;

export const PUBSUB_TOPIC_MISC = 'misc';

export const PUBSUB_TOPIC_WNFT = 'wnft';

export const EXTERNAL_HOSTNAME = process.env.EXTERNAL_HOSTNAME || (IS_TESTNET ? 'rinkeby.like.co' : 'like.co');

export const INTERNAL_HOSTNAME = `${HOST}:${PORT}`;

export const API_HOSTNAME = IS_TESTNET ? 'api.rinkeby.like.co' : 'api.like.co';

export const NFT_BOOKSTORE_HOSTNAME = IS_TESTNET ? 'publish.sepolia.3ook.com' : 'publish.3ook.com';

export const API_EXTERNAL_HOSTNAME = process.env.API_EXTERNAL_HOSTNAME || `api.${EXTERNAL_HOSTNAME}`;

export const FILES_HOSTNAME = IS_TESTNET ? 'files-testnet.3ook.com' : 'files.3ook.com';
export const BOOK3_HOSTNAME = IS_TESTNET ? 'sepolia.3ook.com' : '3ook.com';
export const BOOK3_CART_PAGES = ['list', 'checkout'];

export const TRANSACTION_QUERY_LIMIT = 10;

export const KNOWN_EMAIL_HOSTS = [
  'gmail.com',
  'googlemail.com',
  'hotmail.com',
  'outlook.com',
  'yahoo.com',
  'yahoo.com.tw',
  'yahoo.com.hk',
  'protonmail.com',
  'qq.com',
  'vip.qq.com',
  'sina.com',
  '163.com',
  'privaterelay.appleid.com',
  'icloud.com',
];

// Gmail-family domains ignore dots in the local part, so dots are stripped when
// normalizing. Other providers treat dots as significant and must keep them.
export const NORMALIZABLE_EMAIL_HOSTS = ['gmail.com', 'googlemail.com'];

// Providers where "+tag" subaddressing routes to the base mailbox. The +tag is
// dropped when normalizing, and normalizedEmail is trusted for account matching
// on these domains. Excludes providers without it (e.g. Yahoo uses hyphens).
export const PLUS_ADDRESSING_EMAIL_HOSTS = [
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'icloud.com',
  'me.com',
  'mac.com',
  'fastmail.com',
];

export const SUPPORTED_AVATAR_TYPE = new Set([
  'jpg',
  'png',
  'gif',
  'webp',
  'tif',
  'bmp',
]);

export const BOOK_REJECTED_STATUS = 'rejected';

// 404 body distinguishing a withheld listing (pending review or rejected) from one never listed.
// Compared across services, so it must not drift.
export const BOOK_PENDING_REVIEW_ERROR = 'BOOK_PENDING_REVIEW';

export const AVATAR_DEFAULT_PATH = 'https://static.like.co/likecoin_de-portrait.jpg';

export const DEFAULT_AVATAR_SIZE = 400;

export const ONE_HOUR_IN_S = 3600;
export const ONE_DAY_IN_S = 86400;
export const ONE_MINUTE_IN_MS = 60000;
export const ONE_DAY_IN_MS = 86400000;
export const CIVIC_LIKER_START_DATE = 1546272000000; // 2019-01-01T00:00:00+0800
export const SUBSCRIPTION_GRACE_PERIOD = 0 * ONE_DAY_IN_MS;
// Stripe charges a renewal about an hour after the period ends, and invoice.paid
// only then extends the record. Bridge that gap while the subscription is active.
export const STRIPE_RENEWAL_GRACE_PERIOD = ONE_DAY_IN_MS;
// Store renewals (e.g. App Store) can arrive before currentPeriodStart.
// Allow early access within this tolerance to avoid a temporary access gap.
export const RENEWAL_LEAD_TOLERANCE = 7 * ONE_DAY_IN_MS;

export const COMMON_COOKIE_OPTION = {
  maxAge: 31556926000, // 365d
  secure: !TEST_MODE,
  httpOnly: true,
};

export const AUTH_COOKIE_OPTION = {
  ...COMMON_COOKIE_OPTION,
  domain: TEST_MODE ? undefined : '.like.co',
  sameSite: TEST_MODE ? false : 'lax',
};

export const BUTTON_COOKIE_OPTION = {
  ...COMMON_COOKIE_OPTION,
  domain: TEST_MODE ? undefined : `.${IS_TESTNET ? 'rinkeby.' : ''}like.co`,
  sameSite: TEST_MODE ? false : 'none',
};

// TODO: duplicate with ../../constant.js
export const W3C_EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

export const KICKBOX_DISPOSIBLE_API = 'https://open.kickbox.com/v1/disposable';

export const COINGECKO_AR_LIKE_PRICE_API = 'https://api.coingecko.com/api/v3/simple/price?ids=arweave,polygon-ecosystem-token,likecoin-2&vs_currencies=usd';

export const WRITING_NFT_COLLECTION_ID = 'likerland_writing_nft';

export const NFT_GEM_COLOR = [
  '#F7F7F7',
  '#EBEBEB',
  '#EBEBEB',
  '#EBEBEB',
  '#D0D0D0',
  '#D0D0D0',
  '#50E3C2',
  '#50E3C2',
  '#6CCAFF',
  '#6CCAFF',
  '#FDAFFF',
  '#FDAFFF',
  '#FFD748',
  '#FFD748',
  '#FF6464',
  '#C0E1FF',
];

export const FIRESTORE_IN_QUERY_LIMIT = 10;

// Firestore rejects queries with more than 30 disjunctions; every `in` value counts as one.
export const FIRESTORE_QUERY_DISJUNCTION_LIMIT = 30;

export const NFT_BOOK_DEFAULT_FROM_CHANNEL = 'liker_land';

export const MAXIMUM_CUSTOM_PRICE_IN_DECIMAL = 99999999;

export const STRIPE_PAYMENT_INTENT_EXPAND_OBJECTS = [
  'latest_charge.balance_transaction',
  'latest_charge.application_fee',
];

export const CUSTOMER_SERVICE_URL = 'mailto:cs@3ook.com';
export const CUSTOMER_SERVICE_EMAIL = '"3ook.com" <cs@3ook.com>';
export const SALES_EMAIL = '"3ook.com Sales Team" <sales@3ook.com>';
export const PUBLISH_EMAIL = '"3ook.com Publishing" <publish@3ook.com>';
// SES only accepts ASCII in Source, so a non-ASCII display name
// must be an RFC 2047 encoded-word.
export const SYSTEM_EMAIL = `=?UTF-8?B?${Buffer.from('3ook.com 店員').toString('base64')}?= <cs@3ook.com>`;

export const LIKER_LAND_WAIVED_CHANNEL = 'liker_land_waived';

export const ARWEAVE_GATEWAY = 'https://gateway.irys.xyz';
// Irys first: it is the bundler we upload through, so it serves fresh uploads
// without propagation lag. Fallback order is irrelevant to membership checks.
export const ARWEAVE_GATEWAYS = [`${ARWEAVE_GATEWAY}/`, 'https://arweave.net/'];

export const STATIC_THUMBNAIL_ENDPOINT = 'https://static.like.co/thumbnail/';

export const MIN_BOOK_PRICE_DECIMAL = 90; // 0.90 USD
export const NFT_BOOK_TEXT_LOCALES = ['zh', 'en'];
export const NFT_BOOK_TEXT_DEFAULT_LOCALE = NFT_BOOK_TEXT_LOCALES[0];

export const CACHE_BUCKET = IS_TESTNET ? 'liker-land-ebook-cache-dev' : 'liker-land-ebook-cache-main';
export const MAX_PNG_FILE_SIZE = 1 * 1024 * 1024; // 1MB

export const PLUS_MONTHLY_PRICE = 9.99;
export const PLUS_YEARLY_PRICE = 99.99;
export const PLUS_CIVIC_MONTHLY_PRICE = 99.99;
export const PLUS_CIVIC_YEARLY_PRICE = 999.99;

// Civic-tier benefit: revocable shared-membership seats. A seat is held by a
// pending or claimed invite; member access follows the giver's own Civic
// subscription lifecycle (see src/util/api/plus/sharedMember.ts).
export const SHARED_MEMBER_SEATS = 9;

// Subscription tiers. Civic is a superset of Plus: a Civic member always reads
// as isLikerPlus, with `tier` as the discriminator. Named LIKER_PLUS_TIERS (not
// "civic*") to stay distinct from the legacy Civic Liker program fields.
export const LIKER_PLUS_TIERS = ['plus', 'civic'] as const;
export type LikerPlusTier = typeof LIKER_PLUS_TIERS[number];

export const SUPPORTED_PLUS_CURRENCIES = ['usd', 'hkd', 'twd'] as const;
export type SupportedPlusCurrency = typeof SUPPORTED_PLUS_CURRENCIES[number];

export const SUPPORTED_CHECKOUT_UI_MODES = ['hosted', 'embedded'] as const;
export type SupportedCheckoutUIMode = typeof SUPPORTED_CHECKOUT_UI_MODES[number];

export const PLUS_PAID_TRIAL_PERIOD_DAYS_THRESHOLD = 7;
export const PLUS_PAID_TRIAL_PRICE = 1;
// Christmas campaign: paid-length trials are free from 2026-12-14 to 2026-12-31 HKT,
// so the campaign starts and ends without a deploy.
// Keep in lockstep with 3ook-com's shared/utils/pricing.ts.
export const PLUS_FREE_TRIAL_FROM = '2026-12-14T00:00:00+08:00';
export const PLUS_FREE_TRIAL_UNTIL = '2027-01-01T00:00:00+08:00';

export const CHAIN_EXPLORER_URL = IS_TESTNET ? 'https://sepolia.basescan.org' : 'https://basescan.org';

// ISO 3166-1 alpha-2. Kept in lockstep with 3ook-com's shared/constants/country-codes.json,
// which the storefront geo gate matches against — a code missing there enforces nothing.
export const ISO_ALPHA2_COUNTRY_CODES = new Set([
  'AF', 'AX', 'AL', 'DZ', 'AS', 'AD', 'AO', 'AI', 'AQ', 'AG', 'AR', 'AM', 'AW', 'AU', 'AT',
  'AZ', 'BS', 'BH', 'BD', 'BB', 'BY', 'BE', 'BZ', 'BJ', 'BM', 'BT', 'BO', 'BQ', 'BA', 'BW',
  'BV', 'BR', 'IO', 'BN', 'BG', 'BF', 'BI', 'CV', 'KH', 'CM', 'CA', 'KY', 'CF', 'TD', 'CL',
  'CN', 'CX', 'CC', 'CO', 'KM', 'CG', 'CD', 'CK', 'CR', 'CI', 'HR', 'CU', 'CW', 'CY', 'CZ',
  'DK', 'DJ', 'DM', 'DO', 'EC', 'EG', 'SV', 'GQ', 'ER', 'EE', 'SZ', 'ET', 'FK', 'FO', 'FJ',
  'FI', 'FR', 'GF', 'PF', 'TF', 'GA', 'GM', 'GE', 'DE', 'GH', 'GI', 'GR', 'GL', 'GD', 'GP',
  'GU', 'GT', 'GG', 'GN', 'GW', 'GY', 'HT', 'HM', 'VA', 'HN', 'HK', 'HU', 'IS', 'IN', 'ID',
  'IR', 'IQ', 'IE', 'IM', 'IL', 'IT', 'JM', 'JP', 'JE', 'JO', 'KZ', 'KE', 'KI', 'KP', 'KR',
  'KW', 'KG', 'LA', 'LV', 'LB', 'LS', 'LR', 'LY', 'LI', 'LT', 'LU', 'MO', 'MG', 'MW', 'MY',
  'MV', 'ML', 'MT', 'MH', 'MQ', 'MR', 'MU', 'YT', 'MX', 'FM', 'MD', 'MC', 'MN', 'ME', 'MS',
  'MA', 'MZ', 'MM', 'NA', 'NR', 'NP', 'NL', 'NC', 'NZ', 'NI', 'NE', 'NG', 'NU', 'NF', 'MK',
  'MP', 'NO', 'OM', 'PK', 'PW', 'PS', 'PA', 'PG', 'PY', 'PE', 'PH', 'PN', 'PL', 'PT', 'PR',
  'QA', 'RE', 'RO', 'RU', 'RW', 'BL', 'SH', 'KN', 'LC', 'MF', 'PM', 'VC', 'WS', 'SM', 'ST',
  'SA', 'SN', 'RS', 'SC', 'SL', 'SG', 'SX', 'SK', 'SI', 'SB', 'SO', 'ZA', 'GS', 'SS', 'ES',
  'LK', 'SD', 'SR', 'SJ', 'SE', 'CH', 'SY', 'TW', 'TJ', 'TZ', 'TH', 'TL', 'TG', 'TK', 'TO',
  'TT', 'TN', 'TR', 'TM', 'TC', 'TV', 'UG', 'UA', 'AE', 'GB', 'US', 'UM', 'UY', 'UZ', 'VU',
  'VE', 'VN', 'VG', 'VI', 'WF', 'EH', 'YE', 'ZM', 'ZW',
]);

// Stripe's checkout `allowed_countries` (its `AllowedCountry` type) is ISO minus
// sanctioned states and US outlying areas, plus three non-ISO destinations. Its
// `ZZ` (unknown) is left out: it names no territory a parcel can ship to.
const STRIPE_UNSHIPPABLE_COUNTRY_CODES = new Set([
  'AS', 'CX', 'CC', 'CU', 'HM', 'IR', 'KP', 'MH', 'FM', 'NF', 'MP', 'PW', 'SY', 'UM', 'VI',
]);
export const STRIPE_SHIPPING_COUNTRY_CODES = new Set([
  ...[...ISO_ALPHA2_COUNTRY_CODES].filter((c) => !STRIPE_UNSHIPPABLE_COUNTRY_CODES.has(c)),
  'AC', 'TA', 'XK',
]);
