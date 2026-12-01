// The rates a delegated execution's cost limit is converted into credits with.
// They are decided here, on the server: no request supplies a price.
//
// They are NOT a price list for customers. Settlement prices usage from the
// ProviderPricing rows plus margin, as before. These only mirror what
// python-agent's spending ledger estimates cost with
// (python-agent/app/observability/cost.py), so a hold of N credits can be turned
// back into the estimated USD the ledger may spend. Keep the two in step:
// execution-model-rates.contract.json is checked by both test suites, and
// python-agent also refuses to delegate if the rates returned here differ from
// its own.
export const EXECUTION_PROVIDER = 'anthropic';

export interface ExecutionModelRate {
  provider: string;
  model: string;
  inputCostPerMTokUsd: number;
  outputCostPerMTokUsd: number;
}

type Rates = [input: number, output: number];

const VERIFIED_MODEL_RATES: Record<string, Rates> = {
  'claude-sonnet-4-6': [3, 15],
  'claude-haiku-4-5': [1, 5],
};

// Any other model, by family substring. Sonnet is also the default.
const FAMILY_DEFAULT_RATES: Record<string, Rates> = {
  opus: [15, 75],
  haiku: [1, 5],
  sonnet: [3, 15],
};

const SNAPSHOT_SUFFIX = /-\d{8}$/;

/** An ANTHROPIC_<FAMILY>_..._COST_PER_MTOK variable covers its whole family, as
 * in cost.py. A value that isn't a positive number is ignored. */
function override(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = Number(env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function executionModelRate(model: string, env: NodeJS.ProcessEnv = process.env): ExecutionModelRate {
  const lower = model.toLowerCase();
  const family = Object.keys(FAMILY_DEFAULT_RATES).find((name) => lower.includes(name)) ?? 'sonnet';
  const [input, output] = VERIFIED_MODEL_RATES[lower.replace(SNAPSHOT_SUFFIX, '')] ?? FAMILY_DEFAULT_RATES[family];
  const prefix = `ANTHROPIC_${family.toUpperCase()}_`;
  return {
    provider: EXECUTION_PROVIDER,
    model,
    inputCostPerMTokUsd: override(env, `${prefix}INPUT_COST_PER_MTOK`, input),
    outputCostPerMTokUsd: override(env, `${prefix}OUTPUT_COST_PER_MTOK`, output),
  };
}
