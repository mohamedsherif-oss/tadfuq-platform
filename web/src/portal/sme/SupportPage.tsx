import { useState } from 'react';
import { useApi, useLoad } from '../../shared/api';
import { useI18n } from '../../shared/i18n';
import { Badge, Button, Card, DateText, ErrorBanner, Field, Notice, Page, useAction } from '../../shared/ui';
import { useSme } from '../PortalApp';

interface Complaint {
  id: string; ref: string; status: string; category: string; title: string; description: string; level: number; dueAt?: string; outcome?: string; remedy?: string;
  createdAt: string; canReopen: boolean; events: { at: string; kind: string; text?: string; by: 'you' | 'tadfuq' }[];
}
const CATEGORIES = ['financing_terms', 'fees_charges', 'payments', 'collections_conduct', 'data_privacy', 'service', 'other'];

export function SupportPage() {
  const { smeId, can } = useSme();
  const { t, label, lang } = useI18n();
  const api = useApi();
  const act = useAction();
  const list = useLoad((a) => a.get<Complaint[]>(`/smes/${smeId}/complaints`), [smeId]);
  const [form, setForm] = useState({ category: 'service', title: '', description: '', relatedReference: '' });
  const [reopen, setReopen] = useState<Record<string, string>>({});
  return (
    <Page title={t('support.title')} subtitle={t('support.subtitle')}>
      <ErrorBanner error={list.error ?? act.error} />
      <Notice text={act.notice} />
      {can('complaints.create') && (
        <Card title={t('support.new')}>
          <form className="grid2" onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
            const c = await api.post<Complaint>(`/smes/${smeId}/complaints`, { ...form, lang, relatedReference: form.relatedReference || undefined });
            setForm({ category: 'service', title: '', description: '', relatedReference: '' }); await list.reload();
            return c;
          }, t('support.received')); }}>
            <Field label={t('support.category')}>{(id) => (
              <select id={id} value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                {CATEGORIES.map((c) => <option key={c} value={c}>{label(`cat_${c}`)}</option>)}
              </select>
            )}</Field>
            <Field label={t('support.related')}>{(id) => <input id={id} value={form.relatedReference} onChange={(e) => setForm({ ...form, relatedReference: e.target.value })} dir="ltr" placeholder="TQ-…" />}</Field>
            <Field label={t('support.subject')}>{(id) => <input id={id} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} minLength={3} required />}</Field>
            <div className="field span2"><label htmlFor="desc">{t('support.description')}</label><textarea id="desc" rows={4} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} minLength={10} required /></div>
            <div><Button type="submit" busy={act.busy}>{t('common.submit')}</Button></div>
          </form>
        </Card>
      )}
      {list.data?.map((c) => (
        <Card key={c.id} title={`${c.ref} · ${c.title}`} actions={<Badge code={c.status} />}>
          <p className="muted small">{label(`cat_${c.category}`)} · <DateText iso={c.createdAt} />{c.dueAt && ['open', 'in_progress', 'reopened'].includes(c.status) && <> · {t('support.answerBy', { date: '' })}<DateText iso={c.dueAt} /></>}{c.level === 2 && <> · {t('support.escalated')}</>}</p>
          <p>{c.description}</p>
          <ul className="timeline">
            {c.events.filter((e) => e.text).map((e, i) => <li key={i} className={e.by}><strong>{e.by === 'you' ? t('support.you') : t('app.name')}</strong> <DateText iso={e.at} />: {e.text}</li>)}
          </ul>
          {c.outcome && <p><Badge code={c.outcome} /> {c.remedy}</p>}
          {c.status === 'resolved' && (
            <div className="row">
              <Button variant="secondary" busy={act.busy} onClick={() => act.run(async () => { await api.post(`/smes/${smeId}/complaints/${c.id}/close`); await list.reload(); })}>{t('support.satisfied')}</Button>
              {c.canReopen && (
                <>
                  <input aria-label={t('support.why')} placeholder={t('support.why')} value={reopen[c.id] ?? ''} onChange={(e) => setReopen({ ...reopen, [c.id]: e.target.value })} />
                  <Button variant="ghost" disabled={(reopen[c.id] ?? '').length < 5} busy={act.busy} onClick={() => act.run(async () => {
                    await api.post(`/smes/${smeId}/complaints/${c.id}/reopen`, { reason: reopen[c.id] }); await list.reload();
                  })}>{t('support.reopen')}</Button>
                </>
              )}
            </div>
          )}
        </Card>
      ))}
    </Page>
  );
}
