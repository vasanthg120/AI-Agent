import { PassThrough, Readable } from 'stream';
import { contentDisposition, mimeTypeFor, sendStoredFile } from './stored-files';

// What a browser is told about a stored, user-uploaded file.
function send(filename: string, mimeType: string, inline = true) {
  const headers: Record<string, string> = {};
  const res = Object.assign(new PassThrough(), { set: (h: Record<string, string>) => Object.assign(headers, h) });
  sendStoredFile(res as never, { stream: Readable.from(['x']), filename, mimeType }, inline);
  return { headers, res };
}

describe('sendStoredFile', () => {
  it.each(['application/pdf', 'image/png', 'image/jpeg', 'text/plain'])('shows %s in place, sandboxed', (type) => {
    const { headers } = send('a.x', type);
    expect(headers['Content-Type']).toBe(type);
    expect(headers['Content-Disposition']).toMatch(/^inline/);
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['Content-Security-Policy']).toBe("default-src 'none'; sandbox");
  });

  it.each(['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/xml', 'application/javascript', 'text/html; charset=utf-8', 'text/plain\r\nX: y', ''])(
    'only ever downloads %j, as plain bytes',
    (type) => {
      const { headers } = send('evil.html', type);
      expect(headers['Content-Type']).toBe('application/octet-stream');
      expect(headers['Content-Disposition']).toMatch(/^attachment/);
    },
  );

  it('ends the response when the stored file can’t be read', async () => {
    const { res } = send('a.pdf', 'application/pdf');
    const stream = new Readable({ read() { this.destroy(new Error('gone')); } });
    const broken = Object.assign(new PassThrough(), { set: () => undefined });
    sendStoredFile(broken as never, { stream, filename: 'a.pdf', mimeType: 'application/pdf' }, true);
    await new Promise((resolve) => broken.on('close', resolve));
    expect(broken.destroyed).toBe(true);
    res.destroy();
  });

  it('a file name can’t break out of its header', () => {
    expect(contentDisposition('inline', 'a"\r\nSet-Cookie: x=1.pdf')).toBe('inline; filename="a___Set-Cookie: x=1.pdf"');
    expect(contentDisposition('attachment', '../../etc/passwd')).toBe('attachment; filename=".._.._etc_passwd"');
    expect(contentDisposition('attachment', 'रसीद.pdf')).toMatch(/^attachment; filename="_+\.pdf"; filename\*=UTF-8''%E0/);
    expect(contentDisposition('attachment', '\ud83d.pdf')).toContain("filename*=UTF-8''_.pdf");
  });

  it('the type comes from the name’s extension, never from a claim', () => {
    expect(mimeTypeFor('a.PDF')).toBe('application/pdf');
    expect(mimeTypeFor('a.pdf.html')).toBe('application/octet-stream');
    expect(mimeTypeFor('noextension')).toBe('application/octet-stream');
  });
});
