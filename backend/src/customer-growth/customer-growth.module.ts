import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { BillingModule } from '../billing/billing.module';
import { CustomerIntelligenceModule } from '../customer-intelligence/customer-intelligence.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { CustomerGrowthController } from './customer-growth.controller';
import { CustomerGrowthScheduler } from './customer-growth.scheduler';
import { CustomerGrowthService } from './customer-growth.service';

// Customer Growth (additive, isolated): purchase history, profit & margin,
// reorder predictions, follow-ups, notifications and AI sales recommendations
// for the Customers page. Reads customers and orders only through
// CustomerDirectoryService (one definition of a customer and of an order);
// writes only its own collections (customer_reorder_opportunities,
// customer_reorder_overrides, customer_growth_*) and notifications through
// NotificationsService. One-directional: nothing imports this module back.
@Module({
  imports: [HttpModule.register({ timeout: 120_000 }), AuthModule, BillingModule, CustomerIntelligenceModule, NotificationsModule],
  controllers: [CustomerGrowthController],
  providers: [CustomerGrowthService, CustomerGrowthScheduler],
})
export class CustomerGrowthModule {}
