import { Cron, CronExpression } from '@nestjs/schedule';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { NotificationsService } from '../notifications/notifications.service';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { EncryptionService } from '../common/encryption/encryption.service';
import { PAYMENT_PROVIDER, PaymentProviderAdapter } from './providers/payment-provider.interface';
import { WalletService } from './wallet.service';
import { addBillingCycle, RecurringBillingCycle } from './billing-cycle.util';
import { BillingInvoiceService } from './billing-invoice.service';
import { PricingService } from './pricing.service';
import { BillingPlanPrice, BillingPlanPriceDocument } from './schemas/billing-plan-price.schema';
import { BillingSubscriptionEvent, BillingSubscriptionEventDocument } from './schemas/billing-subscription-event.schema';
import { BillingSubscription, BillingSubscriptionDocument } from './schemas/billing-subscription.schema';
import { PaymentMethod, PaymentMethodDocument } from './schemas/payment-method.schema';
import { PaymentRecord, PaymentRecordDocument } from './schemas/payment-record.schema';
import { ReportsJobFailures, reportJobFailure } from '../agent-monitoring/ingest/failure-reporter';

/**
 * Cron-driven subscription renewal — NOT gateway-native recurring billing.
 * Every billing cycle, this charges the org's saved default PaymentMethod
 * directly (the exact same chargeSavedMethod call AutoPayService.attemptRecharge
 * already makes) rather than relying on Stripe/Razorpay/Cashfree's own
 * subscription objects, so the same PaymentProviderAdapter interface covers
 * one-off purchases, AutoPay, and subscriptions uniformly.
 *
 * Entirely independent of the live chat-billing path — reserve/settle/
 * release (see reservation.service.ts) never call anything here and are
 * never called from here. A subscription's only interaction with the wallet
 * is a plain SUBSCRIPTION_GRANT credit on each successful renewal, same as
 * any other credit grant.
 */
@Injectable()
export class SubscriptionRenewalService {
  private readonly logger = new Logger(SubscriptionRenewalService.name);

  constructor(
    @InjectModel(BillingSubscription.name) private subscriptionModel: Model<BillingSubscriptionDocument>,
    @InjectModel(BillingSubscriptionEvent.name) private eventModel: Model<BillingSubscriptionEventDocument>,
    @InjectModel(BillingPlanPrice.name) private priceModel: Model<BillingPlanPriceDocument>,
    @InjectModel(PaymentMethod.name) private paymentMethodModel: Model<PaymentMethodDocument>,
    @InjectModel(PaymentRecord.name) private paymentRecordModel: Model<PaymentRecordDocument>,
    @Inject(PAYMENT_PROVIDER) private paymentProvider: PaymentProviderAdapter,
    private wallet: WalletService,
    private encryption: EncryptionService,
    private invoices: BillingInvoiceService,
    private config: ConfigService,
    private pricing: PricingService,
    // Optional so a failure to notify can never be a reason renewals don't run.
    @Optional() private notifications?: NotificationsService,
  ) {}

  /** Tells that business's own owner, nobody else's: a renewal failing in one
   * account is never news for another. Member records are left out, so a Main
   * Account owner isn't copied on a sub-account's billing. Never throws: the
   * renewal has already happened (or failed) by the time this runs. */
  private async notifyOwner(organizationId: string, kind: 'system' | 'warning' | 'error', title: string, description: string): Promise<void> {
    if (!this.notifications) return;
    try {
      const owners = await this.subscriptionModel.db
        .collection('users')
        .find({ organizationId, roles: 'owner', linkedLoginUserId: { $exists: false } }, { projection: { _id: 1 } })
        .toArray();
      await Promise.all(owners.map((owner) => this.notifications!.create(owner._id.toString(), { kind, title, description, source: 'billing' }, organizationId)));
    } catch (err) {
      this.logger.warn(`Could not send a billing notice for ${organizationId}: ${(err as Error).message}`);
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  @ReportsJobFailures('subscription_renewal')
  async processDueRenewals(): Promise<void> {
    const due = await this.subscriptionModel
      .find({ status: { $in: ['active', 'past_due'] }, currentPeriodEnd: { $lte: new Date() } })
      .limit(500)
      .exec();
    for (const subscription of due) {
      try {
        await this.processOne(subscription);
      } catch (err) {
        reportJobFailure(err, 'subscription_renewal', subscription.organizationId);
        this.logger.error(`Renewal processing failed for subscription ${subscription._id.toString()}: ${(err as Error).message}`);
      }
    }
  }

  private async processOne(subscription: BillingSubscriptionDocument): Promise<void> {
    if (subscription.cancelAtPeriodEnd) {
      subscription.status = 'canceled';
      await subscription.save();
      await this.eventModel.create({
        subscriptionId: subscription._id.toString(),
        organizationId: subscription.organizationId,
        type: 'canceled',
        metadata: { reason: 'period_end' },
      });
      await this.notifyOwner(subscription.organizationId, 'warning', 'Subscription ended', 'Your subscription has ended as requested. Choose a plan in Billing to subscribe again.');
      return;
    }

    // planPriceId is a plain string field (no ref/ObjectId validation at the
    // schema level — see billing-subscription.schema.ts) — Mongoose's
    // findById throws a CastError instead of returning null for a
    // non-ObjectId value, which would otherwise crash this whole cron tick's
    // remaining subscriptions. Confirmed live against a malformed row (two
    // leftover `planPriceId: 'none'` test fixtures — see
    // calling.e2e.spec.ts/tenant-isolation.e2e.spec.ts's own subscription
    // stubs — that never got cleaned out of this database). Treated exactly
    // like a real missing price: same recordFailure/notify path.
    if (!Types.ObjectId.isValid(subscription.planPriceId)) {
      await this.recordFailure(subscription, 'price_missing');
      return;
    }
    const price = await this.priceModel.findById(subscription.planPriceId).exec();
    if (!price) {
      await this.recordFailure(subscription, 'price_missing');
      return;
    }

    const method = await this.paymentMethodModel.findOne({ organizationId: subscription.organizationId, isDefault: true }).exec();
    if (!method) {
      await this.recordFailure(subscription, 'no_payment_method');
      return;
    }
    // Same reasoning as AutoPayService.attemptRecharge — a saved token only
    // makes sense against the gateway that issued it.
    if (method.provider !== this.paymentProvider.providerKey) {
      await this.recordFailure(subscription, 'payment_method_provider_mismatch');
      return;
    }

    // What the gateway actually needs to charge in — converts a USD-priced
    // plan to INR for Razorpay (see PricingService.resolveGatewayAmount's
    // own comment); a no-op for every other currency/provider combination.
    const gateway = this.pricing.resolveGatewayAmount(price.amount, price.currencyCode, this.paymentProvider.providerKey);

    const wallet = await this.wallet.getOrCreateWallet(subscription.organizationId);
    const record = await this.paymentRecordModel.create({
      organizationId: subscription.organizationId,
      walletId: wallet._id.toString(),
      type: 'subscription_renewal',
      provider: this.paymentProvider.providerKey,
      subscriptionPlanId: subscription.planId,
      subscriptionPriceId: subscription.planPriceId,
      subscriptionId: subscription._id.toString(),
      gatewayOrderId: `sub_renewal_${subscription._id.toString()}_${Date.now()}`,
      // The real gateway-charged amount/currency, not the plan's own display
      // price — matches checkout()'s identical convention.
      amount: gateway.amount,
      currency: gateway.currency,
      creditsGranted: price.creditsGranted,
      status: 'created',
    });

    const charge = await this.paymentProvider.chargeSavedMethod(
      subscription.organizationId,
      method.gatewayCustomerId,
      this.encryption.decrypt(method.gatewayTokenIdEncrypted),
      gateway.amount,
      gateway.currency,
    );

    if (!charge.success) {
      record.status = 'failed';
      await record.save();
      await this.recordFailure(subscription, charge.reason ?? 'charge_failed');
      return;
    }

    record.status = 'captured';
    record.gatewayPaymentId = charge.paymentId;
    record.simulated = charge.simulated;
    await record.save();

    await this.wallet.applyLedgerEntry(subscription.organizationId, 'SUBSCRIPTION_GRANT', price.creditsGranted, {
      paymentRecordId: record._id.toString(),
      metadata: { planId: subscription.planId, priceId: subscription.planPriceId, billingCycle: price.billingCycle, renewal: true },
      createdBy: 'system',
    });
    await this.invoices.generateForPaymentRecord(record);

    // New period start = the period that just ended; new period end = that
    // date plus one cycle. Order matters here: currentPeriodStart is set
    // from the pre-mutation currentPeriodEnd before currentPeriodEnd itself
    // is overwritten on the next line.
    subscription.status = 'active';
    subscription.currentPeriodStart = subscription.currentPeriodEnd;
    subscription.currentPeriodEnd = addBillingCycle(subscription.currentPeriodEnd, price.billingCycle as RecurringBillingCycle);
    subscription.lastRenewalPaymentRecordId = record._id.toString();
    subscription.renewalFailureCount = 0;
    await subscription.save();

    await this.eventModel.create({
      subscriptionId: subscription._id.toString(),
      organizationId: subscription.organizationId,
      type: 'renewed',
      metadata: { paymentRecordId: record._id.toString(), creditsGranted: price.creditsGranted },
    });
    await this.notifyOwner(subscription.organizationId, 'system', 'Subscription renewed', 'Your subscription was renewed and your credits have been added. The invoice is in Billing.');
  }

  /** currentPeriodEnd is deliberately left untouched on failure — the
   * subscription stays due and is picked up again on the next cron tick
   * (hourly) until either it succeeds or renewalFailureCount crosses
   * config.billing.subscriptionRenewalGraceAttempts, at which point it's
   * marked 'expired' and the query in processDueRenewals stops selecting it. */
  private async recordFailure(subscription: BillingSubscriptionDocument, reason: string): Promise<void> {
    const maxAttempts = this.config.get<number>('billing.subscriptionRenewalGraceAttempts') ?? 3;
    subscription.renewalFailureCount += 1;
    subscription.status = subscription.renewalFailureCount >= maxAttempts ? 'expired' : 'past_due';
    await subscription.save();

    await this.eventModel.create({
      subscriptionId: subscription._id.toString(),
      organizationId: subscription.organizationId,
      type: subscription.status === 'expired' ? 'expired' : 'renewal_failed',
      metadata: { reason, attempt: subscription.renewalFailureCount },
    });

    // Retried every hour, so only the first failure and the final expiry notify.
    if (subscription.status === 'expired') {
      await this.notifyOwner(subscription.organizationId, 'error', 'Subscription expired', 'We could not renew your subscription, so it has expired. Choose a plan in Billing to continue.');
    } else if (subscription.renewalFailureCount === 1) {
      await this.notifyOwner(subscription.organizationId, 'warning', 'Subscription renewal failed', 'We could not renew your subscription. Check your payment method in Billing; we will try again automatically.');
    }

    this.logger.warn(
      `Subscription ${subscription._id.toString()} renewal failed (${reason}), attempt ${subscription.renewalFailureCount}/${maxAttempts} — status now ${subscription.status}.`,
    );
  }
}
