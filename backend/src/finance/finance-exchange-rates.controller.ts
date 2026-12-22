import { Body, Controller, Delete, Get, HttpCode, Param, Put, UseGuards } from '@nestjs/common';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Permission } from '../common/permissions/permission.decorator';
import { UpsertFinanceExchangeRateDto } from './dto/finance-exchange-rate.dto';
import { FinanceExchangeRatesService } from './finance-exchange-rates.service';

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('owner', 'admin')
@Permission('finance')
@Controller('finance/exchange-rates')
export class FinanceExchangeRatesController {
  constructor(private rates: FinanceExchangeRatesService) {}

  @Get()
  list(@CurrentUser() user: JwtPayload) {
    return this.rates.list(user.organizationId);
  }

  @Put()
  @Permission('finance', 'edit')
  upsert(@CurrentUser() user: JwtPayload, @Body() dto: UpsertFinanceExchangeRateDto) {
    return this.rates.upsert(user.organizationId, user.sub, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @Permission('finance', 'edit')
  remove(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.rates.remove(user.organizationId, id);
  }
}
