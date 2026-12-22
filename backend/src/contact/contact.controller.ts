import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { PermissionExempt } from '../common/permissions/permission.decorator';
import { CreateContactInquiryDto } from './dto/create-contact-inquiry.dto';
import { ContactService } from './contact.service';

// The public website's Contact Us form: no sign-in. Far tighter than the
// app-wide rate limit — a person sends this once or twice, never dozens of times.
const CONTACT_THROTTLE = { default: { limit: 5, ttl: 10 * 60_000 } };

@PermissionExempt('public')
@Controller('contact')
export class ContactController {
  constructor(private readonly contact: ContactService) {}

  @Throttle(CONTACT_THROTTLE)
  @Post()
  @HttpCode(201)
  submit(@Body() dto: CreateContactInquiryDto, @Req() req: Request) {
    return this.contact.submit(dto, { ip: req.ip, userAgent: req.headers['user-agent'] });
  }
}
