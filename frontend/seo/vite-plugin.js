// @ts-check
// The public website's SEO files, made at build time:
//   - robots.txt: the website open to crawlers; the app's private areas not;
//   - sitemap.xml: the website's pages, as absolute addresses (only when
//     VITE_SITE_URL says what that address is — a sitemap can't be relative);
//   - index.html's %SITE_URL% (canonical/Open Graph addresses for crawlers that
//     don't run scripts) filled in with VITE_SITE_URL.
// Plain JavaScript so the build's own type check needs no Node type package.

import { loadEnv } from 'vite';

/** The website's pages (features/marketing/content/site.ts MARKETING_ROUTES). */
const PAGES = [
  { path: '/', priority: '1.0', changefreq: 'weekly' },
  { path: '/product', priority: '0.9', changefreq: 'weekly' },
  { path: '/contact', priority: '0.7', changefreq: 'monthly' },
  { path: '/privacy', priority: '0.3', changefreq: 'yearly' },
  { path: '/terms', priority: '0.3', changefreq: 'yearly' },
];

/** Signed-in, token-only or separate areas: nothing there for a search engine. */
const DISALLOW = ['/Admin-haive', '/dialer/', '/oauth/', '/activate', '/quotes/guest/', '/settings', '/chat', '/command-center'];

/** @param {string} siteUrl */
function robots(siteUrl) {
  const lines = ['User-agent: *', 'Allow: /', ...DISALLOW.map((p) => `Disallow: ${p}`)];
  if (siteUrl) lines.push('', `Sitemap: ${siteUrl}/sitemap.xml`);
  return `${lines.join('\n')}\n`;
}

/** @param {string} siteUrl */
function sitemap(siteUrl) {
  const today = new Date().toISOString().slice(0, 10);
  const urls = PAGES.map(
    (p) => `  <url>\n    <loc>${siteUrl}${p.path}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>${p.changefreq}</changefreq>\n    <priority>${p.priority}</priority>\n  </url>`,
  ).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

/** @returns {import('vite').Plugin} */
export function haiveSeo() {
  let siteUrl = '';
  return {
    name: 'haive-seo',
    configResolved(config) {
      const env = loadEnv(config.mode, config.envDir ?? config.root, 'VITE_');
      siteUrl = (env.VITE_SITE_URL ?? '').trim().replace(/\/+$/, '');
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html, ctx) {
        if (ctx.path !== '/index.html') return html;
        return html.replaceAll('%SITE_URL%', siteUrl);
      },
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === '/robots.txt') {
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end(robots(siteUrl));
          return;
        }
        if (req.url === '/sitemap.xml' && siteUrl) {
          res.setHeader('Content-Type', 'application/xml; charset=utf-8');
          res.end(sitemap(siteUrl));
          return;
        }
        next();
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'robots.txt', source: robots(siteUrl) });
      if (siteUrl) this.emitFile({ type: 'asset', fileName: 'sitemap.xml', source: sitemap(siteUrl) });
    },
  };
}
