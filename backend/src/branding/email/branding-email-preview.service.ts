import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailContent, invitationEmail, notificationEmail, passwordResetOtp } from '../../mail/templates';
import { BrandingAssetsService } from '../branding-assets.service';
import { BrandingService } from '../branding.service';
import { BrandingConfig, completeBrandingConfig } from '../theme/brand-config';
import { BrandingCapabilities, computeEffectiveBranding, computeEmailBrand } from '../theme/effective-branding';

export const EMAIL_PREVIEW_TEMPLATES = ['invitation', 'notification', 'password_reset'] as const;
export type EmailPreviewTemplate = (typeof EMAIL_PREVIEW_TEMPLATES)[number];

export interface EmailPreview extends EmailContent {
  template: EmailPreviewTemplate;
  /** The From display name the email would carry (the address is always the platform's). */
  senderName: string | null;
  replyTo: string | null;
}

// The branding editor's email preview: the DRAFT, run through the exact
// templates the mail service sends, with the plan applied — so what an
// administrator sees is what recipients would get after publishing. Nothing is
// sent. The logo is inlined because the editor's preview frame can't carry the
// administrator's credentials to fetch an unpublished image.
@Injectable()
export class BrandingEmailPreviewService {
  constructor(
    private readonly branding: BrandingService,
    private readonly assets: BrandingAssetsService,
    private readonly config: ConfigService,
  ) {}

  /** `draft`: an unsaved draft from the editor, previewed as typed; otherwise the saved draft. */
  async render(organizationId: string, template: string, capsOverride?: BrandingCapabilities, draft?: BrandingConfig): Promise<EmailPreview> {
    if (!(EMAIL_PREVIEW_TEMPLATES as readonly string[]).includes(template)) {
      throw new BadRequestException(`template must be one of: ${EMAIL_PREVIEW_TEMPLATES.join(', ')}`);
    }
    const state = await this.branding.getState(organizationId, capsOverride);
    const config = draft ? completeBrandingConfig(draft) : state.draft;
    const effective = computeEffectiveBranding(config, state.capabilities, {
      version: state.publishedVersion,
      assetUrl: (id) => id,
    });
    const logoId = effective.assets.logoUrl;
    const logo = logoId && config.email?.showLogo !== false ? await this.assets.dataUriForOrganization(organizationId, logoId) : undefined;
    const brand = computeEmailBrand(effective, config.email, state.capabilities, () => logo);
    const appUrl = this.config.get<string>('mail.appUrl') ?? '';
    const sample = effective.companyName ?? brand.name;

    let content: EmailContent;
    switch (template as EmailPreviewTemplate) {
      case 'invitation':
        content = invitationEmail('Alex Morgan', sample, `${appUrl.replace(/\/+$/, '') || 'https://example.com'}/activate?token=preview`, brand);
        break;
      case 'notification':
        content = notificationEmail('Your weekly pipeline report is ready', 'Three deals moved forward this week and two need a follow-up.', appUrl, brand);
        break;
      case 'password_reset':
        content = passwordResetOtp('482913', brand);
        break;
    }
    return {
      template: template as EmailPreviewTemplate,
      ...content,
      senderName: brand.senderName ?? null,
      replyTo: brand.replyTo ?? null,
    };
  }
}
