import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type EmailSyncCheckpointDocument = EmailSyncCheckpoint & Document<Types.ObjectId>;

/** A message the sync read but could not store. Ids and times only, never content. */
@Schema({ _id: false })
export class UnstoredMessage {
  @Prop({ required: true }) messageId: string;
  @Prop({ required: true }) receivedAt: Date;
  @Prop({ required: true, default: 1 }) attempts: number;
  @Prop() error?: string;
  // Set once it failed too often to keep the rest of the mailbox waiting for
  // it. It stays listed (and is reported to the owner) until it is stored.
  @Prop() parkedAt?: Date;
}
const UnstoredMessageSchema = SchemaFactory.createForClass(UnstoredMessage);

// How far each connected mailbox has been read. One document per mailbox.
//
// A position only ever moves over mail that has been stored: a run that stops
// half way (a crash, an outage, its time used up) leaves it where the last
// stored page ended, and the next run goes on from there. Reading the same mail
// twice is harmless (stored messages are skipped by their ids), so every run
// starts a little before its position.
@Schema({ timestamps: true, collection: 'email_sync_checkpoints' })
export class EmailSyncCheckpoint {
  @Prop({ required: true, index: true }) organizationId: string;
  @Prop({ required: true }) userId: string;
  @Prop({ required: true }) mailboxEmail: string;

  // Received mail: everything before this moment is stored (or listed in `unstored`).
  @Prop({ required: true }) coveredThrough: Date;
  // Outlook's own continuation link, kept only while a single instant holds
  // more mail than one page. It can expire; the sync then starts that instant again.
  @Prop() cursor?: string;

  // While the mailbox is behind, the last day's mail is read first so new mail
  // still shows at once: how far that look ahead has got.
  @Prop() aheadThrough?: Date;

  // Sent mail: everything from sentFrom to sentThrough is stored.
  @Prop() sentFrom?: Date;
  @Prop() sentThrough?: Date;
  // An older stretch of sent mail being read: from where, and how far so far.
  @Prop() sentBackfillFrom?: Date;
  @Prop() sentBackfillThrough?: Date;

  // The last run stopped with mail still to read; a later run continues.
  @Prop({ default: false }) moreToRead: boolean;
  // Messages stored since the mailbox last fell behind (what "catching up" has done so far).
  @Prop({ default: 0 }) catchUpStored: number;

  @Prop({ type: [UnstoredMessageSchema], default: [] }) unstored: UnstoredMessage[];

  createdAt: Date;
  updatedAt: Date;
}

export const EmailSyncCheckpointSchema = SchemaFactory.createForClass(EmailSyncCheckpoint);
EmailSyncCheckpointSchema.index({ userId: 1, mailboxEmail: 1 }, { unique: true });
EmailSyncCheckpointSchema.index({ moreToRead: 1, updatedAt: 1 }, { partialFilterExpression: { moreToRead: true } });
