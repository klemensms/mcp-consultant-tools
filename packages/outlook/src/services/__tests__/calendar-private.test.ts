import { describe, it, expect, afterEach } from 'vitest';
import { z } from 'zod';
import { registerCalendarWriteTools } from '../../tools/calendar-write-tools.js';
import { CalendarWriteService } from '../calendar-write-service.js';
import { recordingGraph, graphError } from '../../__tests__/graph-recorder.js';
import { CALENDAR_SWITCHES } from '../../permissions.js';

const EVENT = { id: 'EVT1', isOrganizer: true, subject: 'Focus', webLink: 'w', attendees: [], sensitivity: 'normal' };

/** A Graph that keeps what is written to the event, as Outlook does. */
function calendar(start: object = EVENT) {
  let current: any = { ...start };
  const graph = recordingGraph((r) => {
    if (r.method === 'POST') current = { ...EVENT, ...r.body };
    if (r.method === 'PATCH') current = { ...current, ...r.body };
    return current;
  });
  return { svc: new CalendarWriteService({ getGraphClient: () => graph.client }), requests: graph.requests };
}
const sent = (requests: any[]) => requests.find((r) => r.method !== 'GET')?.body;
const CREATE = { subject: 's', start: '2026-07-01T09:00Z', end: '2026-07-01T10:00Z' };

const on = (...names: string[]) => { for (const n of names) process.env[`OUTLOOK_ENABLE_CALENDAR_${n}`] = 'true'; };
afterEach(() => { for (const name of CALENDAR_SWITCHES) delete process.env[name]; });

describe('the private option', () => {
  it.each([[true, 'private'], [false, 'normal']])('create with private %s sends and returns %s', async (value, sensitivity) => {
    on('WRITE');
    const { svc, requests } = calendar();
    const result = await svc.createEvent({ ...CREATE, private: value });
    expect(sent(requests).sensitivity).toBe(sensitivity);
    expect(result.sensitivity).toBe(sensitivity);
  });

  it.each([[true, 'normal', 'private'], [false, 'private', 'normal']])(
    'update with private %s turns %s into %s and changes nothing else', async (value, before, after) => {
      on('WRITE');
      const { svc, requests } = calendar({ ...EVENT, sensitivity: before });
      const result = await svc.updateEvent({ eventId: 'EVT1', private: value });
      expect(sent(requests)).toEqual({ sensitivity: after });
      expect(result.sensitivity).toBe(after);
    });

  it('sends no sensitivity when left out, also for an event without attendees', async () => {
    on('WRITE');
    const created = calendar();
    expect((await created.svc.createEvent(CREATE)).sensitivity).toBe('normal');
    expect(sent(created.requests)).not.toHaveProperty('sensitivity');
    const updated = calendar({ ...EVENT, sensitivity: 'private' });
    const result = await updated.svc.updateEvent({ eventId: 'EVT1', location: 'Room 1' });
    expect(Object.keys(sent(updated.requests))).toEqual(['location']);
    expect(result.sensitivity).toBe('private');
  });

  it('returns the sensitivity Outlook reports, not the one asked for', async () => {
    on('WRITE');
    const graph = recordingGraph(() => EVENT);
    const svc = new CalendarWriteService({ getGraphClient: () => graph.client });
    expect((await svc.updateEvent({ eventId: 'EVT1', private: true })).sensitivity).toBe('normal');
  });

  it('reads the sensitivity with the event, for an update that sends no change to it', async () => {
    on('WRITE');
    const { svc, requests } = calendar({ ...EVENT, sensitivity: 'private' });
    const result = await svc.updateEvent({ eventId: 'EVT1', recordAutomatically: false });
    expect(requests.map((r) => r.method)).toEqual(['GET']);
    expect(requests[0].query.$select.split(',')).toContain('sensitivity');
    expect(result.sensitivity).toBe('private');
  });

  it.each(['calendar-create-event', 'calendar-update-event'])('%s takes private, and keeps it absent when left out', (name) => {
    const schemas: Record<string, any> = {};
    registerCalendarWriteTools({ tool: (tool: string, _text: string, schema: any) => { schemas[tool] = schema; } }, {} as any);
    const parse = (extra: object) => z.object(schemas[name]).parse({ ...CREATE, eventId: 'EVT1', ...extra });
    expect(parse({ private: true })).toHaveProperty('private', true);
    expect(parse({ private: false })).toHaveProperty('private', false);
    expect(parse({})).not.toHaveProperty('private');
  });

  it('leaves the sensitivity out when the event could not be read after the change', async () => {
    on('WRITE');
    let reads = 0;
    const online = { ...EVENT, isOnlineMeeting: true, onlineMeeting: { joinUrl: 'https://teams.example.com/l/meetup-join/abc' } };
    const graph = recordingGraph((r) => {
      if (r.method === 'PATCH') return { id: 'EVT1' };
      return reads++ === 0 ? online : graphError(500, 'x', 'down');
    });
    const svc = new CalendarWriteService({ getGraphClient: () => graph.client });
    expect(await svc.updateEvent({ eventId: 'EVT1', private: true })).not.toHaveProperty('sensitivity');
    expect(graph.requests.filter((r) => r.method === 'GET').length).toBeGreaterThan(1);
  });

  it('needs the invite switch on a meeting with attendees, like any other change', async () => {
    on('WRITE');
    const { svc, requests } = calendar({ ...EVENT, attendees: [{ emailAddress: { address: 'jdoe@example.com' } }] });
    await expect(svc.updateEvent({ eventId: 'EVT1', private: true })).rejects.toThrow('OUTLOOK_ENABLE_CALENDAR_INVITE=true');
    expect(requests.map((r) => r.method)).toEqual(['GET']);
  });
});
