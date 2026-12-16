import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type ContactInquiryDocument = ContactInquiry & Document<Types.ObjectId>;

// One enquiry from the public website's Contact Us form. Not tied to any
// organization: the sender has no account (yet).
@Schema({ timestamps: true, collection: 'contact_inquiries' })
export class ContactInquiry {
  @Prop({ required: true })
  fullName!: string;

  @Prop({ required: true, index: true })
  email!: string;

  @Prop({ required: true })
  companyName!: string;

  @Prop({ required: true })
  phone!: string;

  @Prop()
  companyWebsite?: string;

  @Prop({ required: true })
  industry!: string;

  @Prop()
  employees?: string;

  @Prop({ required: true })
  subject!: string;

  @Prop({ required: true })
  message!: string;

  /** new → contacted → closed; set by whoever follows it up. */
  @Prop({ default: 'new', index: true })
  status!: string;

  /** Whether the notification email left HaiVE, and if not, why. */
  @Prop({ default: false })
  notified!: boolean;

  @Prop()
  notifyProblem?: string;

  @Prop()
  ip?: string;

  @Prop()
  userAgent?: string;
}

export const ContactInquirySchema = SchemaFactory.createForClass(ContactInquiry);
ContactInquirySchema.index({ createdAt: -1 });
