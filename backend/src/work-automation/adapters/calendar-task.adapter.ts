import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { businessDayOf, businessDayRange } from '../../common/business-day';
import { EodAiClient } from '../eod-ai.client';
import { SourceTask } from '../task-types';
import { mailboxConnection } from './email-task.adapter';
import { CollectContext, CollectResult, MAX_SOURCE_ROWS, RecordReader, SourceConnection, TaskSourceAdapter } from './task-source-adapter';

/** Graph calendarView times come back in UTC without an offset ("2026-01-01T05:00:00.0000000"). */
export function graphInstant(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}Z`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/**
 * Today's meetings from the employee's connected Microsoft (Outlook) calendar,
 * read through python-agent, which holds the Microsoft tokens. One task per
 * meeting the person has not declined. Microsoft Graph's calendar does not
 * record whether someone actually attended, so a meeting that has ended reads
 * "Unable to verify" — it is never marked completed on the calendar's say-so.
 * Only the current business day is read; earlier meetings drop off the list.
 */
@Injectable()
export class CalendarTaskAdapter implements TaskSourceAdapter {
  private readonly logger = new Logger(CalendarTaskAdapter.name);
  readonly id = 'calendar';
  readonly label = 'Microsoft calendar meetings';
  readonly sourceTypes = ['meeting'] as const;
  readonly description = "Today's meetings on the employee's connected Outlook / Microsoft 365 calendar. Attendance is not reported by the calendar, so ended meetings show as unable to verify.";

  constructor(
    private reader: RecordReader,
    private ai: EodAiClient,
  ) {}

  async connection(_organizationId: string, userId: string): Promise<SourceConnection> {
    const c = await mailboxConnection(this.reader, 'outlook_connections', userId, 'Microsoft calendar');
    return { ...c, platforms: ['outlook_calendar'] };
  }

  async collect(ctx: CollectContext): Promise<CollectResult> {
    const people = await this.reader.find('users', { organizationId: ctx.organizationId, active: true }, { limit: 5000 });
    const orgUsers = new Set(people.map((p) => String(p._id)));
    const wanted = ctx.userId ? (orgUsers.has(ctx.userId) ? [ctx.userId] : []) : [...orgUsers];
    if (wanted.length === 0) return { tasks: [], complete: true, unresolved: 0 };
    const connections = await this.reader.find('outlook_connections', { userId: { $in: wanted } }, { limit: MAX_SOURCE_ROWS });
    const owners = [...new Set(connections.filter((c) => c.status !== 'needs_reauth').map((c) => String(c.userId)))];
    const unverified: NonNullable<CollectResult['unverified']> = [];
    for (const userId of new Set(connections.filter((c) => c.status === 'needs_reauth').map((c) => String(c.userId)))) {
      if (!owners.includes(userId)) unverified.push({ userId, reason: 'The Microsoft calendar needs to be reconnected.' });
    }

    const date = businessDayOf(ctx.timezone, ctx.now);
    const { start, end } = businessDayRange(ctx.timezone, date, date);
    const tasks: SourceTask[] = [];
    let complete = true;
    for (const userId of owners) {
      let result;
      try {
        result = await this.ai.meetings(ctx.organizationId, userId, start, end);
      } catch (err) {
        this.logger.warn(`Calendar read failed for ${userId}: ${(err as Error).message}`);
        complete = false;
        unverified.push({ userId, reason: 'The Microsoft calendar could not be read on the last check.' });
        continue;
      }
      if (!result.connected) {
        unverified.push({ userId, reason: 'The Microsoft calendar is not connected any more.' });
        continue;
      }
      for (const m of result.meetings) {
        const startsAt = graphInstant(m.start);
        const endsAt = graphInstant(m.end);
        if (!startsAt || !endsAt) continue;
        const id = m.id ?? createHash('sha1').update(`${m.title}|${m.start}`).digest('hex');
        const time = `${startsAt.toLocaleTimeString('en-GB', { timeZone: ctx.timezone, hour: '2-digit', minute: '2-digit' })}–${endsAt.toLocaleTimeString('en-GB', { timeZone: ctx.timezone, hour: '2-digit', minute: '2-digit' })}`;
        const common = {
          sourcePlatform: 'outlook_calendar',
          sourceType: 'meeting',
          sourceRecordId: `${userId}:${id}`,
          assignedTo: userId,
          title: `Meeting: ${m.title || '(no title)'}`,
          description: [time, m.organizer ? `Organizer: ${m.organizer}` : ''].filter(Boolean).join(' · '),
          priority: 'medium' as const,
          dueDate: endsAt,
          sourceUrl: m.webLink,
          sourceStatus: m.response ?? undefined,
        };
        if (m.response === 'declined') {
          tasks.push({ ...common, state: 'closed', closure: { kind: 'withdrawn', reason: 'Meeting declined on the calendar.' } });
        } else if (endsAt.getTime() <= ctx.now.getTime()) {
          tasks.push({ ...common, state: 'open', unverifiable: 'The meeting has ended. The Microsoft calendar does not record attendance, so it cannot be verified.' });
        } else {
          tasks.push({ ...common, state: 'open', workState: startsAt.getTime() <= ctx.now.getTime() ? 'in_progress' : 'pending' });
        }
      }
    }
    return { tasks, complete, unresolved: 0, unverified };
  }
}
