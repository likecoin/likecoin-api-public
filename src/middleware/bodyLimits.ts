import express from 'express';
import type { Express } from 'express';

// A full batch of 450 CJK paragraphs is about 180KB, over the 100KB default;
// mount before the global parser, which then skips an already parsed request.
export function useRouteBodyLimits(app: Express, prefix = ''): void {
  app.use(`${prefix}/likernft/book/docx/structure`, express.json({ limit: '512kb' }));
}

export default useRouteBodyLimits;
