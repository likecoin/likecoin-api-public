import {
  afterEach, describe, expect, it, vi,
} from 'vitest';

import { normalizeSlackCommandText, slackCommandHandler } from '../../src/middleware/slack';
import { ValidationError } from '../../src/util/ValidationError';

describe('normalizeSlackCommandText', () => {
  it.each([
    ['plain text', 'affiliate set alice@example.com karen', 'affiliate set alice@example.com karen'],
    ['inline code', '`affiliate list`', 'affiliate list'],
    ['a code block', '```affiliate set alice karen```', 'affiliate set alice karen'],
    ['a labelled mailto link', 'affiliate set <mailto:alice@example.com|alice@example.com> karen', 'affiliate set alice@example.com karen'],
    ['a bare mailto link', 'affiliate set <mailto:alice@example.com> karen', 'affiliate set alice@example.com karen'],
    ['an uppercase angle-bracketed mailto link', 'get <MAILTO:alice@example.com>', 'get alice@example.com'],
    ['an uppercase labelled mailto link', 'get <MAILTO:alice@example.com|alice@example.com>', 'get alice@example.com'],
    ['a bare mailto prefix', 'get mailto:alice@example.com', 'get alice@example.com'],
    ['a leading bare mailto prefix', 'mailto:alice@example.com', 'alice@example.com'],
    ['an uppercase bare mailto prefix', 'get MAILTO:alice@example.com', 'get alice@example.com'],
    ['a mixed-case bare mailto prefix', 'get MailTo:alice@example.com', 'get alice@example.com'],
    ['a backtick-wrapped bare mailto prefix', 'get `mailto:alice@example.com`', 'get alice@example.com'],
    ['nested bare and angle-bracketed mailto prefixes', 'get mailto:<mailto:alice@example.com|alice@example.com>', 'get alice@example.com'],
    ['repeated mailto prefixes inside angle brackets', 'get <mailto:mailto:alice@example.com|alice@example.com>', 'get alice@example.com'],
    ['repeated bare mailto prefixes', 'get mailto:MAILTO:alice@example.com', 'get alice@example.com'],
    ['multiple bare mailto tokens', 'affiliate set mailto:alice@example.com mailto:bob@example.com', 'affiliate set alice@example.com bob@example.com'],
    ['a labelled URL', 'find <https://3ook.com/store|3ook.com>', 'find https://3ook.com/store'],
    ['a bare URL', 'find <https://3ook.com>', 'find https://3ook.com'],
    ['code wrapping a link', '`affiliate set <mailto:a@b.co|a@b.co> karen`', 'affiliate set a@b.co karen'],
  ])('unwraps %s', (_label, input, expected) => {
    expect(normalizeSlackCommandText(input)).toBe(expected);
  });

  it.each([
    ['user mentions', 'get <@U123|alice>'],
    ['channel mentions', 'get <#C123|general>'],
    ['special mentions', 'get <!here>'],
    ['wallets', 'affiliate set 0x1234567890abcdef1234567890abcdef12345678 karen'],
    ['URLs containing mailto query params', 'find https://3ook.com/store?ref=mailto:alice@example.com'],
    ['non-email mailto tokens', 'get mailto:notanemail'],
    ['mailto before a mention', 'get mailto:<@U123|alice>'],
  ])('leaves %s untouched', (_label, input) => {
    expect(normalizeSlackCommandText(input)).toBe(input);
  });
});

describe('slackCommandHandler', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runWithBody(body: Record<string, unknown>) {
    const calls: Array<{ command: string; params: string[]; slashCommand: string }> = [];
    const record = (command: string) => async (
      { params, command: slashCommand }: { params: string[]; command: string },
    ) => {
      calls.push({ command, params, slashCommand });
    };
    const handler = slackCommandHandler(
      '/plus',
      { affiliate: record('affiliate'), help: record('help') },
      (command) => `Invalid command. Use ${command} help`,
    );
    const json = vi.fn();
    await handler({ body } as any, { json } as any);
    return { calls, json };
  }

  async function run(text: string | undefined) {
    return (await runWithBody({ text })).calls.map(({ command, params }) => ({ command, params }));
  }

  it('dispatches a command pasted as code with a mailto link', async () => {
    expect(await run('`affiliate set <mailto:alice@example.com|alice@example.com> karen`'))
      .toEqual([{ command: 'affiliate', params: ['set', 'alice@example.com', 'karen'] }]);
  });

  it.each([
    ['missing', undefined],
    ['only backticks', '``'],
  ])('falls back to help when the text is %s', async (_label, text) => {
    expect(await run(text)).toEqual([{ command: 'help', params: [] }]);
  });

  it('passes the typed slash command to the handler', async () => {
    const { calls } = await runWithBody({ command: '/plus_test', text: 'help' });
    expect(calls).toEqual([{ command: 'help', params: [], slashCommand: '/plus_test' }]);
  });

  it('falls back to the default slash command when Slack sends none', async () => {
    const { calls } = await runWithBody({ text: 'help' });
    expect(calls).toEqual([{ command: 'help', params: [], slashCommand: '/plus' }]);
  });

  it('names the typed slash command in the invalid command message', async () => {
    const { json } = await runWithBody({ command: '/plus_test', text: 'foo' });
    expect(json.mock.calls[0][0].attachments[0].text).toContain('Use /plus_test help');
  });

  async function runFailingCommand(err: unknown) {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const handler = slackCommandHandler('/user', {
      get: async () => {
        throw err;
      },
    });
    const json = vi.fn();
    await handler(
      { path: '/user', body: { command: '/user', text: 'get alice@example.com' } } as any,
      { json } as any,
    );
    return { consoleErrorSpy, json };
  }

  it('logs ValidationError as structured JSON without stack trace and still replies ephemerally', async () => {
    const { consoleErrorSpy, json } = await runFailingCommand(
      new ValidationError('User not found: alice@example.com'),
    );

    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith(JSON.stringify({
      message: 'User not found: alice@example.com',
      path: '/user',
    }));
    expect(json).toHaveBeenCalledWith({
      response_type: 'ephemeral',
      attachments: [expect.objectContaining({
        text: 'User not found: alice@example.com',
      })],
    });
  });

  it('logs non-ValidationError with full Error object and replies ephemerally', async () => {
    const unexpectedError = new Error('Firestore unavailable');
    const { consoleErrorSpy, json } = await runFailingCommand(unexpectedError);

    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith(unexpectedError);
    expect(json).toHaveBeenCalledWith({
      response_type: 'ephemeral',
      attachments: [expect.objectContaining({
        text: 'Firestore unavailable',
      })],
    });
  });
});
