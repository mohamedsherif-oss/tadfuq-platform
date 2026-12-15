import { useState } from 'react';
import { useApi, useLoad } from '../shared/api';
import { useI18n } from '../shared/i18n';
import { Button, Card, DateText, ErrorBanner, Field, Money, Notice, Page, Table, useAction } from '../shared/ui';
import { useStaff } from './BackofficeApp';

interface Line { id: string; bankRef: string; valueDate: string; amount: number; narrative: string; payerName?: string }

/** Money in on the collection account: import the bank statement, auto-match by TQ- reference, two people for manual matches. */
export function CollectionsPage() {
  const { t } = useI18n();
  const { can } = useStaff();
  const api = useApi();
  const act = useAction();
  const unmatched = useLoad((a) => a.get<Line[]>('/collections/unmatched'));
  const [file, setFile] = useState<File>();
  const [match, setMatch] = useState<Record<string, { requestId: string; note: string }>>({});
  return (
    <Page title={t('bo.collections')} subtitle={t('bo.collectionsHelp')}>
      <ErrorBanner error={unmatched.error ?? act.error} />
      <Notice text={act.notice} />
      {can('collections.import') && (
        <Card title={t('bo.import')}>
          <form className="row" onSubmit={(e) => { e.preventDefault(); if (!file) return; void act.run(async () => {
            const bytes = new Uint8Array(await file.arrayBuffer());
            let bin = ''; bytes.forEach((b) => { bin += String.fromCharCode(b); });
            const r = await api.post<{ imported: number; matched: number; unmatched: number }>('/collections/import', { csvBase64: btoa(bin) });
            await unmatched.reload();
            act.setNotice(t('bo.imported', { imported: r.imported, matched: r.matched, unmatched: r.unmatched }));
          }); }}>
            <Field label={t('bo.csv')} hint={t('bo.csvHint')}>{(id) => <input id={id} type="file" accept=".csv,text/csv" onChange={(e) => setFile(e.target.files?.[0])} />}</Field>
            <Button type="submit" disabled={!file} busy={act.busy}>{t('bo.importBtn')}</Button>
          </form>
        </Card>
      )}
      <Card title={t('bo.unmatched')}>
        <Table rows={unmatched.data} rowKey={(l) => l.id} empty={t('bo.allMatched')} columns={[
          { header: t('common.date'), render: (l) => <DateText iso={l.valueDate} /> },
          { header: t('bo.bankRef'), render: (l) => <span dir="ltr">{l.bankRef}</span> },
          { header: t('bo.payer'), render: (l) => l.payerName },
          { header: t('bo.narrative'), render: (l) => <span dir="auto">{l.narrative}</span> },
          { header: t('inv.amount'), align: 'end', render: (l) => <Money egp={l.amount} /> },
          { header: '', render: (l) => can('collections.match') && (
            <span className="actions">
              <input aria-label={t('bo.advanceId')} placeholder={t('bo.advanceId')} dir="ltr" value={match[l.id]?.requestId ?? ''} onChange={(e) => setMatch({ ...match, [l.id]: { note: match[l.id]?.note ?? '', requestId: e.target.value } })} />
              <input aria-label={t('bo.note')} placeholder={t('bo.note')} value={match[l.id]?.note ?? ''} onChange={(e) => setMatch({ ...match, [l.id]: { requestId: match[l.id]?.requestId ?? '', note: e.target.value } })} />
              <Button variant="secondary" disabled={!match[l.id]?.requestId || (match[l.id]?.note.length ?? 0) < 5} busy={act.busy}
                onClick={() => act.run(async () => { await api.post(`/collections/${l.id}/match`, match[l.id]); await unmatched.reload(); }, t('bo.matchProposed'))}>{t('bo.proposeMatch')}</Button>
            </span>
          ) },
        ]} />
      </Card>
    </Page>
  );
}
