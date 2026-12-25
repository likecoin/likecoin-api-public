import axios from 'axios';

export interface SanitizedError {
  message: string;
  stack: string;
  details: Record<string, unknown>;
}

const MAX_CAUSE_DEPTH = 2;

const BODY_PARSER_ERROR_TYPE = /^(charset|encoding|entity|parameters|querystring|request|stream)\./;

export function isBodyParserError(err: unknown): err is { type: string; status?: number } {
  const type = (err as { type?: unknown } | null)?.type;
  return typeof type === 'string' && BODY_PARSER_ERROR_TYPE.test(type);
}

function stripURL(url: string): string {
  return url.replace(/[?#].*$/s, '').replace(/\/\/[^/]*@/g, '//');
}

function redactText(text: string): string {
  return text
    // A lone `#123` is a reference number, not a URL fragment.
    .replace(/(?:\?|(?<=\S)#)(?:="[^"]*"|='[^']*'|\S)+/g, '')
    .replace(/\/\/[^/\s]*@/g, '//')
    .replace(/\bBearer\s.*/gis, 'Bearer [REDACTED]');
}

function getMessage(err: any): string {
  if (typeof err !== 'object' || err === null) return redactText(String(err));
  // JSON.parse and BigInt quote their input in the message.
  if (err.name === 'SyntaxError') return '[REDACTED]';
  // viem appends the RPC URL and request body to `message`, but not to `shortMessage`.
  return redactText(String(err.shortMessage || err.message || ''));
}

function getStackFrames(err: any): string[] {
  if (typeof err?.stack !== 'string') return [];
  // The stack repeats the message, which can hold lines that look like frames.
  const { message, stack } = err;
  const messageIndex = message ? stack.indexOf(message) : -1;
  const frames = messageIndex < 0 ? stack : stack.slice(messageIndex + message.length);
  return frames.split('\n').filter((line: string) => /^\s+at /.test(line));
}

function getAxiosRequest(err: unknown) {
  if (!axios.isAxiosError(err) || !err.config) return {};
  const { method, baseURL, url = '' } = err.config;
  const isAbsolute = /^([a-z][a-z\d+.-]*:)?\/\//i.test(url);
  return {
    method: method?.toUpperCase(),
    url: stripURL(baseURL && !isAbsolute ? `${baseURL}/${url}`.replace(/([^:])\/{2,}/g, '$1/') : url),
  };
}

/**
 * Copies an error for logging. Only listed fields are kept,
 * since libraries attach request bodies, headers and URLs to their errors.
 */
export function sanitizeError(err: unknown, depth = 0): SanitizedError {
  const source = err as any;
  const name = typeof source?.name === 'string' ? source.name : 'Error';
  const message = getMessage(err);
  const details: Record<string, unknown> = Object.fromEntries(Object.entries({
    type: source?.type,
    code: source?.code,
    status: source?.status ?? source?.statusCode ?? source?.response?.status,
    ...getAxiosRequest(err),
  }).filter(([, value]) => ['string', 'number'].includes(typeof value)));
  if (source?.cause && depth < MAX_CAUSE_DEPTH) {
    const cause = sanitizeError(source.cause, depth + 1);
    details.cause = { stack: cause.stack, ...cause.details };
  }
  return {
    message,
    stack: [`${name}: ${message}`, ...getStackFrames(err)].join('\n'),
    details,
  };
}
