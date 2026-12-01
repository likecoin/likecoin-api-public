import type { Router } from 'express';

// Calls the route's last handler directly, skipping slackTokenChecker.
export async function runSlackCommand(router: Router, body: Record<string, string>) {
  const layer = (router as any).stack.find((l: any) => l.route);
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  let payload: any;
  const res = { json: (data: unknown) => { payload = data; } };
  await handler({ body }, res);
  return JSON.stringify(payload);
}

export default runSlackCommand;
