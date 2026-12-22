import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ContactController } from './contact.controller';
import { ContactService } from './contact.service';
import { ContactInquiry, ContactInquirySchema } from './schemas/contact-inquiry.schema';

// The public website's Contact Us form. MailService comes from the global MailModule.
@Module({
  imports: [MongooseModule.forFeature([{ name: ContactInquiry.name, schema: ContactInquirySchema }])],
  controllers: [ContactController],
  providers: [ContactService],
})
export class ContactModule {}
