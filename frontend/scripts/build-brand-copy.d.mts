import type { BrandCopy } from '../src/features/branding/brandText';

export const OUTPUT: string;
export function buildBrandCopy(previous?: Partial<BrandCopy>): { result: BrandCopy; skipped: string[] };
