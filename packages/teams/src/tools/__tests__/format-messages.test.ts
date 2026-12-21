/**
 * Message rendering tests
 *
 * The flag suffix is the one place Graph's raw vocabulary reaches a reader, so it
 * is worth pinning: real message types are informative, the enum placeholder Graph
 * pairs with an eventDetail is not.
 */

import { describe, it, expect } from 'vitest';
import { formatMessages, formatChats } from '../format-messages.js';
import type { MessageInfo, ChatInfo } from '../../types.js';

const BASE: MessageInfo = {
  id: '1616965872395',
  createdDateTime: '2026-08-12T09:30:00Z',
  authorName: 'Robin Kline',
  text: 'Hello world',
};

const OPTIONS = { heading: 'Channel Messages', emptyMessage: 'No messages found.' };

describe('formatMessages flags', () => {
  it('hides the unknownFutureValue placeholder when Graph also sent an eventDetail', () => {
    const output = formatMessages(
      [{ ...BASE, authorName: 'System', text: '[system message]', messageType: 'unknownFutureValue', hasEventDetail: true }],
      OPTIONS
    );

    expect(output).not.toContain('unknownFutureValue');
    expect(output).toContain('[system message]');
  });

  it('still shows a message type that carries meaning', () => {
    const output = formatMessages([{ ...BASE, messageType: 'systemEventMessage' }], OPTIONS);

    expect(output).toContain('systemEventMessage');
  });

  it('shows unknownFutureValue when there is no eventDetail to explain it away', () => {
    const output = formatMessages([{ ...BASE, messageType: 'unknownFutureValue' }], OPTIONS);

    expect(output).toContain('unknownFutureValue');
  });
});

describe('formatMessages body budget', () => {
  const long = (chars: number) => 'x'.repeat(chars);

  it('returns a single long message whole instead of capping it at the old 1500', () => {
    const output = formatMessages([{ ...BASE, text: long(1810) }], OPTIONS);

    expect(output).not.toContain('truncated');
    expect(output).toContain(long(1810));
  });

  it('spends unused allowance on the one message that needs it', () => {
    const messages = [
      ...Array.from({ length: 19 }, (_, i) => ({ ...BASE, id: `short-${i}`, text: 'brief' })),
      { ...BASE, id: 'long', text: long(20_000) },
    ];

    const output = formatMessages(messages, OPTIONS);

    expect(output).not.toContain('truncated');
  });

  it('caps the whole read so a wide read of long messages cannot exhaust a context window', () => {
    const messages = Array.from({ length: 50 }, (_, i) => ({ ...BASE, id: `m-${i}`, text: long(5_000) }));

    const output = formatMessages(messages, OPTIONS);

    expect(output).toContain('truncated');
    // 50 x 5000 = 250,000 chars of body before the cap.
    expect(output.length).toBeLessThan(40_000);
  });

  it('tells a multi-message read how to get the rest', () => {
    const messages = [
      { ...BASE, id: 'a', text: long(40_000) },
      { ...BASE, id: 'b', text: long(40_000) },
    ];

    const output = formatMessages(messages, OPTIONS);

    expect(output).toContain('narrow to this message');
  });

  it('does not tell a single-message read to narrow further, because it cannot', () => {
    const output = formatMessages([{ ...BASE, text: long(40_000) }], OPTIONS);

    expect(output).toContain('truncated');
    expect(output).not.toContain('narrow to this message');
    expect(output).toContain('open it in Teams');
  });

  it('still renders a message whose body flattened to nothing', () => {
    const output = formatMessages([{ ...BASE, text: '' }], OPTIONS);

    expect(output).toContain('_(no text content)_');
  });
});

describe('formatMessages reactions', () => {
  it('adds one Reactions line under the message header', () => {
    const output = formatMessages(
      [
        {
          ...BASE,
          reactions: [
            { emoji: '👍', name: 'Like', userName: 'Jane Doe', createdDateTime: '2026-08-12T09:35:00Z' },
            { emoji: '❤️', name: 'Heart', createdDateTime: '2026-08-12T09:36:00Z' },
          ],
        },
      ],
      OPTIONS
    );

    // Built with the formatter's own call so the test holds in any locale.
    const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const line = output.split('\n').find((l) => l.startsWith('Reactions:'));
    expect(line).toBe(
      `Reactions: 👍 Like by Jane Doe ${time('2026-08-12T09:35:00Z')}; ❤️ Heart by unknown user ${time('2026-08-12T09:36:00Z')}`
    );
    expect(output.indexOf('Reactions:')).toBeLessThan(output.indexOf('Hello world'));
  });

  it('adds nothing when a message has no reactions', () => {
    expect(formatMessages([BASE], OPTIONS)).not.toContain('Reactions:');
  });

  it('adds the date when the reaction came on a later day', () => {
    const output = formatMessages(
      [{ ...BASE, reactions: [{ emoji: '👍', name: 'Like', userName: 'Jane Doe', createdDateTime: '2026-08-14T09:35:00Z' }] }],
      OPTIONS
    );

    expect(output).toContain(new Date('2026-08-14T09:35:00Z').toLocaleDateString());
  });
});

describe('formatChats members', () => {
  const CHAT: ChatInfo = { id: '19:abc@thread.v2', chatType: 'group', topic: 'Kick-off' };

  it('shows each member as Name <email>, and marks an external member with its tenant', () => {
    const output = formatChats([{
      ...CHAT,
      memberNames: ['Jane Doe', 'Contoso Guest', 'Contoso Visitor'],
      members: [
        { name: 'Jane Doe', email: 'jdoe@example.com', tenantId: '11111111-2222-3333-4444-555555555555', external: false },
        { name: 'Contoso Guest', tenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', external: true },
        { name: 'Contoso Visitor', email: 'visitor@contoso.com', tenantId: '11111111-2222-3333-4444-555555555555', roles: ['guest'], external: true },
      ],
    }]);

    // Our own tenant is not repeated on every colleague: 25 GUIDs a chat is noise.
    expect(output).toContain('Jane Doe <jdoe@example.com>,');
    expect(output).not.toContain('Jane Doe <jdoe@example.com> (');
    // No email: the tenant still shows, and nothing pretends to be an address.
    expect(output).toContain('Contoso Guest (external, tenant:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee)');
    expect(output).toContain('Contoso Visitor <visitor@contoso.com> (external, guest)');
    expect(output).not.toContain('<undefined>');
  });

  it('shows the tenant when it could not judge external, so an outsider never reads as a colleague', () => {
    // TEAMS_TENANT_ID may be a domain, so external is unset; the tenant is then the only signal left.
    const output = formatChats([{ ...CHAT, members: [{ name: 'Contoso Guest', email: 'guest@contoso.com', tenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }] }]);
    expect(output).toContain('Contoso Guest <guest@contoso.com> tenant:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  });

  it('says the tenant is unknown when neither external nor a tenant could be read', () => {
    const output = formatChats([{ ...CHAT, members: [{ name: 'Jane Doe', email: 'jdoe@example.com' }] }]);
    expect(output).toContain('Jane Doe <jdoe@example.com> (external: tenant unknown)');
  });

  it('names a personal-account or anonymous member as external with its kind', () => {
    const output = formatChats([{ ...CHAT, members: [
      { name: 'Contoso Visitor', external: true, kind: 'personal account' },
      { name: 'Guest caller', external: true, kind: 'anonymous guest', roles: ['guest'] },
    ] }]);
    expect(output).toContain('Contoso Visitor (external, personal account)');
    expect(output).toContain('Guest caller (external, anonymous guest)');
  });

  it('names a member Graph sent without a display name as (unnamed)', () => {
    const output = formatChats([{ ...CHAT, members: [{ name: '', email: 'nobody@example.com' }] }]);
    expect(output).toContain('(unnamed) <nobody@example.com>');
  });

  it('falls back to names alone when only names are known', () => {
    const output = formatChats([{ ...CHAT, memberNames: ['Jane Doe'] }]);
    expect(output).toContain('| Jane Doe |');
  });
});

describe('list-chats tool', () => {
  it('passes members through to the text the agent reads', async () => {
    const { registerListChatsTool } = await import('../chats.js');
    const handlers: Record<string, (args: any) => Promise<any>> = {};
    const server = { tool: (name: string, ...rest: any[]) => { handlers[name] = rest[rest.length - 1]; } };
    const listChats = async () => [{ ...CHAT_FOR_TOOL, members: [{ name: 'Contoso Guest', email: 'guest@contoso.com', external: true }] }];
    registerListChatsTool(server, { messages: { listChats } } as any);
    const result = await handlers['list-chats']({ includeMembers: true });
    expect(result.content[0].text).toContain('Contoso Guest <guest@contoso.com> (external)');
  });
});

const CHAT_FOR_TOOL: ChatInfo = { id: '19:abc@thread.v2', chatType: 'group', topic: 'Kick-off' };
