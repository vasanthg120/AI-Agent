import { BadRequestException } from '@nestjs/common';
import type { Response } from 'express';

// One way to hand a stored, user-uploaded file back to a browser, and one way to
// check that an upload is what its name says. Nothing here trusts the content
// type the uploader's browser sent: an HTML page uploaded as "invoice.pdf" must
// not be accepted, and one already stored must not run on our own origin.

// What a browser may show in place. Anything else (HTML and SVG included) is
// only ever downloaded, as plain bytes.
const PREVIEWABLE = /^(application\/pdf|image\/(png|jpeg|gif|webp)|text\/plain|text\/markdown)$/;

export interface StoredFile {
  stream: NodeJS.ReadableStream;
  filename: string;
  /** Decided by the server (see mimeTypeFor), never the uploader's claim. */
  mimeType: string;
}

/** The Content-Disposition value: a plain ASCII name for old clients, the real one for the rest. */
export function contentDisposition(kind: 'inline' | 'attachment', filename: string): string {
  // Control characters, path separators and quotes can't be in a name here; nor can an empty one.
  // eslint-disable-next-line no-control-regex
  const name = filename.replace(/[\u0000-\u001f\u007f"\\/]/g, '_').trim() || 'file';
  const ascii = name.replace(/[^\x20-\x7e]/g, '_');
  const header = `${kind}; filename="${ascii}"`;
  if (ascii === name) return header;
  // A lone surrogate (a name cut mid-emoji) can't be encoded.
  const encoded = encodeURIComponent(name.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '_')).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${header}; filename*=UTF-8''${encoded}`;
}

/** Sends a stored file so that nothing in it can ever run on this origin. */
export function sendStoredFile(res: Response, file: StoredFile, inline: boolean): void {
  const previewable = PREVIEWABLE.test(file.mimeType);
  res.set({
    'Content-Type': previewable ? file.mimeType : 'application/octet-stream',
    'Content-Disposition': contentDisposition(inline && previewable ? 'inline' : 'attachment', file.filename),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  // Headers are out by then: all that is left to do is end the response.
  file.stream.on('error', () => res.destroy());
  file.stream.pipe(res);
}

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  csv: 'text/csv',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

export const extensionOf = (filename: string): string => (filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : '');

/** The content type a name stands for; octet-stream for anything not on the list. */
export function mimeTypeFor(filename: string): string {
  return MIME_BY_EXTENSION[extensionOf(filename)] ?? 'application/octet-stream';
}

const startsWith = (bytes: Buffer, signature: number[], at = 0) => signature.every((b, i) => bytes[at + i] === b);
const ZIP = [0x50, 0x4b, 0x03, 0x04];
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
// Markup that a browser could run, at the start of something claiming to be a table of figures.
const MARKUP = /^\s*(?:<!doctype|<\?xml|<!--|<(?:html|head|body|script|svg|iframe|object|embed|img)\b)/i;

const SIGNATURES: Record<string, (b: Buffer) => boolean> = {
  // The header may be preceded by a little junk, which every reader accepts.
  pdf: (b) => b.subarray(0, 1024).includes('%PDF'),
  png: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  jpg: (b) => startsWith(b, [0xff, 0xd8, 0xff]),
  jpeg: (b) => startsWith(b, [0xff, 0xd8, 0xff]),
  gif: (b) => /^GIF8[79]a/.test(b.subarray(0, 6).toString('latin1')),
  webp: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  xlsx: (b) => startsWith(b, ZIP),
  docx: (b) => startsWith(b, ZIP),
  // Many ".xls" files are really newer workbooks under the old name.
  xls: (b) => startsWith(b, OLE) || startsWith(b, ZIP),
  csv: (b) => {
    const head = b.subarray(0, 4096);
    // Excel's "Unicode text" is UTF-16, whose every other byte is zero.
    const utf16 = startsWith(head, [0xff, 0xfe]) || startsWith(head, [0xfe, 0xff]);
    return utf16 || (!head.includes(0) && !MARKUP.test(head.toString('utf8').replace(/^\ufeff/, '')));
  },
};

/** Refuses a file whose content isn't what its extension says. */
export function assertContentMatchesName(filename: string, content: Buffer): void {
  const extension = extensionOf(filename);
  const matches = SIGNATURES[extension];
  if (!content.length) throw new BadRequestException('That file is empty.');
  if (!matches) throw new BadRequestException(`Unsupported file type '.${extension}'`);
  if (!matches(content)) throw new BadRequestException(`That file isn't a real .${extension} file. Export or save it as ${extension.toUpperCase()} and upload it again.`);
}
