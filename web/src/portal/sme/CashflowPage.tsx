import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useApi, useLoad } from '../../shared/api';
import { ForecastChart, type DailyPoint } from '../../shared/chart';
import { useI18n } from '../../shared/i18n';
import { Button, Card, DateText, ErrorBanner, Field, Loading, Money, Notice, Page, Stat, Table, todayIso, useAction } from '../../shared/ui';
import { useSme } from '../PortalApp';

interface Settings { openingBalance: number; balanceAsOf: string; minBuffer: number; horizonDays: number; recurringOutflows: { name: string; amount: number; day_of_month: number }[]; alerts: boolean }
interface Forecast {
  id: string; createdAt: string; model_version: string; daily: DailyPoint[];
  gaps: { start: string; end: string; lowest_p50: number; shortfall: number; probability: number }[];
  financing_candidates: { receivable_id: string; amount: number; internalId?: string; dueDate?: string; financeable: boolean; reason?: string }[];
  buyer_delays: { counterparty: string; median_days_late: number; samples: number }[];
  summary: { lowestP50?: { date: string; amount: number }; staleBalance: boolean; financeable: number };
  notes: string[];
}

export function CashflowPage() {
  const { smeId, can } = useSme();
  const { t, num } = useI18n();
  const api = useApi();
  const act = useAction();
  const data = useLoad((a) => a.get<{ settings?: Settings; latest?: Forecast }>(`/smes/${smeId}/cashflow`), [smeId]);
  const [form, setForm] = useState<Settings>({ openingBalance: 0, balanceAsOf: todayIso(), minBuffer: 0, horizonDays: 90, recurringOutflows: [], alerts: true });
  const [result, setResult] = useState<Forecast>();
  useEffect(() => { if (data.data?.settings) setForm(data.data.settings); }, [data.data?.settings]);
  if (data.error) return <ErrorBanner error={data.error} />;
  if (!data.data) return <Loading />;
  const f = result ?? data.data.latest;
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setForm({ ...form, [k]: v });
  return (
    <Page title={t('cash.title')} subtitle={t('cash.subtitle')} actions={
      <Button busy={act.busy} disabled={!data.data.settings} onClick={() => act.run(async () => setResult(await api.post<Forecast>(`/smes/${smeId}/cashflow/forecast`)))}>{t('cash.run')}</Button>
    }>
      <ErrorBanner error={act.error} />
      <Notice text={act.notice} />
      {f && (
        <>
          {f.summary.staleBalance && <div className="banner warn">{t('cash.stale')}</div>}
          <div className="stats">
            <Stat label={t('cash.lowest')} value={f.summary.lowestP50 ? <Money egp={f.summary.lowestP50.amount} /> : '—'} hint={f.summary.lowestP50 && <DateText iso={f.summary.lowestP50.date} />}
              tone={f.summary.lowestP50 && f.summary.lowestP50.amount < form.minBuffer ? 'warn' : 'good'} />
            <Stat label={t('cash.gaps')} value={num(f.gaps.length)} tone={f.gaps.length ? 'warn' : 'good'} />
            <Stat label={t('home.financeable')} value={<Money egp={f.summary.financeable} />} hint={<Link to={`/sme/${smeId}/invoices`}>{t('home.getOffer')}</Link>} />
          </div>
          <Card title={t('home.cashTitle')}>
            <ForecastChart daily={f.daily} buffer={form.minBuffer} />
            <p className="muted small">{t('cash.model', { v: f.model_version })} · <DateText iso={f.createdAt} /></p>
            {f.notes.map((n, i) => <p key={i} className="muted small">{n}</p>)}
          </Card>
          {!!f.gaps.length && (
            <Card title={t('cash.gaps')}>
              <Table rows={f.gaps} rowKey={(g) => g.start} columns={[
                { header: t('cash.from'), render: (g) => <DateText iso={g.start} /> },
                { header: t('cash.to'), render: (g) => <DateText iso={g.end} /> },
                { header: t('cash.shortfall'), align: 'end', render: (g) => <Money egp={g.shortfall} /> },
                { header: t('cash.probability'), align: 'end', render: (g) => `${num(g.probability * 100)}%` },
              ]} />
            </Card>
          )}
          {!!f.financing_candidates.length && (
            <Card title={t('cash.candidates')}>
              <Table rows={f.financing_candidates} rowKey={(c) => c.receivable_id} columns={[
                { header: t('inv.number'), render: (c) => <span dir="ltr">{c.internalId}</span> },
                { header: t('inv.due'), render: (c) => <DateText iso={c.dueDate} /> },
                { header: t('inv.amount'), align: 'end', render: (c) => <Money egp={c.amount} /> },
                { header: '', render: (c) => (c.financeable ? <Link to={`/sme/${smeId}/invoices`}>{t('home.getOffer')}</Link> : <small className="muted">{c.reason}</small>) },
              ]} />
            </Card>
          )}
        </>
      )}
      <Card title={t('cash.settings')}>
        <p className="muted">{t('cash.settingsHelp')}</p>
        <form className="grid2" onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
          await api.put(`/smes/${smeId}/cashflow/settings`, form); await data.reload();
        }, t('cash.saved')); }}>
          <Field label={t('cash.balance')}>{(id) => <input id={id} type="number" step="0.01" value={form.openingBalance} onChange={(e) => set('openingBalance', Number(e.target.value))} disabled={!can('cashflow.manage')} dir="ltr" />}</Field>
          <Field label={t('cash.balanceDate')}>{(id) => <input id={id} type="date" max={todayIso()} value={form.balanceAsOf} onChange={(e) => set('balanceAsOf', e.target.value)} disabled={!can('cashflow.manage')} />}</Field>
          <Field label={t('cash.buffer')} hint={t('cash.bufferHint')}>{(id) => <input id={id} type="number" min="0" value={form.minBuffer} onChange={(e) => set('minBuffer', Number(e.target.value))} disabled={!can('cashflow.manage')} dir="ltr" />}</Field>
          <Field label={t('cash.horizon')}>{(id) => (
            <select id={id} value={form.horizonDays} onChange={(e) => set('horizonDays', Number(e.target.value))} disabled={!can('cashflow.manage')}>
              {[30, 60, 90, 120, 180].map((d) => <option key={d} value={d}>{t('cash.days', { n: d })}</option>)}
            </select>
          )}</Field>
          <fieldset className="span2">
            <legend>{t('cash.recurring')}</legend>
            {form.recurringOutflows.map((r, i) => (
              <div className="row" key={i}>
                <input aria-label={t('cash.recName')} value={r.name} onChange={(e) => set('recurringOutflows', form.recurringOutflows.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                <input aria-label={t('inv.amount')} type="number" min="1" value={r.amount} dir="ltr" onChange={(e) => set('recurringOutflows', form.recurringOutflows.map((x, j) => (j === i ? { ...x, amount: Number(e.target.value) } : x)))} />
                <input aria-label={t('cash.dayOfMonth')} type="number" min="1" max="28" value={r.day_of_month} dir="ltr" onChange={(e) => set('recurringOutflows', form.recurringOutflows.map((x, j) => (j === i ? { ...x, day_of_month: Number(e.target.value) } : x)))} />
                <Button variant="ghost" onClick={() => set('recurringOutflows', form.recurringOutflows.filter((_, j) => j !== i))}>{t('common.remove')}</Button>
              </div>
            ))}
            {can('cashflow.manage') && <Button variant="ghost" onClick={() => set('recurringOutflows', [...form.recurringOutflows, { name: t('cash.salaries'), amount: 100000, day_of_month: 25 }])}>{t('cash.addRecurring')}</Button>}
          </fieldset>
          <label className="check span2"><input type="checkbox" checked={form.alerts} onChange={(e) => set('alerts', e.target.checked)} disabled={!can('cashflow.manage')} /> {t('cash.alerts')}</label>
          {can('cashflow.manage') && <div><Button type="submit" busy={act.busy}>{t('common.save')}</Button></div>}
        </form>
      </Card>
    </Page>
  );
}
