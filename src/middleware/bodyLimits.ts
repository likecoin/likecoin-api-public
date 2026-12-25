import express from 'express';
import type { Express } from 'express';

// Over the 100KB default: a full batch of 450 CJK paragraphs is about 180KB,
// and a manual check of 60 chapters with long CJK names about 120KB.
// Mount before the global parser, which then skips an already parsed request.
export function useRouteBodyLimits(app: Express, prefix = ''): void {
  app.use(
    ['structure', 'review'].map((name) => `${prefix}/likernft/book/docx/${name}`),
    express.json({ limit: '512kb' }),
  );
}

export default useRouteBodyLimits;
