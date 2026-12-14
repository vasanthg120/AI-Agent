import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ReportsJobFailures } from '../../agent-monitoring/ingest/failure-reporter';
import { CustomDomainService } from './custom-domain.service';

/** Domains checked per run, one after another: each check is one TLS handshake. */
const BATCH = 10;

/**
 * Keeps every verified domain's certificate status true without anyone pressing a
 * button: provisioning domains are re-checked on a back-off (each check's
 * handshake also asks the TLS proxy to issue), active ones daily so a lapsed
 * renewal shows up as an error weeks before expiry, failed and expired ones
 * every few hours so a fixed proxy turns them active again.
 *
 * Domains are claimed one by one in the database before they're checked, so
 * several backend processes can run this side by side.
 */
@Injectable()
export class CertificateMonitorService {
  private readonly logger = new Logger(CertificateMonitorService.name);
  private running = false;

  constructor(private readonly domains: CustomDomainService) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  @ReportsJobFailures('custom_domain_certificates')
  async tick(now = new Date()): Promise<number> {
    if (this.running || process.env.CUSTOM_DOMAIN_CERT_MONITOR === 'off' || process.env.NODE_ENV === 'test') return 0;
    this.running = true;
    try {
      return await this.runOnce(now);
    } finally {
      this.running = false;
    }
  }

  /** One pass over the due domains (public for tests). */
  async runOnce(now = new Date()): Promise<number> {
    const due = await this.domains.claimDueCertificateChecks(BATCH, now);
    for (const doc of due) {
      try {
        await this.domains.runCertificateCheck(doc, now);
      } catch (err) {
        this.logger.warn(`Certificate check of ${doc.domain} failed: ${(err as Error).message}`);
      }
    }
    return due.length;
  }
}
