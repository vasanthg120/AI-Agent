import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, isValidObjectId, Model, Types } from 'mongoose';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { Conversation, ConversationDocument } from './schemas/conversation.schema';

/**
 * Read-only history of a conversation's delegated executions (Phase 8.1), from
 * the `delegated_executions` trace python-agent writes when a request ends
 * (python-agent/app/agent/dynamic/execution_report.py).
 *
 * Who may read a record: the signed-in user, for a conversation they own, in the
 * organization their token names. All three are enforced twice: the conversation
 * must belong to the user, and the executions are filtered on the token's
 * organization and user as well as the conversation id. Nothing identifying the
 * owner is ever taken from the request.
 *
 * Only an allow-listed set of fields is read from Mongo and returned: no task
 * text, results, prompts, tool input, costs or credentials (the stored record
 * has costs, so a projection, not a "remove the bad fields" step, is the guard).
 */

export const DEFAULT_EXECUTION_LIMIT = 10;
export const MAX_EXECUTION_LIMIT = 25;
/** The stream contract's own cap on agents per request (stream_events.py). */
export const MAX_AGENTS_PER_EXECUTION = 100;

const COLLECTION = 'delegated_executions';

/** Serves list() below: equality on the three owner fields, newest first. Without
 * it the query scans the collection (it only had a completedAt index). Created
 * once, idempotently; adding an index changes no document. */
export const HISTORY_INDEX = { organizationId: 1, userId: 1, conversationId: 1, _id: -1 } as const;
export const HISTORY_INDEX_NAME = 'chat_execution_history';

const PROJECTION = {
  requestId: 1,
  status: 1,
  startedAt: 1,
  completedAt: 1,
  'tasks.taskId': 1,
  'tasks.parentTaskId': 1,
  'tasks.agentRole': 1,
  'tasks.dependencies': 1,
  'tasks.status': 1,
  'tasks.failureReason': 1,
  'tasks.retryCount': 1,
  'tasks.startedAt': 1,
  'tasks.completedAt': 1,
} as const;

/** Same names the live stream uses (stream_events.py _FAILURE_REASONS). */
const REASONS: Record<string, string> = {
  budget_exhausted: 'budget_exceeded',
  timed_out: 'timed_out',
  cancelled: 'cancelled',
  dependency_failed: 'dependency_failed',
};

const AGENT_STATUS: Record<string, 'completed' | 'partial' | 'failed' | undefined> = {
  done: 'completed',
  partial: 'partial',
  failed: 'failed',
};

export interface ExecutionAgentHistory {
  id: string;
  name: string;
  parentId: string | null;
  dependsOn: string[];
  /** `pending` = the record ended before this agent finished (not a result). */
  status: 'pending' | 'completed' | 'partial' | 'failed';
  reason: string | null;
  attempt: number;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
}

export interface ExecutionHistoryItem {
  requestId: string;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  agents: ExecutionAgentHistory[];
  /** More agents existed than the cap; the rest are not returned. */
  truncated: boolean;
}

export interface ExecutionHistoryPage {
  conversationId: string;
  executions: ExecutionHistoryItem[];
  /** Pass as `before` for the next (older) page; null when there is none. */
  nextCursor: string | null;
}

/** A stored timestamp is trusted only if it is a real date. Never invented. */
function toDate(value: unknown): Date | null {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date : null;
}

/** Elapsed time from two persisted timestamps; null if either is missing or they are out of order. */
export function durationBetween(start: Date | null, end: Date | null): number | null {
  if (!start || !end) return null;
  const ms = end.getTime() - start.getTime();
  return ms >= 0 ? ms : null;
}

const iso = (date: Date | null): string | null => (date ? date.toISOString() : null);
const text = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback);

function toAgent(task: Record<string, unknown>, rootId: string | null): ExecutionAgentHistory | null {
  const id = text(task.taskId);
  if (!id || id === rootId) return null;
  const started = toDate(task.startedAt);
  // An agent that never started has no end time worth showing.
  const completed = started ? toDate(task.completedAt) : null;
  const status: ExecutionAgentHistory['status'] = AGENT_STATUS[text(task.status)] ?? 'pending';
  const parent = text(task.parentTaskId);
  return {
    id,
    name: text(task.agentRole, 'sub-agent'),
    // The master agent has no row of its own, so its children are the roots.
    parentId: parent && parent !== rootId ? parent : null,
    dependsOn: Array.isArray(task.dependencies) ? task.dependencies.filter((d): d is string => typeof d === 'string') : [],
    status,
    reason: status === 'failed' ? (REASONS[text(task.failureReason)] ?? null) : null,
    attempt: typeof task.retryCount === 'number' && task.retryCount > 0 ? task.retryCount : 0,
    startedAt: iso(started),
    // Only a finished agent has an end; a stored one on an unfinished agent is not trusted.
    completedAt: status === 'pending' ? null : iso(completed),
    durationMs: status === 'pending' ? null : durationBetween(started, completed),
  };
}

export function toHistoryItem(doc: Record<string, unknown>): ExecutionHistoryItem {
  const tasks = Array.isArray(doc.tasks) ? (doc.tasks as Record<string, unknown>[]).filter((t) => t && typeof t === 'object') : [];
  // plan[0] is the master agent: the one task with no parent.
  const root = tasks.find((t) => text(t.taskId) && !text(t.parentTaskId));
  const rootId = root ? text(root.taskId) : null;
  const agents = tasks.flatMap((t) => {
    const agent = toAgent(t, rootId);
    return agent ? [agent] : [];
  });
  const started = toDate(doc.startedAt);
  const completed = toDate(doc.completedAt);
  return {
    requestId: text(doc.requestId),
    status: text(doc.status, 'unknown'),
    startedAt: iso(started),
    completedAt: iso(completed),
    durationMs: durationBetween(started, completed),
    agents: agents.slice(0, MAX_AGENTS_PER_EXECUTION),
    truncated: agents.length > MAX_AGENTS_PER_EXECUTION,
  };
}

@Injectable()
export class ChatExecutionHistoryService implements OnModuleInit {
  private readonly logger = new Logger(ChatExecutionHistoryService.name);

  constructor(
    @InjectModel(Conversation.name) private readonly conversationModel: Model<ConversationDocument>,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  /** Best effort: history still works (more slowly) if the index can't be made. */
  async onModuleInit(): Promise<void> {
    try {
      await this.connection.collection(COLLECTION).createIndex(HISTORY_INDEX, { name: HISTORY_INDEX_NAME });
    } catch (err) {
      this.logger.warn(`Could not create the ${HISTORY_INDEX_NAME} index: ${(err as Error).name}`);
    }
  }

  async list(user: JwtPayload, conversationId: string, limit?: number, before?: string): Promise<ExecutionHistoryPage> {
    if (typeof conversationId !== 'string' || !/^[0-9a-f]{24}$/i.test(conversationId) || !isValidObjectId(conversationId)) {
      throw new BadRequestException('Invalid conversation id');
    }
    if (before !== undefined && !/^[0-9a-f]{24}$/i.test(before)) throw new BadRequestException('Invalid cursor');
    // Both come from the authenticated token, never from the request.
    const userId = user?.sub;
    const organizationId = user?.organizationId;
    if (!userId || !organizationId) throw new NotFoundException('Conversation not found');

    // Same ownership rule as getConversation, plus the token's organization.
    const conversation = await this.conversationModel
      .findOne({ _id: new Types.ObjectId(conversationId), userId }, { organizationId: 1 })
      .lean()
      .exec();
    if (!conversation || (conversation.organizationId && conversation.organizationId !== organizationId)) {
      // Not found and not yours look the same.
      throw new NotFoundException('Conversation not found');
    }

    const size = Math.min(Math.max(Number.isInteger(limit) ? (limit as number) : DEFAULT_EXECUTION_LIMIT, 1), MAX_EXECUTION_LIMIT);
    const docs = await this.connection
      .collection(COLLECTION)
      .find(
        {
          organizationId,
          userId,
          conversationId,
          ...(before ? { _id: { $lt: new Types.ObjectId(before) } } : {}),
        },
        { projection: PROJECTION },
      )
      .sort({ _id: -1 })
      .limit(size + 1)
      .toArray();

    const page = docs.slice(0, size);
    return {
      conversationId,
      // Oldest first, as the conversation reads.
      executions: page.map((d) => toHistoryItem(d as Record<string, unknown>)).reverse(),
      nextCursor: docs.length > size ? String(page[page.length - 1]._id) : null,
    };
  }
}
