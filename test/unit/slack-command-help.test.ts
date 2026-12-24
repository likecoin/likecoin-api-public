import { describe, expect, it } from 'vitest';

import bookRouter from '../../src/routes/slack/book';
import indexerRouter from '../../src/routes/slack/nft-indexer';
import paymentRouter from '../../src/routes/slack/payment';
import plusRouter from '../../src/routes/slack/plus';
import userRouter from '../../src/routes/slack/user';
import walletRouter from '../../src/routes/slack/wallet';
import { runSlackCommand } from '../stub/slack';

describe.each([
  ['/user', userRouter],
  ['/book', bookRouter],
  ['/plus', plusRouter],
  ['/wallet', walletRouter],
  ['/payment', paymentRouter],
  ['/indexer', indexerRouter],
])('%s help', (command, router) => {
  const testCommand = `${command}_test`;

  it('names the typed testnet command', async () => {
    const output = await runSlackCommand(router, { command: testCommand, text: 'help' });
    expect(output).toContain(`${testCommand} `);
    expect(output).not.toContain(`${command} `);
  });

  it('keeps the production command', async () => {
    const output = await runSlackCommand(router, { command, text: 'help' });
    expect(output).toContain(`${command} `);
    expect(output).not.toContain(testCommand);
  });
});

describe('usage errors', () => {
  it.each([
    [plusRouter, '/plus_test', 'sync', 'Usage: /plus_test sync '],
    [bookRouter, '/book_test', 'approve', 'Usage: /book_test approve '],
    [bookRouter, '/book_test', 'tipping', 'Usage: /book_test tipping '],
    [bookRouter, '/book_test', 'commission', 'Usage: /book_test commission '],
    [bookRouter, '/book_test', 'info', 'Usage: /book_test info '],
    [bookRouter, '/book_test', 'metadata', 'Usage: /book_test metadata '],
    [bookRouter, '/book_test', 'foo', 'Use `/book_test help` for usage.'],
    [userRouter, '/user_test', 'unlimited-upload', 'Usage: /user_test unlimited-upload '],
    [userRouter, '/user_test', 'unlimited-tools', 'Usage: /user_test unlimited-tools '],
    [indexerRouter, '/indexer_test', 'foo', 'Use `/indexer_test help` for available commands.'],
  ])('%#: name the typed command', async (router, command, text, expected) => {
    expect(await runSlackCommand(router, { command, text })).toContain(expected);
  });
});
