import { expect, it } from 'vitest';
import { buildBrandCopy } from '../../../scripts/build-brand-copy.mjs';
import saved from './brandCopy.json';
import type { BrandCopy } from './brandText';

const sentences = (copy: BrandCopy) => Object.values(copy).flatMap((part) => Object.values(part as Record<string, string[]>).flat());

// A sentence added without running the script would keep HaiVE's name in white label.
it('brandCopy.json has every sentence of the app that says HaiVE (else run `npm run brand:copy`)', () => {
  const { result, skipped } = buildBrandCopy(saved);
  const known = new Set(sentences(saved));
  expect(sentences(result).filter((s) => !known.has(s))).toEqual([]);
  // Too short to recognise on a page: write these with brandText() instead.
  expect(skipped).toEqual([]);
}, 60_000);
