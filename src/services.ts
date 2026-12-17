/** Wire the pieces together from the Worker's settings. */
import type { Env } from './env';
import { defaultFetcher, type Fetcher } from './http';
import { QuickBooksClient } from './quickbooks/client';
import { companyKey } from './quickbooks/connection';
import { ProposalService } from './proposals/service';
import type { Vault } from './vault/store';

export const DEFAULT_MAX_AMOUNT = 10_000;

export interface Services {
  vault: Vault;
  fetcher: Fetcher;
  quickbooks: QuickBooksClient;
  proposals: ProposalService;
}

export function buildServices(env: Env, vault: Vault, fetcher: Fetcher = defaultFetcher): Services {
  const quickbooks = new QuickBooksClient(env, vault, fetcher);
  const limit = Number(env.MAX_AMOUNT);
  const proposals = new ProposalService(quickbooks, vault, {
    company: companyKey(env),
    postingEnabled: env.POSTING_ENABLED?.trim().toLowerCase() === 'true',
    maxAmount: Number.isFinite(limit) && limit > 0 ? limit : DEFAULT_MAX_AMOUNT,
  });
  return { vault, fetcher, quickbooks, proposals };
}
