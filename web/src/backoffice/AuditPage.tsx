import { useLoad } from '../shared/api';
import { useI18n } from '../shared/i18n';
import { Badge, ErrorBanner, Page, Stat, Table } from '../shared/ui';

interface Entry { id: number; at: string; actor: string; action: string; entity: string; entityId: string }

/** The hash-chained digital record (FRA Decree 139): the chain check and the latest entries. */
export function AuditPage() {
  const { t, num } = useI18n();
  const verify = useLoad((a) => a.get<{ intact: boolean; checked: number; firstBrokenId?: number }>('/audit/verify'));
  const entries = useLoad((a) => a.get<Entry[]>('/audit'));
  return (
    <Page title={t('bo.audit')} subtitle={t('bo.auditHelp')}>
      <ErrorBanner error={verify.error ?? entries.error} />
      {verify.data && (
        <div className="stats">
          <Stat label={t('bo.chain')} value={<Badge code={verify.data.intact ? 'ok' : 'differences'} />} tone={verify.data.intact ? 'good' : 'bad'}
            hint={verify.data.firstBrokenId ? t('bo.brokenAt', { id: verify.data.firstBrokenId }) : undefined} />
          <Stat label={t('bo.entries')} value={num(verify.data.checked)} />
        </div>
      )}
      <Table rows={entries.data?.slice(-100).reverse()} rowKey={(e) => String(e.id)} columns={[
        { header: t('common.date'), render: (e) => new Date(e.at).toLocaleString() },
        { header: t('bo.actor'), render: (e) => <span dir="ltr">{e.actor}</span> },
        { header: t('bo.action'), render: (e) => <code dir="ltr">{e.action}</code> },
        { header: t('bo.record'), render: (e) => <small dir="ltr">{e.entity} {e.entityId.slice(0, 8)}</small> },
      ]} />
    </Page>
  );
}
