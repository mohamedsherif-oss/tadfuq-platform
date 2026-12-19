import { Fragment, useState } from 'react';
import { Link, useParams } from 'react-router';
import { useApi, useLoad } from '../shared/api';
import { useI18n } from '../shared/i18n';
import { Badge, Button, Card, DateText, ErrorBanner, Field, Loading, Notice, Page, Table, useAction } from '../shared/ui';
import type { Application } from '../portal/onboarding/types';
import { useStaff } from './BackofficeApp';

interface Review {
  id: string; kind: string; status: string; policyVersion: string; sellerScore: number; sellerGrade: string; scoreBreakdown: Record<string, number>;
  ruleLimit: number; hardStops: string[]; flags: string[]; recommendation: string; decision?: string; proposedLimit?: number; officerNote?: string;
  inputs: Record<string, unknown>; createdBy: string; createdAt: string; decidedAt?: string; approvalId?: string;
}

/** One application: everything the applicant sent, and the company credit review that decides it. */
export function ApplicationDetailPage() {
  const { smeId = '' } = useParams();
  const { t, label, money, moneyP } = useI18n();
  const { can } = useStaff();
  const api = useApi();
  const app = useLoad((a) => a.get<Application>(`/smes/${smeId}/application`), [smeId]);
  const reviews = useLoad((a) => (can('credit.read') ? a.get<Review[]>(`/smes/${smeId}/credit-reviews`) : Promise.resolve([] as Review[])), [smeId]);
  const act = useAction();
  if (app.error) return <ErrorBanner error={app.error} />;
  if (!app.data) return <Loading />;
  const a = app.data;
  const s = a.steps;
  const open = reviews.data?.find((r) => r.status === 'draft' || r.status === 'proposed');
  const past = reviews.data?.filter((r) => r !== open) ?? [];
  const canStart = can('credit.propose') && !open && (a.status === 'in_review' || a.status === 'active');
  return (
    <Page title={a.legalName} subtitle={`${t('pay.taxNo')} ${a.taxRegistrationNo}`} actions={<><Badge code={a.status} /><Link className="btn ghost" to="/applications">{t('bo.back')}</Link></>}>
      <ErrorBanner error={act.error} />
      <div className="grid2" style={{ alignItems: 'start' }}>
        <Card title={t('apply.step.eta')}>
          <dl className="kv">
            <dt>{t('apply.months')}</dt><dd>{s.eta.monthsHistory}</dd>
            <dt>{t('apply.invoices12m')}</dt><dd>{s.eta.invoiceCount12m}</dd>
            <dt>{t('apply.turnover')}</dt><dd className="num">{moneyP(s.eta.turnover12mPiastres)}</dd>
            <dt>{t('apply.indicative')}</dt><dd className="num">{money(s.eta.proposedLimit)}</dd>
            <dt>{t('bo.submitted')}</dt><dd><DateText iso={a.submittedAt} /></dd>
          </dl>
        </Card>
        <Card title={t('apply.step.payout')}>
          <dl className="kv">
            <dt>{t('apply.bank')}</dt><dd>{s.payoutAccount.bank ?? '—'}</dd>
            <dt>IBAN</dt><dd dir="ltr">{s.payoutAccount.ibanLast4 ? `••••${s.payoutAccount.ibanLast4}` : '—'}</dd>
            <dt>{t('bo.testTransfer')}</dt><dd><Badge code={s.payoutAccount.verification.status} /> <span dir="ltr">{s.payoutAccount.verification.code}</span></dd>
            <dt>{t('apply.step.identity')}</dt><dd>{s.identity.latest ? <><Badge code={s.identity.latest.status} /> {s.identity.latest.reason}</> : '—'}</dd>
          </dl>
        </Card>
      </div>

      <Card title={t('apply.step.documents')}>
        {s.documents.missing.length > 0 && <div className="banner warn">{t('apply.stillNeeded', { list: s.documents.missing.map((d) => label(`doc_${d}`)).join(', ') })}</div>}
        <Table rows={s.documents.files} rowKey={(d) => d.id} columns={[
          { header: t('apply.docType'), render: (d) => label(`doc_${d.docType}`) },
          { header: t('bo.file'), render: (d) => d.fileName },
          { header: t('apply.issuedOn'), render: (d) => <DateText iso={d.issuedOn} /> },
          { header: t('bo.uploadedAt'), render: (d) => <DateText iso={d.uploadedAt} /> },
          { header: '', render: (d) => can('documents.read') && (
            <Button variant="ghost" onClick={() => act.run(() => api.download(`/documents/${d.id}/content`, d.fileName))}>{t('common.download')}</Button>
          ) },
        ]} />
        <p className="muted small">{t('bo.viewsAudited')}</p>
      </Card>

      <Card title={t('apply.step.owners')}>
        <Table rows={s.owners.people} rowKey={(o) => o.id} columns={[
          { header: t('apply.ownerName'), render: (o) => o.fullName },
          { header: t('apply.nationality'), render: (o) => o.nationality },
          { header: t('apply.idNumber'), render: (o) => <span dir="ltr">{label(o.idType)} ••••{o.idLast4}</span> },
          { header: t('apply.dob'), render: (o) => <DateText iso={o.dateOfBirth} /> },
          { header: t('apply.share'), align: 'end', render: (o) => `${o.sharePercent}%` },
          { header: t('apply.roles'), render: (o) => o.roles.map((r) => label(`role_${r}`)).join(', ') },
          { header: t('apply.pep'), render: (o) => (o.pep ? <b className="bad">{t('common.yes')}</b> : t('common.no')) },
        ]} />
      </Card>

      {can('credit.read') && (
        <Card title={t('bo.creditReview')} actions={canStart && (
          <Button busy={act.busy} onClick={() => act.run(async () => { await api.post(`/smes/${smeId}/credit-reviews`, {}); await reviews.reload(); })}>{t('bo.startReview')}</Button>
        )}>
          <ErrorBanner error={reviews.error} />
          {!open && !past.length && <p className="muted">{a.status === 'in_review' ? t('bo.noReviewYet') : t('common.empty')}</p>}
          {open && <ReviewPanel review={open} onChange={() => { void reviews.reload(); void app.reload(); }} />}
          {past.length > 0 && (
            <Table rows={past} rowKey={(r) => r.id} columns={[
              { header: t('common.date'), render: (r) => <DateText iso={r.decidedAt ?? r.createdAt} /> },
              { header: t('bo.kind'), render: (r) => label(r.kind) },
              { header: t('bo.grade'), render: (r) => `${r.sellerGrade} · ${r.sellerScore}` },
              { header: t('bo.decision'), render: (r) => r.decision ? label(r.decision) : '—' },
              { header: t('bo.limit'), align: 'end', render: (r) => money(r.proposedLimit) },
              { header: t('common.status'), render: (r) => <Badge code={r.status} /> },
            ]} />
          )}
        </Card>
      )}
    </Page>
  );
}

function ReviewPanel({ review: r, onChange }: { review: Review; onChange: () => void }) {
  const { t, label, money, num } = useI18n();
  const { can } = useStaff();
  const api = useApi();
  const act = useAction();
  const [decision, setDecision] = useState<'approve' | 'decline'>(r.hardStops.length ? 'decline' : 'approve');
  const [limit, setLimit] = useState(String(Math.floor(r.ruleLimit / 1000) * 1000));
  const [note, setNote] = useState('');
  return (
    <div className="card" style={{ border: 'none', padding: 0 }}>
      <div className="stats">
        <div className="stat"><div className="stat-label">{t('bo.grade')}</div><div className="stat-value">{r.sellerGrade}</div><small className="muted">{t('bo.score')} {num(r.sellerScore)}</small></div>
        <div className="stat"><div className="stat-label">{t('bo.ruleLimit')}</div><div className="stat-value num">{money(r.ruleLimit)}</div><small className="muted">{t('bo.ruleLimitHint')}</small></div>
        <div className={r.recommendation === 'approve' ? 'stat good' : 'stat bad'}><div className="stat-label">{t('bo.recommendation')}</div><div className="stat-value">{label(r.recommendation)}</div><small className="muted">{r.policyVersion}</small></div>
      </div>
      {r.hardStops.length > 0 && <div className="banner bad" role="alert"><b>{t('bo.hardStops')}:</b> {r.hardStops.join('; ')}</div>}
      {r.flags.length > 0 && <div className="banner warn"><b>{t('bo.flags')}:</b> {r.flags.join('; ')}</div>}
      <h2>{t('bo.breakdown')}</h2>
      <dl className="kv">
        {Object.entries(r.scoreBreakdown).map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd className="num">{num(v)}</dd></Fragment>)}
      </dl>
      <details>
        <summary>{t('bo.inputs')}</summary>
        <dl className="kv">
          {Object.entries(r.inputs).map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd></Fragment>)}
        </dl>
      </details>
      {r.status === 'proposed' && (
        <Notice tone="info" text={t('bo.waitingHead', { decision: label(r.decision), limit: money(r.proposedLimit) })} />
      )}
      {r.status === 'draft' && can('credit.propose') && (
        <form onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
          await api.post(`/credit-reviews/${r.id}/propose`, { decision, limit: decision === 'approve' ? Number(limit) : undefined, note: note.trim() });
          onChange();
        }); }}>
          <h2>{t('bo.propose')}</h2>
          <ErrorBanner error={act.error} />
          <div className="grid2">
            <Field label={t('bo.decision')}>{(id) => (
              <select id={id} value={decision} onChange={(e) => setDecision(e.target.value as 'approve' | 'decline')}>
                <option value="approve" disabled={r.hardStops.length > 0}>{label('approve')}</option>
                <option value="decline">{label('decline')}</option>
              </select>
            )}</Field>
            {decision === 'approve' && (
              <Field label={t('bo.limitEgp')} hint={t('bo.limitHint', { max: money(r.ruleLimit) })}>{(id) => (
                <input id={id} type="number" dir="ltr" min={1000} step={1000} max={r.ruleLimit} value={limit} onChange={(e) => setLimit(e.target.value)} required />
              )}</Field>
            )}
            <Field label={t('bo.note')} hint={t('bo.noteHint')}>{(id) => <textarea id={id} value={note} onChange={(e) => setNote(e.target.value)} required minLength={5} rows={3} />}</Field>
          </div>
          <div className="actions"><Button type="submit" busy={act.busy}>{t('bo.sendToHead')}</Button></div>
        </form>
      )}
    </div>
  );
}
