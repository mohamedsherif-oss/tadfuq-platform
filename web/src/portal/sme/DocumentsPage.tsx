import { useApi, useLoad } from '../../shared/api';
import { useI18n } from '../../shared/i18n';
import { Badge, Button, DateText, ErrorBanner, Money, Page, Table, useAction } from '../../shared/ui';
import { useSme } from '../PortalApp';

interface FeeInvoice { id: string; number?: string; reference?: string; issueDate: string; net: number; tax: number; total: number; etaUuid?: string; etaStatus: string }

/** Tadfuq's own tax invoices for its fees, issued through the ETA. */
export function DocumentsPage() {
  const { smeId } = useSme();
  const { t } = useI18n();
  const api = useApi();
  const act = useAction();
  const list = useLoad((a) => a.get<FeeInvoice[]>(`/smes/${smeId}/fee-invoices`), [smeId]);
  return (
    <Page title={t('docs.title')} subtitle={t('docs.subtitle')}>
      <ErrorBanner error={list.error ?? act.error} />
      <Table rows={list.data} rowKey={(f) => f.id} empty={t('docs.none')} columns={[
        { header: t('docs.number'), render: (f) => <span dir="ltr">{f.number}</span> },
        { header: t('offer.reference'), render: (f) => <span dir="ltr">{f.reference}</span> },
        { header: t('common.date'), render: (f) => <DateText iso={f.issueDate} /> },
        { header: t('docs.net'), align: 'end', render: (f) => <Money egp={f.net} /> },
        { header: t('docs.vat'), align: 'end', render: (f) => <Money egp={f.tax} /> },
        { header: t('docs.total'), align: 'end', render: (f) => <Money egp={f.total} /> },
        { header: t('docs.eta'), render: (f) => <Badge code={f.etaStatus} /> },
        { header: '', render: (f) => <Button variant="ghost" busy={act.busy} onClick={() => act.run(() => api.download(`/smes/${smeId}/fee-invoices/${f.id}/pdf`, `${f.number ?? f.id}.pdf`))}>{t('common.download')}</Button> },
      ]} />
    </Page>
  );
}
