const config = {};

config.FIRESTORE_USER_ROOT = process.env.FIRESTORE_USER_ROOT;
config.FIRESTORE_TX_ROOT = process.env.FIRESTORE_TX_ROOT;
config.FIRESTORE_CONFIG_ROOT = process.env.FIRESTORE_CONFIG_ROOT;
config.FIRESTORE_LIKER_NFT_ROOT = process.env.FIRESTORE_LIKER_NFT_ROOT;
config.FIRESTORE_LIKER_NFT_BOOK_CART_ROOT = process.env.FIRESTORE_LIKER_NFT_BOOK_CART_ROOT;
config.FIRESTORE_LIKER_NFT_BOOK_CMS_TAG_ROOT = process.env.FIRESTORE_LIKER_NFT_BOOK_CMS_TAG_ROOT;
config.FIRESTORE_LIKER_NFT_BOOK_ROOT = process.env.FIRESTORE_LIKER_NFT_BOOK_ROOT;
config.FIRESTORE_LIKER_NFT_BOOK_USER_ROOT = process.env.FIRESTORE_LIKER_NFT_BOOK_USER_ROOT;
config.FIRESTORE_LIKER_PLUS_GIFT_CART_ROOT = process.env.FIRESTORE_LIKER_PLUS_GIFT_CART_ROOT;
config.FIRESTORE_OAUTH_CLIENT_ROOT = process.env.FIRESTORE_OAUTH_CLIENT_ROOT;
config.FIRESTORE_LIKER_ID_HANDLE_ROOT = process.env.FIRESTORE_LIKER_ID_HANDLE_ROOT;
config.FIRESTORE_ISCN_ARWEAVE_TX_ROOT = process.env.FIRESTORE_ISCN_ARWEAVE_TX_ROOT;
config.FIREBASE_STORAGE_BUCKET = process.env.FIREBASE_STORAGE_BUCKET;

config.COSMOS_LCD_INDEXER_ENDPOINT = 'https://node.testnet.like.co';
config.COSMOS_LCD_ENDPOINT = 'https://node.testnet.like.co';
config.COSMOS_RPC_ENDPOINT = 'https://node.testnet.like.co/rpc/';
config.COSMOS_CHAIN_ID = 'likecoin-public-testnet-5';
config.COSMOS_DENOM = 'nanoekil';
config.NFT_RPC_ENDPOINT = 'https://node.testnet.like.co/rpc/';

config.LIKE_NFT_EVM_INDEXER_API = 'https://indexer-sepolia.v3.like.co/protocol/api';
config.LIKE_NFT_EVM_INDEXER_API_KEY = '';

config.EVM_RPC_ENDPOINT_OVERRIDE = '';
config.EVM_BASE_FEE_MULTIPLIER = 3;
// LIKE v3 shares one address on mainnet and Base Sepolia, so this stays empty.
// Only set it to point token calls at a different deployment.
config.LIKE_COIN_V3_ADDRESS_OVERRIDE = '';

// Alchemy Gas Manager (sponsored gas for Magic Link users via EIP-7702).
// The webhook secret guards the custom-rules endpoint Alchemy POSTs to; it is
// embedded in the configured webhookUrl path (Alchemy sends no auth header).
config.ALCHEMY_GAS_POLICY_ID = process.env.ALCHEMY_GAS_POLICY_ID || '';
config.ALCHEMY_SPONSORSHIP_WEBHOOK_SECRET = process.env.ALCHEMY_SPONSORSHIP_WEBHOOK_SECRET || '';

config.LIKER_PLUS_TRIAL_CONVERSION_RATE = 0.5;
config.LIKER_PLUS_LTV = 100;
config.LIKER_PLUS_PRODUCT_ID = '';
config.LIKER_PLUS_20_COUPON_ID = '';
config.LIKER_PLUS_MONTHLY_PRICE_ID = '';
config.LIKER_PLUS_YEARLY_PRICE_ID = '';
config.LIKER_PLUS_GIFT_MONTHLY_PRICE_ID = '';
config.LIKER_PLUS_GIFT_YEARLY_PRICE_ID = '';
config.LIKER_PLUS_BOOK_PROMO_COUPON_CODE = '';
// Civic tier (above Plus). Empty ids leave Civic checkout/webhook paths inert
// until the Stripe product and prices are created and configured.
config.LIKER_PLUS_CIVIC_PRODUCT_ID = '';
config.LIKER_PLUS_CIVIC_MONTHLY_PRICE_ID = '';
config.LIKER_PLUS_CIVIC_YEARLY_PRICE_ID = '';

// RevenueCat (mobile IAP) — bridges App/Play Store Plus subscriptions.
config.REVENUECAT_WEBHOOK_AUTHORIZATION = process.env.REVENUECAT_WEBHOOK_AUTHORIZATION || ''; // shared secret set in RC dashboard's webhook Authorization header
config.REVENUECAT_PLUS_ENTITLEMENT_ID = process.env.REVENUECAT_PLUS_ENTITLEMENT_ID || 'plus'; // RC entitlement identifier that grants Liker Plus
// Product-id lists stay raw comma-separated strings here; the consumer parses them.
config.REVENUECAT_PLUS_MONTHLY_PRODUCT_IDS = process.env.REVENUECAT_PLUS_MONTHLY_PRODUCT_IDS || ''; // comma-separated store product ids for the monthly period
config.REVENUECAT_PLUS_YEARLY_PRODUCT_IDS = process.env.REVENUECAT_PLUS_YEARLY_PRODUCT_IDS || ''; // comma-separated store product ids for the yearly period
// Civic tier IAP. Civic store products should grant BOTH the plus and civic
// entitlements in the RC dashboard; a matching civic product id (below) marks an
// event as Civic, with the civic entitlement id as fallback when it's absent.
config.REVENUECAT_CIVIC_ENTITLEMENT_ID = process.env.REVENUECAT_CIVIC_ENTITLEMENT_ID || 'civic'; // RC entitlement identifier that marks the Civic tier
config.REVENUECAT_CIVIC_MONTHLY_PRODUCT_IDS = process.env.REVENUECAT_CIVIC_MONTHLY_PRODUCT_IDS || ''; // comma-separated Civic store product ids, monthly
config.REVENUECAT_CIVIC_YEARLY_PRODUCT_IDS = process.env.REVENUECAT_CIVIC_YEARLY_PRODUCT_IDS || ''; // comma-separated Civic store product ids, yearly

config.ARWEAVE_EVM_TARGET_ADDRESS = '';
config.IPFS_ENDPOINT = 'https://ipfs.infura.io:5001/api/v0';
config.REPLICA_IPFS_ENDPOINTS = [];
config.ARWEAVE_LINK_INTERNAL_TOKEN = '';
// Staging costs the caller nothing up front, so this quota is the only bound on
// GCS staging (both tiers) and on sponsored open-tier Arweave spend. The two
// limits are coupled: they cross over at a 10MB average file, so tune them together.
config.ARWEAVE_SPONSORED_DAILY_UPLOAD_LIMIT = 20;
config.ARWEAVE_SPONSORED_DAILY_BYTES_LIMIT = 200 * 1024 * 1024; // 200MB
// Free AI tools share one per-wallet daily usage map, separate from upload quota.
// docxParagraphs: about four books of 7,000 paragraphs. docxReviews: requests for a manual check.
// inddPages: about fifty books of 40 pages with pictures to judge.
config.TOOL_DAILY_LIMITS = { docxParagraphs: 30000, docxReviews: 5, inddPages: 2000 };
// Irys retired its Arweave node: keep open-tier uploads in GCS only.
config.ARWEAVE_UPLOAD_DISABLED = process.env.ARWEAVE_UPLOAD_DISABLED === 'true';
// Cloud KMS cryptoKey resource name used to wrap content keys at rest in
// Firestore. Empty = passthrough (dev/test store plaintext); prod sets this.
config.ARWEAVE_KEY_KMS_NAME = process.env.ARWEAVE_KEY_KMS_NAME || '';
// Optional pin for the Irys base-eth deposit address; asserted against /info. Empty
// falls back to the built-in per-network default in the signer.
config.ARWEAVE_IRYS_DEPOSIT_ADDRESS = process.env.ARWEAVE_IRYS_DEPOSIT_ADDRESS || '';
// Bearer secret for the admin/cron funding-reconcile endpoint.
config.ARWEAVE_RECONCILE_ADMIN_TOKEN = process.env.ARWEAVE_RECONCILE_ADMIN_TOKEN || '';
// Private CMEK-protected GCS bucket holding plaintext-at-rest protected ebooks
// (ADR 0001 Phase 3). Empty = ingest disabled.
config.EBOOK_PROTECTED_BUCKET = process.env.EBOOK_PROTECTED_BUCKET || '';
// Durability + serving mirror for DRM-free ebooks, keyed by arweaveId (ADR 0001
// Phase 3 amendment). No CMEK — the content is public. Empty = the open tier is
// disabled and DRM-free uploads keep going straight to Arweave from the client.
config.EBOOK_OPEN_BUCKET = process.env.EBOOK_OPEN_BUCKET || '';
// Private bucket for manuscripts that authors hand over for a manual check; its
// lifecycle rule deletes them after 90 days. The feature is off unless the
// collection for the requests, FIRESTORE_DOCX_REVIEWS_ROOT, is set too.
config.DOCX_REVIEW_BUCKET = process.env.DOCX_REVIEW_BUCKET || '';
config.FIRESTORE_DOCX_REVIEWS_ROOT = process.env.FIRESTORE_DOCX_REVIEWS_ROOT;

config.LIKER_NFT_TARGET_ADDRESS = '';

config.NFT_BOOK_LIKER_LAND_FEE_RATIO = 0.05;
config.NFT_BOOK_TIP_LIKER_LAND_FEE_RATIO = 0.10;
config.NFT_BOOK_LIKER_LAND_COMMISSION_RATIO = 0.3;
config.NFT_BOOK_LIKER_LAND_ART_FEE_RATIO = 0.1;

config.NFT_BOOK_FREE_CLASS_IDS = [];

config.LIKER_NFT_FIAT_MIN_RATIO = 0.01;

// Share of the net book price (tips excluded) airdropped to the buyer in LIKE.
// Set to 0 to switch the airdrop off without a deploy of new code.
config.BOOK_PURCHASE_AIRDROP_RATIO = 0.01;
// Share of each paid Plus subscription invoice (settled USD) airdropped in LIKE.
config.PLUS_SUBSCRIPTION_AIRDROP_RATIO = 0.01;

config.LIKER_NFT_BOOK_GLOBAL_READONLY_MODERATOR_ADDRESSES = [];

// Store wallets allowed to list merch, which has no chain class to
// prove ownership. Empty disables merch listing creation.
config.NFT_BOOK_MERCH_OWNER_WALLETS = [];

// Bot token (xoxb-…, from a k8s Secret) and channel ID for listing notifications;
// both are required, leave either empty to disable them.
config.PUBLISHING_SLACK_BOT_TOKEN = process.env.PUBLISHING_SLACK_BOT_TOKEN || '';
config.NFT_BOOK_LISTING_NOTIFICATION_CHANNEL_ID = '';
// Signing secret of the same Slack app, for its review buttons (POST /slack/interactive);
// leave empty to drop the buttons and reject every interactive request.
config.PUBLISHING_SLACK_SIGNING_SECRET = process.env.PUBLISHING_SLACK_SIGNING_SECRET || '';
// Slack user IDs (e.g. 'U0123ABCD') mentioned when the AI screen holds or flags a listing
config.NFT_BOOK_LISTING_HELD_MENTION_SLACK_USER_IDS = [];
config.NFT_BOOK_SALES_NOTIFICATION_WEBHOOK = '';
// liker-land-bot token (xoxb-…, from a k8s Secret) and channel ID for book and merch sale notifications;
// both are required, leave either empty to fall back to the book sales webhook.
config.LIKER_LAND_SLACK_BOT_TOKEN = process.env.LIKER_LAND_SLACK_BOT_TOKEN || '';
config.NFT_BOOK_SALES_NOTIFICATION_CHANNEL_ID = '';
config.NFT_BOOK_SALES_INVALID_CHANNEL_ID_NOTIFICATION_WEBHOOK = '';
config.NFT_BOOK_SALES_OUT_OF_STOCK_NOTIFICATION_WEBHOOK = '';
config.NFT_BOOK_SALES_TRANSFER_FAILED_NOTIFICATION_WEBHOOK = '';
config.PLUS_SUBSCRIPTION_NOTIFICATION_WEBHOOK = '';
config.NFT_BOOK_LIKER_LAND_ART_STRIPE_WALLET = '';
config.SLACK_OUT_OF_STOCK_NOTIFICATION_THRESHOLD = 5;

config.JWT_PUBLIC_CERT_PATH = '';
config.JWT_PRIVATE_KEY_PATH = '';
config.ECDSA_JWT_PUBLIC_CERT_PATH = '';
config.ECDSA_JWT_PRIVATE_KEY_PATH = '';
config.PROVIDER_JWT_COMMON_SECRET = '';

config.STRIPE_KEY = 'sk_test_51J1ZQvJ8'; // random dummy key
config.STRIPE_WEBHOOK_SECRET = '';

config.FB_PIXEL_ID = '';
config.FB_ACCESS_TOKEN = '';

config.GA4_MEASUREMENT_ID = '';
config.GA4_API_SECRET = '';

config.POSTHOG_API_KEY = '';
config.POSTHOG_HOST = '';

config.INTERCOM_API_SECRET = '';
config.INTERCOM_ACCESS_TOKEN = process.env.INTERCOM_ACCESS_TOKEN || '';

config.REGISTER_LIMIT_WINDOW = 3600000; // 1hour
config.REGISTER_LIMIT_COUNT = 0; // 0 = disable
config.NEW_USER_BONUS_COOLDOWN = 259200000; // 3 days

config.GCLOUD_PUBSUB_MAX_MESSAGES = 10;
config.GCLOUD_PUBSUB_MAX_WAIT = 1000;
config.GCLOUD_PUBSUB_ENABLE = false;
config.APP_SERVER = 'likecoin-api-public';

config.CMC_API_CACHE_S = 300;

config.AIRTABLE_API_KEY = process.env.AIRTABLE_API_KEY;
config.AIRTABLE_BASE_ID = '';
config.AIRTABLE_AUTOMATION_TOKEN = process.env.AIRTABLE_AUTOMATION_TOKEN;

// Shared secret for the internal Plus reading-usage ingest endpoint, called
// server-to-server by the 3ook.com backend.
config.PLUS_READING_SERVICE_TOKEN = process.env.PLUS_READING_SERVICE_TOKEN;
// Guards the admin-triggered Plus reading revenue-share settle endpoint.
config.PLUS_SETTLE_ADMIN_TOKEN = process.env.PLUS_SETTLE_ADMIN_TOKEN;

config.SLACK_COMMAND_TOKEN = '';

config.USER_ALLOWED_CHANNEL_IDS = '';
config.USER_ALLOWED_USER_IDS = '';
config.WALLET_ALLOWED_USER_IDS = '';
config.WALLET_ALLOWED_CHANNEL_IDS = '';
config.TEAM_WALLET_TABLE = {};
config.BOOK_ADMIN_ALLOWED_CHANNEL_IDS = '';
config.BOOK_ADMIN_ALLOWED_USER_IDS = '';

config.MAGIC_SECRET_API_KEY = process.env.MAGIC_SECRET_API_KEY;

// Gemini on Vertex AI, used for book metadata (genre/keywords) suggestions.
// Project defaults to the service account's own project when unset.
config.VERTEX_AI_PROJECT_ID = process.env.VERTEX_AI_PROJECT_ID || '';
config.VERTEX_AI_REGION = process.env.VERTEX_AI_REGION || 'global';
config.VERTEX_AI_GEMINI_MODEL = process.env.VERTEX_AI_GEMINI_MODEL || 'gemini-2.5-flash-lite';

// System prompt for the AI pre-screen of new book listings. The prompt text is
// operator-side configuration; an empty value disables the review step entirely.
config.NFT_BOOK_COMPLIANCE_REVIEW_PROMPT = process.env.NFT_BOOK_COMPLIANCE_REVIEW_PROMPT || '';
config.NFT_BOOK_COMPLIANCE_REVIEW_MODEL = process.env.NFT_BOOK_COMPLIANCE_REVIEW_MODEL
  || config.VERTEX_AI_GEMINI_MODEL;

config.DOCX_TOOLS_MODEL = process.env.DOCX_TOOLS_MODEL
  || 'gemini-3.5-flash-lite';

config.INDD_PICTURES_MODEL = process.env.INDD_PICTURES_MODEL
  || 'gemini-3.8-flash';

module.exports = config;
