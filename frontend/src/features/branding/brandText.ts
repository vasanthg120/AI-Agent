import { brandText } from './theme';
import type { EffectiveBranding } from './types';

// White-label wording. The app's own copy says "Haive" in hundreds of places
// (buttons, hints, toasts, messages from the server), and a white-label
// organization must see its own product name in all of them. Instead of every
// component remembering to translate its text, what is on the page is kept
// translated here: the observer runs before the browser paints, so the
// platform's name never flashes, and new screens are covered without extra code.
//
// Only the app's own sentences are translated. They are listed in brandCopy.json
// (scripts/build-brand-copy.mjs collects them from the code at every build), and the
// name is swapped inside those sentences alone: a customer called "Haive Motors",
// a deal, a note or an email that mentions the word stays exactly as it was written.
//
// Also left alone: anything under [data-brand-keep] (the "Powered by HaiVE" credit,
// the branding editor), code, and whatever people type.

const SKIP = '[data-brand-keep], script, style, code, pre, textarea, [contenteditable]:not([contenteditable="false"])';
const ATTRIBUTES = ['aria-label', 'title', 'placeholder', 'alt'];
const MENTIONS = /Hai[vV][eE]/;

/** The app's own copy that says the name (see scripts/build-brand-copy.mjs). */
export interface BrandCopyPart {
  /** Long enough to be recognised anywhere in a text. */
  phrase: string[];
  /** Short strings, recognised only as a whole text. */
  whole: string[];
  /** Short starts and ends of sentences built around a value. */
  head: string[];
  tail: string[];
}
export interface BrandCopy {
  app: BrandCopyPart;
  server: BrandCopyPart;
}

let loading: Promise<BrandCopy> | undefined;

/** The copy, fetched once and only when white label needs it. */
export function loadBrandCopy(): Promise<BrandCopy> {
  loading ??= import('./brandCopy.json').then((m) => m.default);
  loading.catch(() => (loading = undefined));
  return loading;
}

const WORD = /[\p{L}\p{N}]/u;

/** A function that names the organization's product in the app's own sentences, and changes nothing else. */
export function brandedCopy(copy: BrandCopy, branding: EffectiveBranding): (text: string) => string {
  const all = (key: keyof BrandCopyPart) => [...new Set([...copy.app[key], ...copy.server[key]])];
  const whole = new Set(all('whole'));
  // Longest first: a sentence wins over a shorter one inside it.
  const phrases = all('phrase').sort((a, b) => b.length - a.length);
  const heads = all('head');
  const tails = all('tail');
  const rename = (part: string) => brandText(part, branding);

  return (text) => {
    const lead = text.match(/^\s*/)![0];
    const trail = text.slice(lead.length).match(/\s*$/)![0];
    // Text from JSX has single spaces already; text from the server may not.
    const body = text.trim().replace(/\s+/g, ' ');
    if (whole.has(body) || phrases.includes(body)) return lead + rename(body) + trail;

    const spans: [number, number][] = [];
    const claim = (from: number, to: number) => {
      if (!spans.some(([a, b]) => from < b && to > a)) spans.push([from, to]);
    };
    for (const phrase of phrases) {
      for (let at = body.indexOf(phrase); at !== -1; at = body.indexOf(phrase, at + phrase.length)) {
        const end = at + phrase.length;
        // Whole words only: "…your Haive" isn't found in "…your Haiverton".
        const cutsStart = at > 0 && WORD.test(phrase[0]) && WORD.test(body[at - 1]);
        const cutsEnd = end < body.length && WORD.test(phrase[phrase.length - 1]) && WORD.test(body[end]);
        if (!cutsStart && !cutsEnd) claim(at, end);
      }
    }
    for (const head of heads) if (body.startsWith(head)) claim(0, head.length);
    for (const tail of tails) if (body.endsWith(tail)) claim(body.length - tail.length, body.length);
    if (!spans.length) return text;

    spans.sort(([a], [b]) => a - b);
    let out = '';
    let done = 0;
    for (const [from, to] of spans) {
      out += body.slice(done, from) + rename(body.slice(from, to));
      done = to;
    }
    return lead + out + body.slice(done) + trail;
  };
}

/**
 * Keeps the page's wording in the organization's name until the returned function
 * is called. Until the copy has loaded every mention is replaced: what is on screen
 * by then is the app's own (the sign-in page, the menus), and HaiVE's name must not
 * flash. Once it is here, everything is put back and done again by the copy.
 */
export function keepBrandText(branding: EffectiveBranding | null, copy?: BrandCopy, root: HTMLElement = document.body): () => void {
  if (branding?.mode !== 'white_label' || typeof MutationObserver === 'undefined') return () => undefined;
  // A product name that itself says "Haive" would be replaced again and again.
  if (MENTIONS.test(branding.applicationName)) return () => undefined;
  const translate = copy ? brandedCopy(copy, branding) : (text: string) => brandText(text, branding);

  // What was replaced, so leaving white label (ending a preview) puts it back.
  const texts = new Map<Text, { from: string; to: string }>();
  const attributes = new Map<Element, Map<string, { from: string; to: string }>>();

  const textNode = (node: Text) => {
    const from = node.data;
    if (!MENTIONS.test(from) || !node.parentElement || node.parentElement.closest(SKIP)) return;
    // Our own replacement coming back (it may keep a customer's "Haive" in it).
    if (texts.get(node)?.to === from) return;
    const to = translate(from);
    if (to === from) return;
    texts.set(node, { from, to });
    node.data = to;
  };
  const attribute = (el: Element, name: string) => {
    const from = el.getAttribute(name);
    if (!from || !MENTIONS.test(from) || el.closest('[data-brand-keep]')) return;
    if (attributes.get(el)?.get(name)?.to === from) return;
    const to = translate(from);
    if (to === from) return;
    if (!attributes.has(el)) attributes.set(el, new Map());
    attributes.get(el)!.set(name, { from, to });
    el.setAttribute(name, to);
  };
  const tree = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) return textNode(node as Text);
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let n: Node | null = node; n; n = walker.nextNode()) {
      if (n.nodeType === Node.TEXT_NODE) textNode(n as Text);
      else for (const name of ATTRIBUTES) attribute(n as Element, name);
    }
  };
  /** Forgets nodes that left the page, so a long session doesn't hold on to them. */
  const forgetRemoved = () => {
    for (const node of texts.keys()) if (!node.isConnected) texts.delete(node);
    for (const el of attributes.keys()) if (!el.isConnected) attributes.delete(el);
  };

  const observer = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'characterData') textNode(r.target as Text);
      else if (r.type === 'attributes') attribute(r.target as Element, r.attributeName!);
      else r.addedNodes.forEach(tree);
    }
    if (texts.size + attributes.size > 2000) forgetRemoved();
  });
  observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRIBUTES });
  tree(root);

  return () => {
    observer.disconnect();
    for (const [node, { from, to }] of texts) if (node.data === to) node.data = from;
    for (const [el, changed] of attributes) for (const [name, { from, to }] of changed) if (el.getAttribute(name) === to) el.setAttribute(name, from);
  };
}
