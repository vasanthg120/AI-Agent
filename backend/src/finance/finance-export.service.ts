import { Injectable } from '@nestjs/common';
import { Parser } from 'json2csv';
import ExcelJS from 'exceljs';
import { BRAND, drawHeader, drawTable, sectionHeading } from '../common/pdf/branded-pdf';
import { balanceOf, CurrencyTotals, effectiveStatus, isCreditNote } from './finance-calculations';
import { FinanceDocumentDocument } from './schemas/finance-document.schema';

export interface FinanceExportRow {
  vendorName: string;
  invoiceNumber: string;
  invoiceDate: string;
  dueDate: string;
  paymentAmount: number;
  currency: string;
  // The status on the day of the export, what had been paid, and what was still owed.
  paymentStatus: string;
  amountPaid: number;
  outstandingAmount: number;
  // 'Yes' for a repeat upload of a bill: listed, but left out of the totals.
  duplicate: string;
  department: string;
  costCenter: string;
  expenseCategory: string;
  paymentMethod: string;
}

const STATUS_ORDER = ['pending', 'overdue', 'partially_paid', 'paid', 'cancelled'] as const;
const STATUS_LABELS: Record<string, string> = {
  pending: 'Pending',
  overdue: 'Overdue',
  partially_paid: 'Partially Paid',
  paid: 'Paid',
  cancelled: 'Cancelled',
};

function formatRange(dateFrom?: string, dateTo?: string): string {
  if (!dateFrom) return 'All time';
  return dateTo && dateTo !== dateFrom ? `${dateFrom} – ${dateTo}` : dateFrom;
}

// Mirrors crm/deals-export.service.ts's structure exactly (json2csv for
// CSV, pdfkit for PDF via the shared branded-pdf helpers, exceljs for
// Excel) — no new export pattern needed.
@Injectable()
export class FinanceExportService {
  buildRows(docs: FinanceDocumentDocument[], today: string, duplicates: ReadonlyMap<string, string> = new Map()): FinanceExportRow[] {
    return docs.map((d) => ({
      vendorName: d.vendorName ?? 'Unknown vendor',
      invoiceNumber: d.invoiceNumber ?? '',
      invoiceDate: d.invoiceDate ?? '',
      dueDate: d.dueDate ?? '',
      // A credit note takes away, in the list as in the totals.
      paymentAmount: (isCreditNote(d) ? -1 : 1) * (d.paymentAmount ?? 0),
      currency: d.currency,
      paymentStatus: effectiveStatus(d, today),
      amountPaid: balanceOf(d).paid,
      outstandingAmount: balanceOf(d).outstanding,
      duplicate: duplicates.has(d._id.toString()) ? 'Yes' : '',
      department: d.department ?? '',
      costCenter: d.costCenter ?? '',
      expenseCategory: d.expenseCategory ?? '',
      paymentMethod: d.paymentMethod ?? '',
    }));
  }

  private totalsOf(rows: FinanceExportRow[], value: (r: FinanceExportRow) => number = (r) => r.paymentAmount) {
    const totals = new CurrencyTotals();
    for (const r of rows) if (!r.duplicate) totals.add(r.currency, value(r));
    return totals.list('');
  }

  toCsv(rows: FinanceExportRow[]): string {
    const parser = new Parser({
      fields: [
        'vendorName',
        'invoiceNumber',
        'invoiceDate',
        'dueDate',
        'paymentAmount',
        'currency',
        'paymentStatus',
        'amountPaid',
        'outstandingAmount',
        'duplicate',
        'department',
        'costCenter',
        'expenseCategory',
        'paymentMethod',
      ],
    });
    return parser.parse(rows);
  }

  writePdf(doc: PDFKit.PDFDocument, rows: FinanceExportRow[], meta: { dateFrom?: string; dateTo?: string }): void {
    drawHeader(doc, { title: 'Finance Document Export', subtitle: formatRange(meta.dateFrom, meta.dateTo) });

    const byStatus: Record<string, FinanceExportRow[]> = { pending: [], overdue: [], partially_paid: [], paid: [], cancelled: [] };
    for (const r of rows) byStatus[r.paymentStatus]?.push(r);

    for (const status of STATUS_ORDER) {
      const group = byStatus[status];
      if (group.length === 0) continue;
      const totals = this.totalsOf(group).map((t) => `${t.currency} ${t.value.toLocaleString()}`);
      sectionHeading(doc, `${STATUS_LABELS[status]} (${group.length}) — ${totals.join(' + ') || '0'}`);
      drawTable(doc, {
        columns: [
          { label: 'Vendor', width: 'auto', align: 'left', value: (r) => r.vendorName },
          { label: 'Invoice #', width: 80, align: 'left', value: (r) => r.invoiceNumber || '—' },
          { label: 'Amount', width: 85, align: 'right', value: (r) => `${r.paymentAmount.toLocaleString()} ${r.currency}` },
          { label: 'Still owed', width: 70, align: 'right', value: (r) => (r.duplicate ? 'Duplicate' : r.outstandingAmount.toLocaleString()) },
          { label: 'Due Date', width: 70, align: 'left', value: (r) => r.dueDate || '—' },
          { label: 'Department', width: 90, align: 'left', value: (r) => r.department || '—' },
        ],
        rows: group,
      });
    }

    if (rows.length === 0) {
      doc.fontSize(11).fillColor(BRAND.muted).text('No finance documents match the current filters.');
    }
  }

  async toExcel(rows: FinanceExportRow[]): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Finance Documents');

    // One line per status and currency: amounts in different currencies are never added together.
    sheet.addRow(['Status', 'Currency', 'Documents', 'Total', 'Still owed']);
    for (const status of STATUS_ORDER) {
      const group = rows.filter((r) => r.paymentStatus === status);
      const owed = this.totalsOf(group, (r) => r.outstandingAmount);
      for (const t of this.totalsOf(group)) {
        sheet.addRow([STATUS_LABELS[status], t.currency, t.count, t.value, owed.find((o) => o.currency === t.currency)?.value ?? 0]);
      }
    }
    sheet.addRow([]);

    const headers = ['Vendor', 'Invoice #', 'Invoice Date', 'Due Date', 'Amount', 'Currency', 'Status', 'Paid', 'Still Owed', 'Duplicate', 'Department', 'Cost Center', 'Category', 'Payment Method'];
    sheet.addRow(headers);
    for (const r of rows) {
      sheet.addRow([
        r.vendorName,
        r.invoiceNumber,
        r.invoiceDate,
        r.dueDate,
        r.paymentAmount,
        r.currency,
        STATUS_LABELS[r.paymentStatus] ?? r.paymentStatus,
        r.amountPaid,
        r.outstandingAmount,
        r.duplicate,
        r.department,
        r.costCenter,
        r.expenseCategory,
        r.paymentMethod,
      ]);
    }
    for (let i = 1; i <= headers.length; i++) {
      sheet.getColumn(i).width = 18;
    }

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }
}
