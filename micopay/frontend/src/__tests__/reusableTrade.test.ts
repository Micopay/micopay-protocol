/** WP3 · reintentar o volver a elegir al agente no crea operaciones fantasma. */
import { describe, it, expect } from 'vitest';
import { pickReusableTrade as pick } from '../utils/reusableTrade';
import type { TradeData } from '../services/api';

const USDC = 'CALS46FVLSLLPASFHAZVRCSQCUFUSKW64547L6OUDLLPEORKNCXDUDH3';
const USDC_CIERRA = 'CDUI253FSVVVXUBI4SU3PEQIDNCYWGABGUOCRBIINRCJ4SJ5XVKWYGAX';
const XLM = 'CCX5E4ALJ5J5ZUOW7ZKXYDJ23ZREKDWYR6JR62NBOSTHUQ3LIGKG6GU4';
const AJENO = 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526';

/** Por defecto se elige USDC, como el activo de las operaciones de prueba. */
const pickReusableTrade = (input: Omit<Parameters<typeof pick>[0], 'assetCode'> & { assetCode?: string | null }) =>
  pick({ ...input, assetCode: input.assetCode === undefined ? 'USDC' : input.assetCode });

const AGENT = 'agent-1';
const ME = 'me';

const trade = (patch: Partial<TradeData>): TradeData => ({
  id: 't1',
  status: 'pending',
  secret_hash: 'h',
  amount_mxn: 500,
  seller_id: ME,
  buyer_id: AGENT,
  flow: 'cashout',
  asset_code: 'USDC',
  escrow_contract_id: USDC,
  ...patch,
} as TradeData);

describe('pickReusableTrade', () => {
  it('a failed lock is retried on the same trade', () => {
    const retry = trade({ id: 'first' });
    const r = pickReusableTrade({ retry, active: [], counterpartyId: AGENT, flow: 'cashout', amountMxn: 500 });
    expect(r.trade?.id).toBe('first');
  });

  it('three failed locks leave a single trade', () => {
    const created: string[] = [];
    let retry: TradeData | null = null;
    for (let i = 0; i < 3; i++) {
      const r = pickReusableTrade({ retry, active: retry ? [retry] : [], counterpartyId: AGENT, flow: 'cashout', amountMxn: 500 });
      const used = r.trade ?? trade({ id: `new-${i}` });
      if (!r.trade) created.push(used.id);
      retry = used; // el bloqueo vuelve a fallar
    }
    expect(created).toEqual(['new-0']);
  });

  it('an open trade with the same agent, flow and amount is offered, not taken', () => {
    const open = trade({ id: 'open', status: 'locked' });
    const r = pickReusableTrade({ retry: null, active: [open], counterpartyId: AGENT, flow: 'cashout', amountMxn: 500 });
    expect(r.trade).toBeNull();
    expect(r.offer?.id).toBe('open');
  });

  it('once the offer is accepted, the open trade is resumed', () => {
    const open = trade({ id: 'open', status: 'locked' });
    const r = pickReusableTrade({ retry: null, active: [open], counterpartyId: AGENT, flow: 'cashout', amountMxn: 500, acceptedOfferId: 'open' });
    expect(r.trade?.id).toBe('open');
    expect(r.offer).toBeNull();
  });

  it('a different amount is a conflict, not a silent reuse', () => {
    const open = trade({ id: 'open', amount_mxn: 300 });
    const r = pickReusableTrade({ retry: null, active: [open], counterpartyId: AGENT, flow: 'cashout', amountMxn: 500 });
    expect(r.trade).toBeNull();
    expect(r.conflict?.id).toBe('open');
  });

  it('another flow or another agent creates a new trade', () => {
    const open = trade({ id: 'open' });
    expect(pickReusableTrade({ retry: null, active: [open], counterpartyId: AGENT, flow: 'deposit', amountMxn: 500 }).trade).toBeNull();
    expect(pickReusableTrade({ retry: null, active: [open], counterpartyId: 'other', flow: 'cashout', amountMxn: 500 }).trade).toBeNull();
  });

  it('a retry that is no longer pending is not reused', () => {
    const r = pickReusableTrade({ retry: trade({ status: 'cancelled' }), active: [], counterpartyId: AGENT, flow: 'cashout', amountMxn: 500 });
    expect(r.trade).toBeNull();
  });

  it('the pending retry is not reused for another asset', () => {
    const retry = trade({ id: 'first' });
    const r = pickReusableTrade({ retry, active: [retry], counterpartyId: AGENT, flow: 'cashout', amountMxn: 500, assetCode: 'XLM' });
    expect(r.trade).toBeNull();
    expect(r.conflict?.id).toBe('first');
  });

  it('the same agent and MXN amount in another asset is a conflict, not an offer', () => {
    const open = trade({ id: 'open', status: 'locked', asset_code: 'XLM', escrow_contract_id: XLM });
    const r = pickReusableTrade({ retry: null, active: [open], counterpartyId: AGENT, flow: 'cashout', amountMxn: 500, acceptedOfferId: 'open' });
    expect(r.trade).toBeNull();
    expect(r.offer).toBeNull();
    expect(r.conflict?.id).toBe('open');
  });

  it('a trade on a contract outside the catalog is never resumed', () => {
    const retry = trade({ id: 'first', escrow_contract_id: AJENO });
    const r = pickReusableTrade({ retry, active: [retry], counterpartyId: AGENT, flow: 'cashout', amountMxn: 500, acceptedOfferId: 'first' });
    expect(r.trade).toBeNull();
    expect(r.conflict?.id).toBe('first');
  });

  it('a pending trade on a close-only contract is not locked again', () => {
    const retry = trade({ id: 'first', escrow_contract_id: USDC_CIERRA });
    expect(pickReusableTrade({ retry, active: [], counterpartyId: AGENT, flow: 'cashout', amountMxn: 500 }).trade).toBeNull();
  });

  it('a locked trade on a close-only contract can still be resumed to close it', () => {
    const open = trade({ id: 'open', status: 'locked', escrow_contract_id: USDC_CIERRA });
    const r = pickReusableTrade({ retry: null, active: [open], counterpartyId: AGENT, flow: 'cashout', amountMxn: 500, acceptedOfferId: 'open' });
    expect(r.trade?.id).toBe('open');
  });

  it('without a chosen asset nothing is resumed', () => {
    const retry = trade({ id: 'first' });
    expect(pickReusableTrade({ retry, active: [], counterpartyId: AGENT, flow: 'cashout', amountMxn: 500, assetCode: null }).trade).toBeNull();
  });
});
