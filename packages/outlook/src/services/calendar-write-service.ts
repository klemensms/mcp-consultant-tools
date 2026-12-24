/**
 * Changing calendars. Which switch a call needs depends on what it does:
 * a change that notifies nobody on your own calendar needs
 * OUTLOOK_ENABLE_CALENDAR_WRITE; anything that notifies another person needs
 * OUTLOOK_ENABLE_CALENDAR_INVITE; any change on a calendar you are a delegate
 * on needs OUTLOOK_ENABLE_CALENDAR_DELEGATE, plus invite when it notifies.
 * Graph sends invitations, updates and cancellations the moment the call is
 * made; there is no draft meeting.
 */
import type { Client } from '@microsoft/microsoft-graph-client';
import { isEnabled } from '@mcp-consultant-tools/m365-core';
import { permissionHint, requireCalendarSwitch } from '../permissions.js';
import type { CalendarGroup } from '../permissions.js';
import type { GraphClientProvider } from './mail-read-service.js';
import { calendarRoot, graphTime, toUtc } from './calendar-shared.js';
import { bodyWithTeamsBlock } from './teams-block.js';
import type { EventChangeResult } from '../types.js';

export const NO_ONE_NOTIFIED = 'No one was notified.';

export interface CreateEventInput {
  subject: string; start: string; end: string;
  attendees?: string[]; optionalAttendees?: string[];
  location?: string; body?: string;
  /** Default: true when there are attendees, false otherwise. */
  teamsMeeting?: boolean;
  /** Default false. Task 6. */
  recordAutomatically?: boolean;
  showAs?: 'free' | 'tentative' | 'busy' | 'oof' | 'workingElsewhere';
  /** true: private, false: normal, left out: not sent. */
  private?: boolean;
  /** Email of the calendar's owner, to act as their delegate. */
  calendarOwner?: string;
}

export interface UpdateEventInput {
  eventId: string; calendarOwner?: string;
  subject?: string; start?: string; end?: string; location?: string; body?: string;
  /** Replaces the attendee list when given. */
  attendees?: string[]; optionalAttendees?: string[];
  /** Default: true when the event gains its first attendees. False is refused on a Teams meeting. */
  teamsMeeting?: boolean;
  /** true: private, false: normal, left out: unchanged. */
  private?: boolean;
  recordAutomatically?: boolean;
}

function notifiedLine(notified: string[]): string {
  return notified.length ? `Notified: ${notified.join(', ')}.` : NO_ONE_NOTIFIED;
}

const ONLINE = { isOnlineMeeting: true, onlineMeetingProvider: 'teamsForBusiness' };
const HOW_TO_ADD = 'To add one, call calendar-update-event with teamsMeeting: true (CLI: calendar update --teams).';

/** What the caller is told about the Teams meeting, read from the event as it is after the change. */
function teamsResult(event: any, opts: { had: boolean; wanted: boolean; linkOnly?: boolean }) {
  const linkOnly = opts.linkOnly
    ? ' Its joining details could not be read, so only the join link was kept under the new text (no meeting ID, passcode or dial-in).' : '';
  if (event?.unconfirmed) {
    return { teams: `WARNING: the Teams meeting could not be confirmed, because reading the event again failed. Check it with calendar-get-event.${linkOnly}` };
  }
  const teamsJoinUrl: string | undefined = event?.onlineMeeting?.joinUrl || undefined;
  let teams: string;
  if (teamsJoinUrl) {
    teams = opts.had ? `Teams meeting: still on.${linkOnly}` : 'Teams meeting: added.';
  } else if (opts.had) {
    teams = `WARNING: this event was an online meeting before the change and has no join link now. ${HOW_TO_ADD} The new link will differ from the old one.`;
  } else if (opts.wanted) {
    teams = `WARNING: a Teams meeting was asked for, but the event has no join link. Read it again with calendar-get-event. ${HOW_TO_ADD}`;
  } else if (addressesOf(event ?? {}).length > 0) {
    teams = `This meeting has no Teams link. ${HOW_TO_ADD}`;
  } else {
    teams = 'No Teams meeting.';
  }
  return { hasTeamsLink: Boolean(teamsJoinUrl), ...(teamsJoinUrl ? { teamsJoinUrl } : {}), teams };
}

function sensitivityOf(value: boolean | undefined) {
  return value === undefined ? {} : { sensitivity: value ? 'private' : 'normal' };
}

function addressesOf(event: any): string[] {
  return (event.attendees ?? []).map((a: any) => a.emailAddress?.address).filter(Boolean);
}

function attendeeList(required: string[] = [], optional: string[] = []) {
  return [
    ...required.map((address) => ({ type: 'required', emailAddress: { address } })),
    ...optional.map((address) => ({ type: 'optional', emailAddress: { address } })),
  ];
}

function checkOrder(start: string, end: string): void {
  if (toUtc(end, 'end') <= toUtc(start, 'start')) {
    throw new Error('end must be after start.');
  }
}

function gate(owner: string | undefined, notifies: boolean): void {
  if (owner) {
    requireCalendarSwitch('calendar-delegate');
    if (notifies) requireCalendarSwitch('calendar-invite');
    return;
  }
  requireCalendarSwitch(notifies ? 'calendar-invite' : 'calendar-write');
}

/** Before reading an event to decide: refuse at once when no switch could allow the change. */
function pregate(owner: string | undefined): void {
  if (owner) {
    requireCalendarSwitch('calendar-delegate');
    return;
  }
  if (!isEnabled('OUTLOOK_ENABLE_CALENDAR_WRITE') && !isEnabled('OUTLOOK_ENABLE_CALENDAR_INVITE')) {
    throw new Error(
      'Changing your calendar is disabled. Set OUTLOOK_ENABLE_CALENDAR_WRITE=true for appointments that notify nobody, ' +
        'or OUTLOOK_ENABLE_CALENDAR_INVITE=true for meetings with attendees.'
    );
  }
}

function hintGroup(owner: string | undefined, notifies: boolean): CalendarGroup {
  return owner ? 'calendar-delegate' : notifies ? 'calendar-invite' : 'calendar-write';
}

export class CalendarWriteService {
  constructor(private readonly auth: GraphClientProvider) {}

  private get graph(): Client {
    return this.auth.getGraphClient();
  }

  private eventPath(eventId: string, owner?: string): string {
    return `${calendarRoot(owner)}/events/${encodeURIComponent(eventId)}`;
  }

  private async readEvent(eventId: string, owner?: string, withBody = false): Promise<any> {
    try {
      return await this.graph.api(this.eventPath(eventId, owner))
        .select(['id', 'subject', 'isOrganizer', 'attendees', 'organizer', 'onlineMeeting', 'isOnlineMeeting', 'allowNewTimeProposals', 'sensitivity', 'webLink', ...(withBody ? ['body'] : [])])
        .get();
    } catch (error) {
      throw permissionHint(error, owner ? 'calendar-delegate' : 'calendar-read');
    }
  }

  /** The event with its join link: read once more when a link is expected and the reply has none yet. */
  private async withTeamsLink(event: any, eventId: string, owner: string | undefined, expected: boolean): Promise<any> {
    if (!expected || event?.onlineMeeting?.joinUrl) return event;
    try {
      return await this.readEvent(eventId, owner);
    } catch {
      return { ...event, unconfirmed: true };
    }
  }

  /**
   * Set recordAutomatically on the Teams meeting behind an event. It only
   * takes effect before the meeting starts. Never touches transcription: Graph
   * has no setting that starts transcription alone.
   */
  private async setRecording(event: any, owner: string | undefined, record: boolean): Promise<string> {
    if (owner) {
      return 'Recording was not set: Microsoft does not support changing it for a meeting on a delegate calendar.';
    }
    const joinUrl = event?.onlineMeeting?.joinUrl;
    if (!joinUrl) {
      return event?.unconfirmed
        ? 'Recording was not set: the Teams meeting could not be confirmed.'
        : 'Recording was not set: this is not a Teams meeting.';
    }
    try {
      const found = await this.graph.api('/me/onlineMeetings')
        .filter(encodeURIComponent(`JoinWebUrl eq '${joinUrl.replace(/'/g, "''")}'`))
        .get();
      const meetingId = found.value?.[0]?.id;
      if (!meetingId) {
        return 'Recording was not set: the Teams meeting behind this event was not found.';
      }
      await this.graph.api(`/me/onlineMeetings/${encodeURIComponent(meetingId)}`).patch({ recordAutomatically: record });
      return record ? 'Recording will start automatically when the meeting starts.' : 'Automatic recording is off.';
    } catch (error) {
      return `Recording was not set: ${permissionHint(error, 'calendar-recording').message}`;
    }
  }

  async createEvent(input: CreateEventInput): Promise<EventChangeResult> {
    if (!input.subject?.trim()) throw new Error('subject is required.');
    const attendees = attendeeList(input.attendees, input.optionalAttendees);
    const notifies = attendees.length > 0;
    gate(input.calendarOwner, notifies);
    checkOrder(input.start, input.end);
    const teams = input.teamsMeeting ?? notifies;
    const event: Record<string, unknown> = {
      subject: input.subject,
      start: graphTime(input.start, 'start'),
      end: graphTime(input.end, 'end'),
      attendees,
      ...(teams ? ONLINE : { isOnlineMeeting: false }),
      ...(input.location ? { location: { displayName: input.location } } : {}),
      ...(input.body ? { body: { contentType: 'text', content: input.body } } : {}),
      ...(input.showAs ? { showAs: input.showAs } : {}),
      ...sensitivityOf(input.private),
    };
    let created: any;
    try {
      created = await this.graph.api(`${calendarRoot(input.calendarOwner)}/events`).post(event);
    } catch (error) {
      throw permissionHint(error, hintGroup(input.calendarOwner, notifies));
    }
    created = await this.withTeamsLink(created, created.id, input.calendarOwner, teams);
    const notified = attendees.map((a) => a.emailAddress.address);
    const result: EventChangeResult = {
      eventId: created.id, webLink: created.webLink ?? '', notified, message: notifiedLine(notified),
      ...(created.sensitivity ? { sensitivity: created.sensitivity } : {}),
      ...teamsResult({ ...created, attendees }, { had: false, wanted: teams }),
    };
    if (input.recordAutomatically) {
      result.recording = await this.setRecording(created, input.calendarOwner, true);
    }
    return result;
  }

  async updateEvent(input: UpdateEventInput): Promise<EventChangeResult> {
    pregate(input.calendarOwner);
    const existing = await this.readEvent(input.eventId, input.calendarOwner, input.body !== undefined);
    if (!existing.isOrganizer) {
      throw new Error('Only meetings you organise can be changed. To answer an invitation, use calendar-respond-to-event.');
    }
    const replacing = input.attendees !== undefined || input.optionalAttendees !== undefined;
    const attendees = replacing ? attendeeList(input.attendees, input.optionalAttendees) : undefined;
    const notified = attendees ? attendees.map((a) => a.emailAddress.address) : addressesOf(existing);
    const notifies = notified.length > 0 || addressesOf(existing).length > 0;
    gate(input.calendarOwner, notifies);
    if (input.start && input.end) checkOrder(input.start, input.end);
    const joinUrl: string | undefined = existing.onlineMeeting?.joinUrl || undefined;
    if (input.teamsMeeting === false && (joinUrl || existing.isOnlineMeeting)) {
      throw new Error('A Teams meeting cannot be switched off here: Microsoft Graph ignores it. Nothing was changed. Switch it off in Outlook.');
    }
    if (input.body !== undefined && existing.isOnlineMeeting && !joinUrl) {
      throw new Error(
        'Nothing was changed: a new body would switch the online meeting off, and the event has no join link to keep in it. ' +
          'Try again in a minute if the meeting was only just created, or change the text in Outlook.'
      );
    }
    const gainsAttendees = notified.length > 0 && addressesOf(existing).length === 0;
    const addTeams = !joinUrl && (input.teamsMeeting ?? (gainsAttendees && !existing.isOnlineMeeting));
    // A body that already carries the join URL keeps the meeting on, so it goes out as given.
    const kept = joinUrl !== undefined && input.body !== undefined && !input.body.includes(joinUrl)
      ? bodyWithTeamsBlock(input.body, existing.body?.content ?? '', joinUrl)
      : undefined;
    const patch: Record<string, unknown> = {
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.start ? { start: graphTime(input.start, 'start') } : {}),
      ...(input.end ? { end: graphTime(input.end, 'end') } : {}),
      ...(input.location !== undefined ? { location: { displayName: input.location } } : {}),
      ...(input.body !== undefined
        ? { body: kept ? { contentType: 'html', content: kept.html } : { contentType: 'text', content: input.body } }
        : {}),
      ...sensitivityOf(input.private),
      ...(attendees ? { attendees } : {}),
      ...(addTeams ? ONLINE : {}),
    };
    let updated: any = existing;
    if (Object.keys(patch).length > 0) {
      try {
        updated = await this.graph.api(this.eventPath(input.eventId, input.calendarOwner)).patch(patch);
      } catch (error) {
        throw permissionHint(error, hintGroup(input.calendarOwner, notifies));
      }
    }
    const had = joinUrl !== undefined || Boolean(existing.isOnlineMeeting);
    updated = await this.withTeamsLink(updated, input.eventId, input.calendarOwner, addTeams || had);
    const sent = Object.keys(patch).length > 0 ? notified : [];
    const result: EventChangeResult = {
      eventId: input.eventId, webLink: updated?.webLink ?? existing.webLink ?? '', notified: sent, message: notifiedLine(sent),
      ...(updated?.sensitivity ? { sensitivity: updated.sensitivity } : {}),
      ...teamsResult(attendees ? { ...updated, attendees } : updated, {
        had, wanted: addTeams, linkOnly: kept?.complete === false,
      }),
    };
    if (input.recordAutomatically !== undefined) {
      result.recording = await this.setRecording(updated.unconfirmed ? { ...existing, unconfirmed: true } : updated, input.calendarOwner, input.recordAutomatically);
    }
    return result;
  }

  async cancelEvent(input: { eventId: string; comment?: string; calendarOwner?: string }): Promise<EventChangeResult> {
    pregate(input.calendarOwner);
    const existing = await this.readEvent(input.eventId, input.calendarOwner);
    if (!existing.isOrganizer) {
      throw new Error('Only meetings you organise can be cancelled. To leave a meeting someone else organises, decline it with calendar-respond-to-event.');
    }
    const attendees = addressesOf(existing);
    const notifies = attendees.length > 0;
    gate(input.calendarOwner, notifies);
    const path = this.eventPath(input.eventId, input.calendarOwner);
    try {
      if (notifies) {
        await this.graph.api(`${path}/cancel`).post(input.comment ? { comment: input.comment } : {});
      } else {
        await this.graph.api(path).delete();
      }
    } catch (error) {
      throw permissionHint(error, hintGroup(input.calendarOwner, notifies));
    }
    return {
      eventId: input.eventId,
      webLink: existing.webLink ?? '',
      notified: attendees,
      message: notifies
        ? `Cancelled. ${notifiedLine(attendees)}`
        : `Deleted; the appointment is in Deleted Items. ${NO_ONE_NOTIFIED}`,
    };
  }

  async respondToEvent(input: {
    eventId: string; response: 'accept' | 'tentativelyAccept' | 'decline'; comment?: string; calendarOwner?: string;
    /** Suggest another time; Graph takes it only with tentativelyAccept or decline. */
    proposedStart?: string; proposedEnd?: string;
  }): Promise<EventChangeResult> {
    gate(input.calendarOwner, true);
    const proposing = Boolean(input.proposedStart || input.proposedEnd);
    if (proposing && !(input.proposedStart && input.proposedEnd)) {
      throw new Error('Give both proposedStart and proposedEnd to propose a new time.');
    }
    if (proposing && input.response === 'accept') {
      throw new Error('A new time can only be proposed with tentativelyAccept or decline, not accept.');
    }
    const proposedNewTime = proposing
      ? { start: graphTime(input.proposedStart!, 'proposedStart'), end: graphTime(input.proposedEnd!, 'proposedEnd') }
      : undefined;
    const existing = await this.readEvent(input.eventId, input.calendarOwner);
    if (existing.isOrganizer) {
      throw new Error('You organise this meeting, so there is no invitation to answer. Use calendar-update-event or calendar-cancel-event.');
    }
    if (proposing && existing.allowNewTimeProposals === false) {
      throw new Error('The organiser does not allow new time proposals on this meeting. Decline or tentatively accept with a comment instead.');
    }
    try {
      await this.graph.api(`${this.eventPath(input.eventId, input.calendarOwner)}/${input.response}`)
        .post({ ...(input.comment ? { comment: input.comment } : {}), sendResponse: true, ...(proposedNewTime ? { proposedNewTime } : {}) });
    } catch (error) {
      throw permissionHint(error, hintGroup(input.calendarOwner, true));
    }
    const organiser = existing.organizer?.emailAddress?.address;
    const notified = organiser ? [organiser] : [];
    const proposed = proposedNewTime ? `Proposed ${input.proposedStart} to ${input.proposedEnd}. ` : '';
    return { eventId: input.eventId, webLink: existing.webLink ?? '', notified, message: proposed + notifiedLine(notified) };
  }
}
