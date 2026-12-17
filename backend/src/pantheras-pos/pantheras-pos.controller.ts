import { BadGatewayException, BadRequestException, Body, Controller, Delete, Get, Logger, Post, UseGuards } from '@nestjs/common';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Permission } from '../common/permissions/permission.decorator';
import { ConnectPantherasPosDto } from './dto/connect-pantheras-pos.dto';
import { PantherasPosSyncService } from './pantheras-pos-sync.service';
import { PantherasPosService, posErrorMessage } from './pantheras-pos.service';

/** The Pantheras POS card on the Integrations page. Managing it is for owners and admins, like Square's. */
@UseGuards(JwtAuthGuard, RolesGuard)
@Permission('integrations')
@Controller('pantheras-pos')
export class PantherasPosController {
  private readonly logger = new Logger(PantherasPosController.name);

  constructor(
    private pos: PantherasPosService,
    private syncService: PantherasPosSyncService,
  ) {}

  /** Checks the address and key without saving anything. */
  @Roles('owner', 'admin')
  @Post('test-connection')
  testConnection(@Body() dto: ConnectPantherasPosDto) {
    return this.pos.testConnection(dto.baseUrl, dto.apiKey.trim());
  }

  @Roles('owner', 'admin')
  @Post('connect')
  async connect(@CurrentUser() user: JwtPayload, @Body() dto: ConnectPantherasPosDto) {
    const status = await this.pos.connect(user.organizationId, dto.baseUrl, dto.apiKey.trim());
    // The first read covers everything and may take a while; the 30-minute sync retries it if it fails.
    void this.syncService.sync(user.organizationId, { full: true }).catch((err) => {
      this.logger.error(`Pantheras POS first sync failed for org ${user.organizationId}: ${posErrorMessage(err)}`);
    });
    return status;
  }

  @Get('status')
  getStatus(@CurrentUser() user: JwtPayload) {
    return this.pos.getStatus(user.organizationId);
  }

  @Get('payments')
  listPayments(@CurrentUser() user: JwtPayload) {
    return this.pos.listPayments(user.organizationId);
  }

  /** Re-reads every quotation now. */
  @Roles('owner', 'admin')
  @Post('sync')
  async sync(@CurrentUser() user: JwtPayload) {
    try {
      return await this.syncService.sync(user.organizationId, { full: true });
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      throw new BadGatewayException(posErrorMessage(err));
    }
  }

  @Roles('owner', 'admin')
  @Delete('disconnect')
  disconnect(@CurrentUser() user: JwtPayload) {
    return this.pos.disconnect(user.organizationId);
  }
}
