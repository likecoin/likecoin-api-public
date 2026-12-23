import express, { Request } from 'express';
import path from 'path';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import i18n from 'i18n';
import * as admin from 'firebase-admin';
import { supportedLocales } from './locales';

import errorHandler from './middleware/errorHandler';
import normalizeBody from './middleware/normalizeBody';
import allRoutes from './routes/all';
import { shutdownPostHog } from './util/posthog';

const app = express();

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3000);
app.set('port', port);

if (process.env.NODE_ENV === 'production') app.disable('x-powered-by');

i18n.configure({
  locales: supportedLocales,
  directory: path.resolve(__dirname, './locales'),
  objectNotation: true,
});

app.use(cors({ origin: true, credentials: true }));
app.use(cookieParser());
// A full batch of 450 CJK paragraphs is about 180KB, over the 100KB default;
// once this parser has run, the global one below skips the request.
app.use('/likernft/book/docx/structure', express.json({ limit: '512kb' }));
app.use(express.json({
  verify: (req, _, buf) => {
    const r = req as Request & { rawBody?: Buffer };
    if (r.path.includes('/stripe/webhook')) { // rawbody is needed for stripe webhook
      r.rawBody = buf;
    }
  },
}));
app.use(normalizeBody);
app.use(i18n.init);
app.use((req, res, next) => {
  if (req.body.locale) req.setLocale(req.body.locale);
  next();
});

app.use(allRoutes);

app.get('/healthz', (req, res) => {
  res.sendStatus(200);
});

app.get('/', (req, res) => {
  res.redirect('https://api.docs.like.co/');
});

app.use(errorHandler);

const server = app.listen(port, host);

console.log(`Server listening on ${host}:${port}`); // eslint-disable-line no-console

const gracefulShutdown = async (signal: string) => {
  console.log(`\n${signal} received. Starting graceful shutdown...`); // eslint-disable-line no-console
  server.close(async () => {
    console.log('HTTP server closed'); // eslint-disable-line no-console
    try {
      await shutdownPostHog();
      if (!process.env.CI) {
        await admin.app().delete();
        console.log('Firebase connections closed'); // eslint-disable-line no-console
      }
    } catch (err) {
      console.error('Error closing Firebase connections:', err); // eslint-disable-line no-console
    }
    console.log('Graceful shutdown completed'); // eslint-disable-line no-console
    process.exit(0);
  });
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
