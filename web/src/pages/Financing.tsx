import { clean, StatusPill } from '../components/ui';
import { useI18n } from '../i18n';
import { useData } from '../store';

export function Financing() {
  const { t, money, date } = useI18n();
  const { data } = useData();
  if (!data) return null;
  const deals = data.requests.filter((r) => !['offered', 'expired'].includes(r.status));

  return (
    <section className="stack" style={{ gap: 20 }}>
      <div><h1>{t('finTitle')}</h1><p className="sub">{t('finSub')}</p></div>
      <div className="card">
        <div className="scroll"><table>
          <thead><tr><th>{t('colDeal')}</th><th className="hide-s">{t('colType')}</th><th className="r">{t('colReceived')}</th><th className="r">{t('colCost')}</th><th className="hide-s">{t('colSettles')}</th><th>{t('colStatus')}</th></tr></thead>
          <tbody>
            {deals.map((r) => {
              const items = r.items ?? [];
              const settles = items.map((i) => i.dueDate).sort().at(-1);
              const supplier = r.kind === 'supplier_finance';
              const payment = supplier ? data.payments.find((p) => p.financing?.id === r.id) : undefined;
              return (
                <tr key={r.id}>
                  <td className="who">
                    <b className="mono" style={{ fontSize: 14 }}>TFQ-{r.id.slice(0, 6).toUpperCase()}</b>
                    <small>{items.map((i) => `${i.internalId} · ${clean(i.counterparty)}`).join(', ')}</small>
                  </td>
                  <td className="hide-s">{supplier ? t('typeSupplier') : t('typeFactoring')}</td>
                  <td className="r">{money(supplier ? r.advance : r.payout, { decimals: true })}</td>
                  <td className="r">{money(r.discount + r.fee, { decimals: true })}</td>
                  <td className="hide-s nowrap">{date(payment?.repaymentDate ?? settles ?? r.createdAt)}</td>
                  <td>{supplier && r.status === 'disbursed' ? <span className="pill pA">{t('supplierPaid')}</span> : <StatusPill status={r.status} />}</td>
                </tr>
              );
            })}
          </tbody>
        </table></div>
        {deals.length === 0 && <p className="note" style={{ margin: '12px 0 0' }}>{t('noDeals')}</p>}
      </div>
    </section>
  );
}
