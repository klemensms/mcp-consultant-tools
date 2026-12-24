import { describe, it, expect, afterEach, vi } from 'vitest';
import { Command } from 'commander';
import { registerCalendarCommands, registerCalendarWriteCommands } from '../calendar-commands.js';

vi.mock('../../output.js', () => ({
  outputResult: (r: any) => { printed.push(r.summary); },
  handleCliError: (error: unknown) => { throw error; },
}));
const printed: string[] = [];
const JOIN = 'https://teams.example.com/l/meetup-join/abc';

async function run(...args: string[]) {
  const calls: any[] = [];
  const answer = async (input: any) => {
    calls.push(input);
    return { eventId: 'EVT1', webLink: 'w', notified: [], message: 'No one was notified.', hasTeamsLink: true, teamsJoinUrl: JOIN, teams: 'Teams meeting: added.', sensitivity: 'private' };
  };
  const ctx: any = { calendarWrite: { createEvent: answer, updateEvent: answer } };
  const program = new Command();
  registerCalendarWriteCommands(registerCalendarCommands(program, ctx), ctx);
  await program.parseAsync(['node', 'cli', 'calendar', ...args]);
  return calls[0];
}
const CREATE = ['create', '--subject', 's', '--start', '2026-07-01T09:00', '--end', '2026-07-01T10:00'];

afterEach(() => { printed.length = 0; });

describe('calendar create and update: the Teams and private options', () => {
  it.each([[CREATE], [['update', 'EVT1']]])('leaves the default to the service, and passes --teams and --no-teams (%j)', async (base) => {
    expect((await run(...base)).teamsMeeting).toBeUndefined();
    expect((await run(...base, '--teams')).teamsMeeting).toBe(true);
    expect((await run(...base, '--no-teams')).teamsMeeting).toBe(false);
  });

  it.each([[CREATE], [['update', 'EVT1']]])('passes --private and --no-private, and nothing when left out (%j)', async (base) => {
    expect((await run(...base)).private).toBeUndefined();
    expect((await run(...base, '--private')).private).toBe(true);
    expect((await run(...base, '--no-private')).private).toBe(false);
    expect(printed[0]).toContain('Sensitivity: private');
  });

  it.each([[CREATE], [['update', 'EVT1']]])('prints the Teams line and the join link (%j)', async (base) => {
    await run(...base);
    expect(printed[0]).toContain('Teams meeting: added.');
    expect(printed[0]).toContain(JOIN);
  });
});
