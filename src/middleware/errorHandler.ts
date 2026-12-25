import axios from 'axios';
import { Request, Response, NextFunction } from 'express';
import { ValidationError } from '../util/ValidationError';
import { isBodyParserError, sanitizeError } from '../util/sanitizeError';

export default function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const { message, stack, details } = sanitizeError(err);
  if (err instanceof ValidationError) {
    if (err.status !== 404) {
      // eslint-disable-next-line no-console
      console.error(JSON.stringify({
        message: (err as Error).message,
        path: req.path,
      }));
    }
  } else if (axios.isAxiosError(err)) {
    // eslint-disable-next-line no-console
    console.error(JSON.stringify({
      path: req.path,
      message,
      stack,
      ...details,
    }));
  } else if (isBodyParserError(err)) {
    // eslint-disable-next-line no-console
    console.error(JSON.stringify({
      path: req.path,
      type: err.type,
      status: err.status,
    }));
  } else if ((err as Record<string, unknown>).type === 'entity.parse.failed') {
    // The error holds the raw body, and its message quotes it: a token could be in either.
    // eslint-disable-next-line no-console
    console.error(JSON.stringify({ message: 'BODY_PARSE_FAILED', path: req.path }));
  } else {
    // eslint-disable-next-line no-console
    console.error(`Path: ${req.path}`);
    // eslint-disable-next-line no-console
    console.error('%s', stack, details);
  }
  if (res.headersSent) {
    // Express prints the stack of the error it receives.
    next({ stack });
  } else {
    res.set('Content-Type', 'text/plain');
    if (err instanceof ValidationError) {
      if (err.payload) {
        res.status(err.status).json({
          ...err.payload,
          error: err.message,
        });
      } else {
        res.status(err.status).send(err.message);
      }
    } else if ((err as Record<string, unknown>).type === 'entity.parse.failed') {
      res.status(400).send('BODY_PARSE_FAILED');
    } else if ((err as Record<string, unknown>).code === 'LIMIT_FILE_SIZE') {
      // Handle multer error
      res.status(400).send('FILE_TOO_LARGE');
    } else {
      res.sendStatus(500);
    }
  }
}
