import { FileInterceptor } from '@nestjs/platform-express';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Response } from 'express';
import { createBrandedDocument, finalizePagedDocument } from '../common/pdf/branded-pdf';
import { TenantBrandingResolver } from '../branding/tenant-branding.resolver';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { UPLOAD_FILE_INTERCEPTOR_OPTIONS } from '../common/upload-limits';
import { mimeTypeFor, sendStoredFile } from '../common/stored-files';
import { RecordFinancePaymentDto } from './dto/record-finance-payment.dto';
import { FinanceExportQueryDto } from './dto/finance-export-query.dto';
import { FinanceListQueryDto } from './dto/finance-list-query.dto';
import { LinkCustomerQuoteDto } from './dto/link-customer-quote.dto';
import { UpdateFinanceDocumentDto } from './dto/update-finance-document.dto';
import { UploadFinanceDocumentDto } from './dto/upload-finance-document.dto';
import { FinanceDocumentsService } from './finance-documents.service';
import { FinanceExportService } from './finance-export.service';
import { Permission } from '../common/permissions/permission.decorator';

const EXPORT_ROW_CAP = 5000;

// Owner/admin only — vendor bank details and payment amounts are more
// sensitive than deal pipeline data, and Finance is org-wide with no store
// scoping, so managers have no narrower fallback view (see Phase 10a plan
// notes — mirrors Command Center's "hide from everyone except owner/admin"
// precedent for the same "sensitive, org-wide" reasoning).
//
// Route order matters: 'query'/'export' are static segments and must be
// registered before ':id', same rule documented in crm/deals.controller.ts.
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('owner', 'admin')
@Permission('finance')
@Controller('finance/documents')
export class FinanceDocumentsController {
  constructor(
    private financeDocumentsService: FinanceDocumentsService,
    private financeExportService: FinanceExportService,
    // Optional: reports keep HaiVE's look wherever branding isn't wired (unit tests).
    @Optional() private readonly branding?: TenantBrandingResolver,
  ) {}

  @Post()
  @UseInterceptors(FileInterceptor('file', UPLOAD_FILE_INTERCEPTOR_OPTIONS))
  upload(@CurrentUser() user: JwtPayload, @UploadedFile() file: Express.Multer.File, @Body() body: UploadFinanceDocumentDto) {
    if (!file) throw new BadRequestException('file is required');
    return this.financeDocumentsService.upload(user.organizationId, user.sub, file, body.quoteId);
  }

  @Get('query')
  listFiltered(@CurrentUser() user: JwtPayload, @Query() query: FinanceListQueryDto) {
    return this.financeDocumentsService.listFiltered(user.organizationId, query);
  }

  @Get('export')
  @Permission('finance', 'export')
  async export(@CurrentUser() user: JwtPayload, @Query() query: FinanceExportQueryDto, @Res() res: Response) {
    const { items, truncated, today, duplicates } = await this.financeDocumentsService.listForExport(user.organizationId, query, EXPORT_ROW_CAP);
    const rows = this.financeExportService.buildRows(items, today, duplicates);
    if (truncated) res.set('X-Export-Truncated', 'true');
    const filenameDate = query.dateFrom ?? 'all-time';

    if (query.format === 'csv') {
      res.set({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="finance-${filenameDate}.csv"`,
      });
      res.send(this.financeExportService.toCsv(rows));
      return;
    }

    if (query.format === 'xlsx') {
      const buffer = await this.financeExportService.toExcel(rows);
      res.set({
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="finance-${filenameDate}.xlsx"`,
      });
      res.send(buffer);
      return;
    }

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="finance-${filenameDate}.pdf"`,
    });
    const doc = createBrandedDocument(await this.branding?.documentBrand(user.organizationId));
    doc.pipe(res);
    this.financeExportService.writePdf(doc, rows, query);
    finalizePagedDocument(doc);
  }

  // Static segment, must be registered before ':id' — same rule as
  // 'query'/'export' above.
  @Get('quote-lookup')
  searchCustomerQuote(@CurrentUser() user: JwtPayload, @Query('quoteNumber') quoteNumber?: string) {
    if (!quoteNumber?.trim()) throw new BadRequestException('quoteNumber is required');
    return this.financeDocumentsService.searchCustomerQuotes(user.organizationId, quoteNumber);
  }

  // Static first segment: registered before ':id' like the routes above.
  @Get('quote-costing/:quoteId')
  getQuoteCosting(@CurrentUser() user: JwtPayload, @Param('quoteId') quoteId: string) {
    return this.financeDocumentsService.getQuoteCosting(user.organizationId, quoteId);
  }

  @Get(':id')
  getOne(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.financeDocumentsService.getOne(id, user.organizationId);
  }

  @Get(':id/file')
  async getFile(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Res() res: Response) {
    const { stream, doc } = await this.financeDocumentsService.getFileStream(id, user.organizationId);
    sendStoredFile(res, { stream, filename: doc.originalFilename, mimeType: mimeTypeFor(doc.originalFilename) }, true);
  }

  @Patch(':id')
  async update(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: UpdateFinanceDocumentDto) {
    return this.financeDocumentsService.present(await this.financeDocumentsService.update(id, user.organizationId, user.sub, dto));
  }

  // Records a payment, a vendor credit or a reversal. Bookkeeping only: no money moves.
  @Post(':id/payments')
  @Permission('finance', 'edit')
  recordPayment(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: RecordFinancePaymentDto) {
    return this.financeDocumentsService.recordPayment(id, user.organizationId, user.sub, dto);
  }

  @Post(':id/retry-extraction')
  @Permission('finance', 'edit')
  retryExtraction(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.financeDocumentsService.retryExtraction(id, user.organizationId, user.sub);
  }

  // Suggestions only: linking stays the person's choice (POST :id/link-quote).
  @Get(':id/quote-suggestions')
  suggestQuotes(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.financeDocumentsService.suggestQuotes(id, user.organizationId);
  }

  @Post(':id/link-quote')
  @Permission('finance', 'edit')
  linkCustomerQuote(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: LinkCustomerQuoteDto) {
    return this.financeDocumentsService.linkCustomerQuote(id, user.organizationId, dto.quoteId);
  }

  @Delete(':id/link-quote')
  @Permission('finance', 'edit')
  unlinkCustomerQuote(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.financeDocumentsService.unlinkCustomerQuote(id, user.organizationId);
  }

  @Delete(':id')
  remove(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.financeDocumentsService.remove(id, user.organizationId);
  }
}
