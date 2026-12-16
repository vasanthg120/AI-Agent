import { useEffect } from 'react';
import { BRAND } from '../content/site';

export interface PageMeta {
  /** Page title without the brand suffix; the home page passes the full title. */
  title: string;
  description: string;
  /** The page's path, for the canonical URL and og:url. */
  path: string;
  /** schema.org structured data for this page. */
  jsonLd?: Record<string, unknown> | Record<string, unknown>[];
  /** Full title as-is (no " | Haive AI" suffix). */
  exactTitle?: boolean;
}

/** The site's public address: VITE_SITE_URL when set at build time, else wherever it is being served. */
export function siteUrl(): string {
  const configured = (import.meta.env.VITE_SITE_URL as string | undefined)?.trim().replace(/\/+$/, '');
  return configured || window.location.origin;
}

function upsertMeta(attr: 'name' | 'property', key: string, content: string): HTMLMetaElement {
  let el = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
  return el;
}

function upsertLink(rel: string, href: string): HTMLLinkElement {
  let el = document.head.querySelector<HTMLLinkElement>(`link[rel="${rel}"]`);
  if (!el) {
    el = document.createElement('link');
    el.setAttribute('rel', rel);
    document.head.appendChild(el);
  }
  el.setAttribute('href', href);
  return el;
}

/**
 * Title, description, canonical, Open Graph / Twitter tags and JSON-LD for one
 * public page. index.html carries the home page's tags for crawlers that don't
 * run scripts; this keeps them right as visitors move between pages, and puts
 * the app's own title back when the page is left.
 */
export function usePageMeta({ title, description, path, jsonLd, exactTitle }: PageMeta) {
  const jsonLdText = jsonLd ? JSON.stringify(jsonLd) : '';

  useEffect(() => {
    const previousTitle = document.title;
    const fullTitle = exactTitle ? title : `${title} | ${BRAND.name}`;
    const url = `${siteUrl()}${path}`;
    const image = `${siteUrl()}${BRAND.logo}`;

    document.title = fullTitle;
    const created: Element[] = [];
    const track = <T extends Element>(el: T) => {
      created.push(el);
      return el;
    };

    upsertMeta('name', 'description', description);
    track(upsertLink('canonical', url));
    track(upsertMeta('property', 'og:title', fullTitle));
    track(upsertMeta('property', 'og:description', description));
    track(upsertMeta('property', 'og:url', url));
    track(upsertMeta('property', 'og:type', 'website'));
    track(upsertMeta('property', 'og:site_name', BRAND.name));
    track(upsertMeta('property', 'og:image', image));
    track(upsertMeta('name', 'twitter:card', 'summary'));
    track(upsertMeta('name', 'twitter:title', fullTitle));
    track(upsertMeta('name', 'twitter:description', description));

    let script: HTMLScriptElement | null = null;
    if (jsonLdText) {
      script = document.createElement('script');
      script.type = 'application/ld+json';
      script.dataset.page = 'marketing';
      script.textContent = jsonLdText;
      document.head.appendChild(script);
    }

    return () => {
      document.title = previousTitle;
      script?.remove();
      // The canonical link is page-specific: never leave it pointing at a page the visitor has left.
      created.filter((el) => el.tagName === 'LINK').forEach((el) => el.remove());
    };
  }, [title, description, path, jsonLdText, exactTitle]);
}
