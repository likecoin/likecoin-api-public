# likecoin-api-public

[![CircleCI](https://circleci.com/gh/likecoin/likecoin-api-public.svg?style=svg)](https://circleci.com/gh/likecoin/likecoin-api-public)
[![codecov](https://codecov.io/gh/likecoin/likecoin-api-public/branch/master/graph/badge.svg)](https://codecov.io/gh/likecoin/likecoin-api-public)

REST API backend for the [like.co](https://like.co) platform. Express.js + TypeScript on Node.js 20+, backed by Firebase Firestore. Surface area covers user accounts, OAuth, Cosmos/LikeCoin chain interactions, NFT/book commerce, Stripe-backed fiat purchases, Liker Plus subscriptions, Arweave uploads, and email/notifications.

API docs: <https://api.docs.like.co/>

## Quick start

Requires Node.js >=20.

```bash
npm install
npm run dev    # tsx --watch with IS_TESTNET=true, listens on http://127.0.0.1:3000
```

Common scripts:

```bash
npm run lint          # ESLint --fix on src/ and test/
npm run build         # clean → tsc → copy locale JSON files
npm start             # NODE_ENV=production node dist/src/index.js
npm run test          # Vitest (single fork, 60s timeout per test)
npm run test:watch    # Watch mode
npm run test:coverage # v8 coverage
```

CI (CircleCI, `cimg/node:24.10`) runs **lint → build → start (background) → wget /healthz → test**. Replicate this sequence locally before pushing.

## Configuration

Runtime config lives in `config/config.js` (CommonJS, env-driven). Secrets (`config/secret.js`, `config/serviceAccountKey.json`, `config/arweave-key.json`, `config/aws.json`) are gitignored — obtain them from a maintainer before running outside CI.

## Manual checks of Word conversions

Authors can hand a manuscript over to the team (`/likernft/book/docx/review`). It is off unless `DOCX_REVIEW_BUCKET` names a private bucket that deletes objects after 90 days.

- The team gets an email with a link to each file. A link is good for 90 days and gives a download URL that lasts 10 minutes.
- To revoke every link of a request, set `isRevoked` to `true` on its Firestore document. The collection is named after `FIRESTORE_LIKER_NFT_BOOK_USER_ROOT` with `DocxReview` added, and the document ID is the reference in the email's subject.
- `expireAt` on the same documents is meant for a Firestore TTL policy.

## Contributing

Architecture, conventions, build pipeline gotchas, and testing setup are documented in [AGENTS.md](./AGENTS.md). Read it before making non-trivial changes.

## License

GPL-3.0-or-later. See [LICENSE](./LICENSE).
