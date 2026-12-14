import { FileInterceptor } from '@nestjs/platform-express';
import { BadRequestException, Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Query, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { Response } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { UPLOAD_FILE_INTERCEPTOR_OPTIONS } from '../common/upload-limits';
import { BusinessKnowledgeDocumentListQueryDto } from './dto/business-knowledge-document-list-query.dto';
import { UpdateBusinessKnowledgeDocumentDto } from './dto/update-business-knowledge-document.dto';
import { AddBusinessKnowledgeLinkDto, AddBusinessKnowledgeTextDto, BusinessKnowledgeDocumentMetaDto, ReplaceBusinessKnowledgeDocumentDto } from './dto/business-brief.dto';
import { BusinessKnowledgeDocumentsService, BusinessKnowledgeSource } from './business-knowledge-documents.service';
import { Feature } from '../common/app-features';
import { Permission } from '../common/permissions/permission.decorator';

/** Downloads are sent as attachments with a safe name, so a stored HTML file can never run on this origin. */
function sendFile(res: Response, file: { stream: NodeJS.ReadableStream; filename: string; mimeType: string }, inline: boolean) {
  const safeName = file.filename.replace(/["\r\n\\]/g, '_');
  const previewable = /^(application\/pdf|image\/(png|jpeg|gif|webp)|text\/plain|text\/markdown)$/.test(file.mimeType);
  res.set({
    'Content-Type': previewable ? file.mimeType : 'application/octet-stream',
    'Content-Disposition': `${inline && previewable ? 'inline' : 'attachment'}; filename="${safeName}"`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  file.stream.pipe(res);
}

// Reads (list/get/file/status) are CRM-dashboard-tier (owner/admin/manager) —
// mutations are owner/admin only, matching business-profile.controller.ts's
// split. Every route is scoped to the caller's own organization; no route takes
// an organization id. Route order matters: static segments ('query', 'status',
// 'links', 'text') are registered before ':id'.
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('owner', 'admin', 'manager')
@Feature('business_knowledge')
@Permission('business_knowledge')
@Controller('business-knowledge/documents')
export class BusinessKnowledgeDocumentsController {
  constructor(private documentsService: BusinessKnowledgeDocumentsService) {}

  @Post()
  @Roles('owner', 'admin')
  @UseInterceptors(FileInterceptor('file', UPLOAD_FILE_INTERCEPTOR_OPTIONS))
  upload(@CurrentUser() user: JwtPayload, @UploadedFile() file: Express.Multer.File, @Body() meta: BusinessKnowledgeDocumentMetaDto) {
    return this.documentsService.upload(user.organizationId, user.sub, file, meta);
  }

  /** A website link: the page and same-site pages it links to are read and added as one document. */
  @Post('links')
  @Roles('owner', 'admin')
  addLink(@CurrentUser() user: JwtPayload, @Body() dto: AddBusinessKnowledgeLinkDto) {
    const { url, ...meta } = dto;
    return this.documentsService.add(user.organizationId, user.sub, { kind: 'link', url }, meta);
  }

  /** Text typed in directly (a policy, a procedure). */
  @Post('text')
  @Roles('owner', 'admin')
  addText(@CurrentUser() user: JwtPayload, @Body() dto: AddBusinessKnowledgeTextDto) {
    const { text, ...meta } = dto;
    return this.documentsService.add(user.organizationId, user.sub, { kind: 'text', text, title: meta.title }, meta);
  }

  @Get('query')
  listFiltered(@CurrentUser() user: JwtPayload, @Query() query: BusinessKnowledgeDocumentListQueryDto) {
    return this.documentsService.listFiltered(user.organizationId, query);
  }

  /** The AI Knowledge Status panel. */
  @Get('status')
  status(@CurrentUser() user: JwtPayload) {
    return this.documentsService.knowledgeStatus(user.organizationId);
  }

  @Get(':id')
  getOne(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.documentsService.findOne(id, user.organizationId);
  }

  @Get(':id/file')
  async getFile(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Query('download') download: string | undefined, @Res() res: Response) {
    sendFile(res, await this.documentsService.getFileStream(id, user.organizationId), download !== '1');
  }

  @Get(':id/versions/:version/file')
  async getVersionFile(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Param('version', ParseIntPipe) version: number, @Res() res: Response) {
    sendFile(res, await this.documentsService.getFileStream(id, user.organizationId, version), false);
  }

  @Patch(':id')
  @Roles('owner', 'admin')
  update(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: UpdateBusinessKnowledgeDocumentDto) {
    return this.documentsService.update(id, user.organizationId, user.sub, dto);
  }

  /** A new version from a new file, link or text; the old one stays in the version history. */
  @Post(':id/replace')
  @Roles('owner', 'admin')
  @Permission('business_knowledge', 'edit')
  @UseInterceptors(FileInterceptor('file', UPLOAD_FILE_INTERCEPTOR_OPTIONS))
  replace(@CurrentUser() user: JwtPayload, @Param('id') id: string, @UploadedFile() file: Express.Multer.File | undefined, @Body() dto: ReplaceBusinessKnowledgeDocumentDto) {
    let source: BusinessKnowledgeSource;
    if (file) source = { kind: 'file', file };
    else if (dto.url) source = { kind: 'link', url: dto.url };
    else if (dto.text) source = { kind: 'text', text: dto.text, title: dto.title };
    else throw new BadRequestException('Give a file, a link or the text for the new version.');
    return this.documentsService.replace(id, user.organizationId, user.sub, source);
  }

  @Post(':id/refresh')
  @Roles('owner', 'admin')
  @Permission('business_knowledge', 'edit')
  refresh(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.documentsService.refreshLink(id, user.organizationId, user.sub);
  }

  @Post(':id/archive')
  @Roles('owner', 'admin')
  @Permission('business_knowledge', 'edit')
  archive(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.documentsService.archive(id, user.organizationId, user.sub);
  }

  @Post(':id/restore')
  @Roles('owner', 'admin')
  @Permission('business_knowledge', 'edit')
  restore(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.documentsService.restore(id, user.organizationId, user.sub);
  }

  @Post(':id/retry-extraction')
  @Roles('owner', 'admin')
  @Permission('business_knowledge', 'edit')
  retryExtraction(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.documentsService.retryExtraction(id, user.organizationId, user.sub);
  }

  @Delete(':id')
  @Roles('owner', 'admin')
  remove(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.documentsService.remove(id, user.organizationId, user.sub);
  }
}
