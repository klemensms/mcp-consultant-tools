import { describe, it, expect, afterEach } from 'vitest';
import { CalendarWriteService } from '../calendar-write-service.js';
import { recordingGraph, graphError } from '../../__tests__/graph-recorder.js';
import { CALENDAR_SWITCHES } from '../../permissions.js';

/**
 * Outlook switches a Teams meeting off, and drops its join link, when an update
 * leaves the join URL out of the body. Switching it on again issues a different
 * link. Measured live on test events; these tests pin what the tools do about it.
 */
const JOIN = 'https://teams.example.com/l/meetup-join/abc%40thread.v2/0?context=%7b%22Tid%22%3a%221%22%7d';
const SHORT = 'https://teams.example.com/meet/1234?p=xyz';

/** The block as Outlook writes it into an HTML body. */
const HTML_BLOCK =
  '<div class="me-email-text" lang="en-GB"><div>________________</div>' +
  '<div><span class="me-email-text">Microsoft Teams meeting</span></div>' +
  `<div><span class="me-email-text">Join: </span><a href="${SHORT}" id="meet_invite_block.action.join_link">${SHORT}</a></div>` +
  `<div><a href="${JOIN}" id="meet_invite_block.action.join_link_compatibility">System reference</a></div>` +
  '<div>Dial in by phone</div><div>________________</div></div>';
const HTML_BODY = `<html><head></head><body><p>Old text</p><br>${HTML_BLOCK}</body></html>`;

/** The block in a body that was sent as plain text. */
const plainBlock = (join: string) =>
  `Microsoft Teams meeting<br>Join: <a href="${SHORT}">${SHORT}</a><br>System reference: <a href="${join}">${join}</a><br>________________<br>Dial in by phone<br>Phone conference ID: 1#<br>` +
  '________________<br>Meeting options: <a href="https://teams.example.com/meetingOptions/">options</a>';
const plainBody = (inner: string) =>
  `<html><head></head><body><font size="2"><span><div class="PlainText">${inner}</div></span></font></body></html>`;

const event = (over: object = {}) => ({
  id: 'EVT1', isOrganizer: true, subject: 'Review', webLink: 'w', attendees: [], isOnlineMeeting: false, onlineMeeting: null,
  body: { contentType: 'html', content: '<html><body>Old text</body></html>' }, ...over,
});
const online = (content = HTML_BODY, over: object = {}) =>
  event({ isOnlineMeeting: true, onlineMeeting: { joinUrl: JOIN }, body: { contentType: 'html', content }, ...over });
const JDOE = [{ emailAddress: { address: 'jdoe@example.com' } }];

/** Answers like Outlook: a PATCH body without the join URL ends the Teams meeting. */
function outlook(start: any) {
  let current = start;
  const graph = recordingGraph((r) => {
    if (r.method === 'PATCH') {
      const had = Boolean(current.onlineMeeting?.joinUrl);
      current = { ...current, ...r.body };
      if (had && r.body.body && !r.body.body.content.includes(JOIN)) {
        current = { ...current, isOnlineMeeting: false, onlineMeeting: null };
      } else if (!had) {
        current = { ...current, onlineMeeting: r.body.isOnlineMeeting ? { joinUrl: JOIN } : null };
      }
    }
    return current;
  });
  return { svc: new CalendarWriteService({ getGraphClient: () => graph.client }), requests: graph.requests };
}
function answering(respond: (r: any) => unknown) {
  const graph = recordingGraph(respond);
  return { svc: new CalendarWriteService({ getGraphClient: () => graph.client }), requests: graph.requests };
}
const patchOf = (requests: any[]) => requests.find((r) => r.method === 'PATCH')?.body;

const on = (...names: string[]) => { for (const n of names) process.env[`OUTLOOK_ENABLE_CALENDAR_${n}`] = 'true'; };
afterEach(() => { for (const name of CALENDAR_SWITCHES) delete process.env[name]; });

describe('updateEvent with a new body on a Teams meeting', () => {
  it('keeps the whole Teams block under the new text, and the meeting stays on', async () => {
    on('WRITE');
    const { svc, requests } = outlook(online());
    const result = await svc.updateEvent({ eventId: 'EVT1', body: 'New <text>\nLine two' });
    const { contentType, content } = patchOf(requests).body;
    expect(contentType).toBe('html');
    expect(content).toContain('New &lt;text&gt;<br>Line two');
    expect(content).toContain(HTML_BLOCK);
    expect(content.indexOf('Line two')).toBeLessThan(content.indexOf('Microsoft Teams meeting'));
    expect(content).not.toContain('Old text');
    expect(patchOf(requests)).not.toHaveProperty('isOnlineMeeting');
    expect(result).toMatchObject({ hasTeamsLink: true, teamsJoinUrl: JOIN });
    expect(result.teams).not.toContain('WARNING');
  });

  it('keeps the block of a plain-text body, without the old text above it', async () => {
    on('WRITE');
    const { svc, requests } = outlook(online(plainBody(`Old text<br>${plainBlock(JOIN)}`)));
    const result = await svc.updateEvent({ eventId: 'EVT1', body: 'New text' });
    const { content } = patchOf(requests).body;
    expect(content).toContain(plainBlock(JOIN));
    expect(content).not.toContain('Old text');
    expect(result.hasTeamsLink).toBe(true);
  });

  it('keeps only the live block when a dead one from an earlier meeting is above it', async () => {
    on('WRITE');
    const dead = 'https://teams.example.com/l/meetup-join/dead';
    const { svc, requests } = outlook(online(plainBody(plainBlock(dead) + plainBlock(JOIN))));
    await svc.updateEvent({ eventId: 'EVT1', body: 'New text' });
    expect(patchOf(requests).body.content).not.toContain(dead);
    expect(patchOf(requests).body.content).toContain(JOIN);
  });

  it('writes a plain join line when the block is not recognised', async () => {
    on('WRITE');
    const { svc, requests } = outlook(online('<html><body><p>Old text</p></body></html>'));
    const result = await svc.updateEvent({ eventId: 'EVT1', body: 'New text' });
    expect(patchOf(requests).body.content).toContain(`<a href="${JOIN}">`);
    expect(patchOf(requests).body.content).not.toContain('Old text');
    expect(result.hasTeamsLink).toBe(true);
  });

  it('sends a body that already carries the join URL as it is, so the block is not doubled', async () => {
    on('WRITE');
    const { svc, requests } = outlook(online());
    const body = `New text\n[System reference](${JOIN})`;
    await svc.updateEvent({ eventId: 'EVT1', body });
    expect(patchOf(requests).body).toEqual({ contentType: 'text', content: body });
  });

  it('refuses, before any change, when the meeting is online but has no join URL to keep', async () => {
    on('WRITE');
    const { svc, requests } = outlook(online(HTML_BODY, { onlineMeeting: null }));
    await expect(svc.updateEvent({ eventId: 'EVT1', body: 'New text' })).rejects.toThrow('would switch the online meeting off');
    expect(requests.map((r) => r.method)).toEqual(['GET']);
  });

  it('leaves the body alone when only other fields change', async () => {
    on('WRITE');
    const { svc, requests } = outlook(online());
    const result = await svc.updateEvent({ eventId: 'EVT1', location: 'Room 1' });
    expect(Object.keys(patchOf(requests))).toEqual(['location']);
    expect(result.hasTeamsLink).toBe(true);
  });

  it('warns when the meeting is gone after the update all the same', async () => {
    on('WRITE');
    let patched = false;
    const { svc } = answering((r) => {
      if (r.method === 'PATCH') patched = true;
      return patched ? event() : online();
    });
    const result = await svc.updateEvent({ eventId: 'EVT1', subject: 'x' });
    expect(result.hasTeamsLink).toBe(false);
    expect(result).not.toHaveProperty('teamsJoinUrl');
    expect(result.teams).toContain('WARNING');
    expect(result.teams).toContain('teamsMeeting: true');
  });
});

describe('the body sent for a Teams meeting', () => {
  const sent = async (content: string, body = 'New text') => {
    on('WRITE');
    const { svc, requests } = outlook(online(content));
    const result = await svc.updateEvent({ eventId: 'EVT1', body });
    return { html: patchOf(requests).body.content as string, result };
  };
  const wrap = (inner: string) => `<html><body>${inner}</body></html>`;
  const LINK = `<a href="${JOIN}">System reference</a>`;

  it.each([
    ['See <https://example.com/a>.', 'See &lt;<a href="https://example.com/a">https://example.com/a</a>&gt;.'],
    ['See "https://example.com/a" now', 'See &quot;<a href="https://example.com/a">https://example.com/a</a>&quot; now'],
    ["'https://example.com/a'", "'<a href=\"https://example.com/a\">https://example.com/a</a>'"],
    ['(https://example.com/a).', '(<a href="https://example.com/a">https://example.com/a</a>).'],
    ['https://example.com/Foo_(bar)', '<a href="https://example.com/Foo_(bar)">https://example.com/Foo_(bar)</a>'],
    ['https://example.com/?a=1&b=2', '<a href="https://example.com/?a=1&amp;b=2">https://example.com/?a=1&amp;b=2</a>'],
    ["https://example.com/Bob's%20plan.docx", '<a href="https://example.com/Bob\'s%20plan.docx">https://example.com/Bob\'s%20plan.docx</a>'],
    ['https://example.com/f?ids[]=1', '<a href="https://example.com/f?ids[]=1">https://example.com/f?ids[]=1</a>'],
    ['\u201chttps://example.com/a\u201d', '\u201c<a href="https://example.com/a">https://example.com/a</a>\u201d'],
    ['**https://example.com/a**', '**<a href="https://example.com/a">https://example.com/a</a>**'],
    ['[https://example.com/a](https://example.com/a)', '[<a href="https://example.com/a">https://example.com/a</a>](<a href="https://example.com/a">https://example.com/a</a>)'],
    ['[x](https://example.com/a)', '[x](<a href="https://example.com/a">https://example.com/a</a>)'],
  ])('links the URL in %s', async (text, expected) => {
    expect((await sent(HTML_BODY, text)).html).toContain(`<div>${expected}</div>`);
  });

  it.each([
    ['a link without text, then a Teams line', `<p>Old</p><a href="${JOIN}"><img src="cid:1"></a><p>Microsoft Teams</p>`],
    ['the link before the heading', `${LINK}<p>Microsoft Teams meeting</p>`],
    ['no heading', `<p>Old</p>${LINK}`],
    ['the link in a table', `<table><tr><td>Microsoft Teams meeting</td></tr><tr><td>${LINK}</td></tr></table>`],
    ['an empty body', ''],
  ])('always carries the join URL: %s', async (_name, inner) => {
    const { html, result } = await sent(wrap(inner));
    expect(html).toContain(`href="${JOIN}"`);
    expect(html).not.toContain('Old');
    expect(result.hasTeamsLink).toBe(true);
  });

  it('drops old text below the block and beside it in the same element', async () => {
    const plain = await sent(plainBody(`${plainBlock(JOIN)}<br>Old agenda`));
    expect(plain.html).not.toContain('Old agenda');
    expect(plain.html).toContain('Dial in by phone');
    const html = await sent(wrap(HTML_BLOCK.replace('lang="en-GB">', 'lang="en-GB"><p>Old text</p>')));
    expect(html.html).not.toContain('Old text');
    expect(html.html).toContain('Dial in by phone');
  });

  it("keeps all of Outlook's own container, to its end", async () => {
    const { html } = await sent(wrap(HTML_BLOCK.replace('<div>________________</div></div>', '<div>Phone conference ID: 1#</div></div>')));
    expect(html).toContain('Phone conference ID: 1#');
  });

  it('keeps a block with a heading in another language', async () => {
    const { html } = await sent(HTML_BODY.replace('Microsoft Teams meeting', 'R\u00e9union Microsoft\u00a0Teams'));
    expect(html).toContain('Dial in by phone');
  });

  it('says so when only the join link could be kept', async () => {
    expect((await sent(HTML_BODY)).result.teams).toBe('Teams meeting: still on.');
    expect((await sent(wrap('withheld'))).result.teams).toContain('only the join link');
  });
});

describe('when the event cannot be read again after the change', () => {
  it('says the Teams meeting is unconfirmed, not lost, and still sets recording on it', async () => {
    on('WRITE');
    let reads = 0;
    const { svc, requests } = answering((r) => {
      if (r.path.startsWith('/me/onlineMeetings')) return r.method === 'GET' ? { value: [{ id: 'OM1' }] } : { id: 'OM1' };
      if (r.method === 'PATCH') return { id: 'EVT1' };
      return reads++ === 0 ? online() : graphError(500, 'x', 'down');
    });
    const result = await svc.updateEvent({ eventId: 'EVT1', subject: 'x', recordAutomatically: true });
    expect(result).not.toHaveProperty('hasTeamsLink');
    expect(result.teams).toContain('could not be confirmed');
    expect(result.recording).toContain('Recording will start automatically');
    expect(requests.some((r) => r.path === '/me/onlineMeetings/OM1')).toBe(true);
  });
});

describe('the wording of the result', () => {
  it('does not call a new meeting "not a Teams meeting" when it could not be confirmed', async () => {
    on('WRITE');
    const { svc } = answering((r) => (r.method === 'POST' ? { id: 'EVT1' } : graphError(500, 'x', 'down')));
    const result = await svc.createEvent({
      subject: 's', start: '2026-07-01T09:00Z', end: '2026-07-01T10:00Z', teamsMeeting: true, recordAutomatically: true,
    });
    expect(result.recording).toContain('could not be confirmed');
  });

  it('says still on, not added, when the link of an online event shows up on the second read', async () => {
    on('WRITE');
    let reads = 0;
    const { svc } = answering((r) => (r.method === 'GET' && reads++ > 0 ? online() : event({ isOnlineMeeting: true })));
    expect((await svc.updateEvent({ eventId: 'EVT1', subject: 'x' })).teams).toBe('Teams meeting: still on.');
  });

  it('keeps the join-link-only note when the event could not be read again', async () => {
    on('WRITE');
    let reads = 0;
    const { svc } = answering((r) => {
      if (r.method === 'PATCH') return { id: 'EVT1' };
      return reads++ === 0 ? online('<html><body>withheld</body></html>') : graphError(500, 'x', 'down');
    });
    const { teams } = await svc.updateEvent({ eventId: 'EVT1', body: 'New text' });
    expect(teams).toContain('could not be confirmed');
    expect(teams).toContain('only the join link');
  });
});

describe('updateEvent on a series and on a delegate calendar', () => {
  it('keeps the block on the owner\'s calendar', async () => {
    on('DELEGATE');
    const { svc, requests } = outlook(online());
    await svc.updateEvent({ eventId: 'SERIES1', body: 'New text', calendarOwner: 'jdoe@example.com' });
    expect(requests.find((r) => r.method === 'PATCH')!.path).toBe('/users/jdoe%40example.com/events/SERIES1');
    expect(patchOf(requests).body.content).toContain(HTML_BLOCK);
  });
});

describe('updateEvent and an event without a Teams meeting', () => {
  it('adds one when the event gains its first attendees', async () => {
    on('INVITE');
    const { svc, requests } = outlook(event());
    const result = await svc.updateEvent({ eventId: 'EVT1', attendees: ['jdoe@example.com'] });
    expect(requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
    expect(patchOf(requests)).toMatchObject({ isOnlineMeeting: true, onlineMeetingProvider: 'teamsForBusiness' });
    expect(result).toMatchObject({ hasTeamsLink: true, teamsJoinUrl: JOIN, notified: ['jdoe@example.com'] });
    expect(result.teams).toContain('added');
  });

  it('adds none when teamsMeeting is false, and says the meeting has no link', async () => {
    on('INVITE');
    const { svc, requests } = outlook(event());
    const result = await svc.updateEvent({ eventId: 'EVT1', attendees: ['jdoe@example.com'], teamsMeeting: false });
    expect(patchOf(requests)).not.toHaveProperty('isOnlineMeeting');
    expect(result.hasTeamsLink).toBe(false);
    expect(result.teams).toContain('no Teams link');
    expect(result.teams).toContain('teamsMeeting: true');
  });

  it('does not add one to a meeting that already had attendees, but says it has none and how to add it', async () => {
    on('INVITE');
    const { svc, requests } = outlook(event({ attendees: JDOE }));
    const result = await svc.updateEvent({ eventId: 'EVT1', subject: 'x' });
    expect(patchOf(requests)).not.toHaveProperty('isOnlineMeeting');
    expect(result.teams).toContain('teamsMeeting: true');
  });

  it('adds one when asked, together with a new body', async () => {
    on('INVITE');
    const { svc, requests } = outlook(event({ attendees: JDOE }));
    const result = await svc.updateEvent({ eventId: 'EVT1', body: 'New text', teamsMeeting: true });
    expect(patchOf(requests)).toMatchObject({ isOnlineMeeting: true, body: { contentType: 'text', content: 'New text' } });
    expect(result.hasTeamsLink).toBe(true);
  });

  it('warns when an online event without a join URL gains its first attendees', async () => {
    on('INVITE');
    const { svc, requests } = answering(() => event({ isOnlineMeeting: true }));
    const result = await svc.updateEvent({ eventId: 'EVT1', attendees: ['jdoe@example.com'] });
    expect(requests.map((r) => r.method)).toEqual(['GET', 'PATCH', 'GET']);
    expect(result.teams).toContain('WARNING');
  });

  it('refuses teamsMeeting false on a Teams meeting: Graph ignores it', async () => {
    on('WRITE');
    const { svc, requests } = outlook(online());
    await expect(svc.updateEvent({ eventId: 'EVT1', teamsMeeting: false })).rejects.toThrow('cannot be switched off');
    expect(requests.map((r) => r.method)).toEqual(['GET']);
  });

  it('warns when the link does not appear', async () => {
    on('WRITE');
    const { svc } = answering(() => event());
    const result = await svc.updateEvent({ eventId: 'EVT1', teamsMeeting: true });
    expect(result.hasTeamsLink).toBe(false);
    expect(result.teams).toContain('WARNING');
  });
});

describe('createEvent reports the Teams link', () => {
  const input = { subject: 's', start: '2026-07-01T09:00Z', end: '2026-07-01T10:00Z' };

  it('returns the join URL of a Teams meeting', async () => {
    on('INVITE');
    const { svc } = answering(() => online());
    const result = await svc.createEvent({ ...input, attendees: ['jdoe@example.com'] });
    expect(result).toMatchObject({ hasTeamsLink: true, teamsJoinUrl: JOIN });
  });

  it('reads the event once more when the reply has no link yet', async () => {
    on('INVITE');
    const { svc, requests } = answering((r) => (r.method === 'POST' ? event() : online()));
    const result = await svc.createEvent({ ...input, attendees: ['jdoe@example.com'] });
    expect(requests.map((r) => r.method)).toEqual(['POST', 'GET']);
    expect(result.hasTeamsLink).toBe(true);
  });

  it('keeps the invitation result when that second read fails, and warns', async () => {
    on('INVITE');
    const { svc } = answering((r) => (r.method === 'POST' ? event() : graphError(500, 'x', 'down')));
    const result = await svc.createEvent({ ...input, attendees: ['jdoe@example.com'] });
    expect(result.notified).toEqual(['jdoe@example.com']);
    expect(result.teams).toContain('WARNING');
  });

  it('says an appointment has no Teams meeting, without a second read', async () => {
    on('WRITE');
    const { svc, requests } = answering(() => event());
    const result = await svc.createEvent(input);
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ hasTeamsLink: false, teams: 'No Teams meeting.' });
  });
});
