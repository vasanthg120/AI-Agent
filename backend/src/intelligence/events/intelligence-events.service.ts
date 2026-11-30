import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';

// The event inbox of Haive's background intelligence (collection ai_events).
//
// Anything in the app that changes the picture of a business (a call reviewed,
// a mailbox read, a CRM synced, a task given or done) publishes one small event
// here. The orchestrator (orchestrator.service.ts) picks events up, works out
// which agents should look again, and re-checks that business, once per batch
// however many events arrived.
//
// Kept in MongoDB, like the rest of the app's background work (Redis is not a
// dependency): an event is claimed atomically, retried with backoff when the
// look fails, and set aside as "dead" after MAX_ATTEMPTS so one bad business
// never blocks the others. The same idempotency key twice is one event.

export const INTELLIGENCE_EVENTS = 'ai_events';
export const MAX_ATTEMPTS = 5;
const KEEP_DAYS = 14;

export type IntelligenceEventType = 'call.scored' | 'email.synced' | 'crm.synced' | 'task.changed' | 'manual.scan';

export interface PublishInput {
  organizationId: string;
  type: IntelligenceEventType;
  // What changed (a call, a mailbox…), for the run log.
  entity?: { type: string; id: string };
  userId?: string;
  // The same key twice is one event (a retried webhook, a double click).
  idempotencyKey?: string;
}

@Injectable()
export class IntelligenceEventsService implements OnModuleInit {
  private readonly logger = new Logger(IntelligenceEventsService.name);
  private listeners: (() => void)[] = [];

  constructor(@InjectConnection() private connection: Connection) {}

  get collection() {
    return this.connection.collection(INTELLIGENCE_EVENTS);
  }

  async onModuleInit(): Promise<void> {
    const warn = (err: Error) => this.logger.warn(`${INTELLIGENCE_EVENTS} index: ${err.message}`);
    await this.collection.createIndex({ idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } }, name: 'once' }).catch(warn);
    await this.collection.createIndex({ status: 1, availableAt: 1 }, { name: 'due' }).catch(warn);
    await this.collection.createIndex({ organizationId: 1, createdAt: -1 }, { name: 'per_business' }).catch(warn);
    await this.collection.createIndex({ createdAt: 1 }, { expireAfterSeconds: KEEP_DAYS * 24 * 60 * 60, name: 'expire' }).catch(warn);
  }

  /** Called when an event is published, so the orchestrator can start at once instead of on its next tick. */
  onPublished(listener: () => void): void {
    this.listeners.push(listener);
  }

  /**
   * Records an event. Never throws and never delays the caller: intelligence is
   * a consequence of the work, never a condition for it.
   */
  async publish(input: PublishInput, now = new Date()): Promise<boolean> {
    if (!input.organizationId) return false;
    try {
      await this.collection.insertOne({
        organizationId: input.organizationId,
        type: input.type,
        ...(input.entity ? { entity: input.entity } : {}),
        ...(input.userId ? { userId: input.userId } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        status: 'pending',
        attempts: 0,
        availableAt: now,
        createdAt: now,
      });
    } catch (err) {
      if ((err as { code?: number })?.code === 11000) return false; // already recorded
      this.logger.warn(`Intelligence event ${input.type} not recorded: ${(err as Error).message}`);
      return false;
    }
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A listener's failure is its own; the event is stored and the next tick picks it up.
      }
    }
    return true;
  }
}
