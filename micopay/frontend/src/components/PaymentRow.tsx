import i18n from '../i18n';
import type { PaymentHistoryItem } from '../services/api';
import { buildTxUrl } from '../utils/stellarExplorer';

const tr = (key: string, options?: Record<string, unknown>) => i18n.t(key, options);
const displayLocale = () => (i18n.language === 'en' ? 'en-US' : 'es-MX');

function shortAddress(addr: string): string {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function formatAmount(amount: string): string {
  const n = Number(amount);
  return Number.isFinite(n) ? n.toLocaleString(displayLocale(), { maximumFractionDigits: 7 }) : amount;
}

/** Transferencia de la red. Al tocarla se abre en el explorador. */
export default function PaymentRow({ payment, plano = false }: { payment: PaymentHistoryItem; /** Dentro de una lista que ya tiene marco. */ plano?: boolean }) {
  const incoming = payment.direction === 'in';
  const who = payment.counterparty_username ? `@${payment.counterparty_username}` : shortAddress(payment.counterparty);
  const date = new Date(payment.created_at).toLocaleDateString(displayLocale(), {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
  });
  return (
    <a
      href={buildTxUrl(payment.tx_hash)}
      target="_blank"
      rel="noopener noreferrer"
      className={`block p-4 ${plano ? '' : 'bg-papel rounded-sm border-2 border-tinta'} active:translate-x-[2px] active:translate-y-[2px]`}
    >
      <div className="flex items-center gap-4">
        <div className={`w-12 h-12 rounded-sm flex items-center justify-center flex-shrink-0 ${incoming ? 'bg-verde-claro/10' : 'bg-primary/10'}`}>
          <span aria-hidden="true" className={`material-symbols-outlined ${incoming ? 'text-verde-claro' : 'text-primary'}`}>
            {incoming ? 'south_west' : 'north_east'}
          </span>
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex justify-between items-start mb-1">
            <p className="font-bold text-on-surface text-sm truncate">
              {payment.source_network ? tr('historyText.fromNetwork', { network: payment.source_network })
                : incoming ? tr('historyText.from', { who }) : tr('historyText.to', { who })}
            </p>
            <p className={`font-black text-sm ${incoming ? 'text-verde-claro' : 'text-on-surface'}`}>
              {incoming ? '+' : '−'}{formatAmount(payment.amount)} {payment.asset}
            </p>
          </div>
          <div className="flex justify-between items-center">
            <p className="text-[11px] text-gris font-medium uppercase tracking-wider">{date}</p>
            <span className="px-2 py-0.5 rounded-sm text-[10px] font-black uppercase tracking-widest text-gris bg-outline/10">
              {incoming ? tr('historyText.received') : tr('historyText.sent')}
            </span>
          </div>
        </div>
      </div>
    </a>
  );
}
