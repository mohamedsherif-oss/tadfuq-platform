import { useState } from 'react';
import { useApi, useLoad } from '../shared/api';
import { useI18n } from '../shared/i18n';
import { Badge, Button, Card, DateText, ErrorBanner, Field, Modal, Notice, Page, Table, Tabs, useAction } from '../shared/ui';
import { useStaff } from './BackofficeApp';

type Tab = 'alerts' | 'cases' | 'complaints' | 'reports' | 'privacy' | 'vendors';

/** Compliance console. Staff only: nothing here reaches customers, who see only "under review". */
export function CompliancePage() {
  const { t } = useI18n();
  const { can } = useStaff();
  const tabs = ([
    ['alerts', 'aml.alerts'], ['cases', 'aml.review'], ['complaints', 'complaints.read'], ['reports', 'reports.manage'],
    ['privacy', 'privacy.manage'], ['vendors', 'outsourcing.read'],
  ] as [Tab, string][]).filter(([, p]) => can(p)).map(([k]) => ({ key: k, label: t(`co.${k}` as 'co.alerts') }));
  const [tab, setTab] = useState<Tab>(tabs[0]?.key ?? 'complaints');
  return (
    <Page title={t('bo.compliance')}>
      <Tabs<Tab> value={tab} onChange={setTab} tabs={tabs} />
      {tab === 'alerts' && <Alerts />}
      {tab === 'cases' && <Cases />}
      {tab === 'complaints' && <Complaints />}
      {tab === 'reports' && <Reports />}
      {tab === 'privacy' && <Privacy />}
      {tab === 'vendors' && <Vendors />}
    </Page>
  );
}

interface Alert { id: string; ref: string; rule: string; severity: string; summary: string; status: string; smeId?: string; createdAt: string }
function Alerts() {
  const { t, label } = useI18n();
  const { can } = useStaff();
  const api = useApi();
  const act = useAction();
  const list = useLoad((a) => a.get<Alert[]>('/compliance/aml/alerts?status=open'));
  const [sel, setSel] = useState(new Set<string>());
  const [note, setNote] = useState('');
  return (
    <>
      <ErrorBanner error={list.error ?? act.error} />
      <Notice text={act.notice} />
      <div className="row">
        {can('aml.review') && <Button variant="secondary" busy={act.busy} onClick={() => act.run(async () => { await api.post('/compliance/aml/run'); await list.reload(); }, t('co.ran'))}>{t('co.runNow')}</Button>}
        {can('aml.review') && (
          <>
            <input aria-label={t('bo.note')} placeholder={t('co.caseNote')} value={note} onChange={(e) => setNote(e.target.value)} />
            <Button disabled={!sel.size || note.length < 5} busy={act.busy} onClick={() => act.run(async () => {
              await api.post('/compliance/aml/cases', { alertIds: [...sel], note }); setSel(new Set()); setNote(''); await list.reload();
            }, t('co.caseOpened'))}>{t('co.openCase')}</Button>
          </>
        )}
      </div>
      <Table rows={list.data} rowKey={(a) => a.id} empty={t('co.noAlerts')}
        selectable={can('aml.review') ? { selected: sel, onToggle: (id) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; }) } : undefined}
        columns={[
          { header: t('offer.reference'), render: (a) => <span dir="ltr">{a.ref}</span> },
          { header: t('co.rule'), render: (a) => label(`rule_${a.rule}`) },
          { header: t('co.severity'), render: (a) => <Badge code={a.severity} /> },
          { header: t('bo.details'), render: (a) => <span dir="auto">{a.summary}</span> },
          { header: t('common.date'), render: (a) => <DateText iso={a.createdAt} /> },
          { header: '', render: (a) => a.severity !== 'critical' && (
            <Button variant="ghost" busy={act.busy} onClick={() => act.run(async () => {
              const reason = window.prompt(t('co.closeWhy')) ?? '';
              if (reason.length < 10) throw new Error(t('co.closeWhy'));
              await api.post(`/compliance/aml/alerts/${a.id}/close`, { reason }); await list.reload();
            })}>{t('co.close')}</Button>
          ) },
        ]} />
    </>
  );
}

interface Case { id: string; ref: string; status: string; smeId?: string; alertIds: string[]; notes: { by: string; at: string; text: string }[]; str?: { grounds: string; freeze: boolean; emlcuRef?: string }; createdAt: string }
function Cases() {
  const { t } = useI18n();
  const api = useApi();
  const act = useAction();
  const list = useLoad((a) => a.get<Case[]>('/compliance/aml/cases'));
  const [open, setOpen] = useState<Case>();
  const [grounds, setGrounds] = useState('');
  const [freeze, setFreeze] = useState(false);
  const [text, setText] = useState('');
  return (
    <>
      <ErrorBanner error={list.error} />
      <Table rows={list.data} rowKey={(c) => c.id} empty={t('co.noCases')} columns={[
        { header: t('offer.reference'), render: (c) => <button className="link" onClick={() => setOpen(c)} dir="ltr">{c.ref}</button> },
        { header: t('co.alertsN'), render: (c) => c.alertIds.length },
        { header: t('common.date'), render: (c) => <DateText iso={c.createdAt} /> },
        { header: t('common.status'), render: (c) => <Badge code={c.status} /> },
        { header: 'EMLCU', render: (c) => <span dir="ltr">{c.str?.emlcuRef}</span> },
      ]} />
      <Modal open={!!open} title={open?.ref ?? ''} onClose={() => setOpen(undefined)}>
        {open && (
          <>
            <ErrorBanner error={act.error} />
            <Notice text={act.notice} />
            <ul className="timeline">{open.notes.map((n, i) => <li key={i}><strong>{n.by}</strong> <DateText iso={n.at} />: {n.text}</li>)}</ul>
            {open.status === 'open' && (
              <>
                <div className="row">
                  <input aria-label={t('bo.note')} placeholder={t('bo.note')} value={text} onChange={(e) => setText(e.target.value)} />
                  <Button variant="secondary" disabled={text.length < 2} busy={act.busy} onClick={() => act.run(async () => { setOpen(await api.post<Case>(`/compliance/aml/cases/${open.id}/notes`, { text })); setText(''); })}>{t('co.addNote')}</Button>
                  <Button variant="ghost" disabled={text.length < 10} busy={act.busy} onClick={() => act.run(async () => { await api.post(`/compliance/aml/cases/${open.id}/close`, { reason: text }); setOpen(undefined); await list.reload(); })}>{t('co.closeNoAction')}</Button>
                </div>
                <Card title={t('co.str')}>
                  <p className="muted small">{t('co.strHelp')}</p>
                  <textarea aria-label={t('co.grounds')} rows={4} value={grounds} onChange={(e) => setGrounds(e.target.value)} placeholder={t('co.grounds')} />
                  <label className="check"><input type="checkbox" checked={freeze} onChange={(e) => setFreeze(e.target.checked)} /> {t('co.freeze')}</label>
                  <Button variant="danger" disabled={grounds.length < 20} busy={act.busy} onClick={() => act.run(async () => {
                    await api.post(`/compliance/aml/cases/${open.id}/str`, { grounds, freeze }); setOpen(undefined); await list.reload();
                  }, t('co.strProposed'))}>{t('co.proposeStr')}</Button>
                </Card>
              </>
            )}
            {open.status === 'str_filed' && !open.str?.emlcuRef && (
              <div className="row">
                <input aria-label="EMLCU" placeholder={t('co.emlcuRef')} value={text} onChange={(e) => setText(e.target.value)} dir="ltr" />
                <Button busy={act.busy} disabled={text.length < 3} onClick={() => act.run(async () => { await api.post(`/compliance/aml/cases/${open.id}/str-reference`, { emlcuRef: text }); setOpen(undefined); await list.reload(); })}>{t('common.save')}</Button>
              </div>
            )}
          </>
        )}
      </Modal>
    </>
  );
}

interface Complaint { id: string; ref: string; status: string; category: string; title: string; description: string; level: number; dueAt?: string; overdue: boolean; assignee?: string;
  events: { at: string; by: string; kind: string; text?: string; visibleToCustomer: boolean }[]; createdAt: string }
function Complaints() {
  const { t, label } = useI18n();
  const { can, me } = useStaff();
  const api = useApi();
  const act = useAction();
  const list = useLoad((a) => a.get<Complaint[]>('/complaints'));
  const [open, setOpen] = useState<Complaint>();
  const [text, setText] = useState('');
  const [outcome, setOutcome] = useState('upheld');
  const refresh = async (id: string) => { setOpen(await api.get<Complaint>(`/complaints/${id}`)); await list.reload(); };
  return (
    <>
      <ErrorBanner error={list.error} />
      <Table rows={list.data} rowKey={(c) => c.id} empty={t('co.noComplaints')} columns={[
        { header: t('offer.reference'), render: (c) => <button className="link" onClick={() => setOpen(c)} dir="ltr">{c.ref}</button> },
        { header: t('support.category'), render: (c) => label(`cat_${c.category}`) },
        { header: t('support.subject'), render: (c) => c.title },
        { header: t('co.level'), render: (c) => c.level },
        { header: t('support.answerBy', { date: '' }), render: (c) => <>{<DateText iso={c.dueAt} />} {c.overdue && <Badge code="overdue" />}</> },
        { header: t('common.status'), render: (c) => <Badge code={c.status} /> },
      ]} />
      <Modal open={!!open} title={open ? `${open.ref} · ${open.title}` : ''} onClose={() => setOpen(undefined)}>
        {open && (
          <>
            <p>{open.description}</p>
            <ul className="timeline">{open.events.filter((e) => e.text).map((e, i) => <li key={i}><strong>{e.by}</strong> {e.visibleToCustomer ? '' : `(${t('co.internal')})`} <DateText iso={e.at} />: {e.text}</li>)}</ul>
            <ErrorBanner error={act.error} />
            {can('complaints.handle') && ['open', 'in_progress', 'reopened'].includes(open.status) && (
              <>
                <textarea aria-label={t('co.text')} rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder={t('co.text')} />
                <div className="row">
                  {!open.assignee && <Button variant="ghost" busy={act.busy} onClick={() => act.run(async () => { await api.post(`/complaints/${open.id}/assign`, { assignee: me.subject }); await refresh(open.id); })}>{t('co.takeIt')}</Button>}
                  <Button variant="secondary" disabled={text.length < 2} busy={act.busy} onClick={() => act.run(async () => { await api.post(`/complaints/${open.id}/notes`, { text, toCustomer: false }); setText(''); await refresh(open.id); })}>{t('co.internalNote')}</Button>
                  <Button variant="secondary" disabled={text.length < 2} busy={act.busy} onClick={() => act.run(async () => { await api.post(`/complaints/${open.id}/notes`, { text, toCustomer: true }); setText(''); await refresh(open.id); })}>{t('co.reply')}</Button>
                  <select aria-label={t('co.outcome')} value={outcome} onChange={(e) => setOutcome(e.target.value)}>
                    {['upheld', 'partially_upheld', 'not_upheld'].map((o) => <option key={o} value={o}>{label(o)}</option>)}
                  </select>
                  <Button disabled={text.length < 10} busy={act.busy} onClick={() => act.run(async () => { await api.post(`/complaints/${open.id}/resolve`, { outcome, response: text }); setText(''); await refresh(open.id); })}>{t('co.resolve')}</Button>
                </div>
              </>
            )}
          </>
        )}
      </Modal>
    </>
  );
}

interface Report { id: string; ref: string; type: string; period: string; status: string; hash: string; generatedBy: string; approvedBy?: string; submissionRef?: string }
function Reports() {
  const { t, label } = useI18n();
  const api = useApi();
  const act = useAction();
  const list = useLoad((a) => a.get<Report[]>('/compliance/reports'));
  const [type, setType] = useState('fra_portfolio');
  const [period, setPeriod] = useState('');
  return (
    <>
      <ErrorBanner error={list.error ?? act.error} />
      <Notice text={act.notice} />
      <form className="row" onSubmit={(e) => { e.preventDefault(); void act.run(async () => { await api.post('/compliance/reports', { type, period }); await list.reload(); }, t('co.generated')); }}>
        <select aria-label={t('co.reportType')} value={type} onChange={(e) => setType(e.target.value)}>
          {['fra_portfolio', 'fra_complaints', 'aml_summary', 'outsourcing_register'].map((x) => <option key={x} value={x}>{label(`report_${x}`)}</option>)}
        </select>
        <input aria-label={t('co.period')} placeholder={type === 'fra_portfolio' ? '2026-11' : type === 'outsourcing_register' ? '2026-12-31' : '2026-Q4'} value={period} onChange={(e) => setPeriod(e.target.value)} dir="ltr" required />
        <Button type="submit" busy={act.busy}>{t('co.generate')}</Button>
      </form>
      <Table rows={list.data} rowKey={(r) => r.id} empty={t('co.noReports')} columns={[
        { header: t('offer.reference'), render: (r) => <span dir="ltr">{r.ref}</span> },
        { header: t('co.period'), render: (r) => <span dir="ltr">{r.period}</span> },
        { header: t('common.status'), render: (r) => <Badge code={r.status} /> },
        { header: t('co.hash'), render: (r) => <code dir="ltr" title={r.hash}>{r.hash.slice(0, 12)}</code> },
        { header: '', render: (r) => (
          <span className="actions">
            <Button variant="ghost" onClick={() => act.run(() => api.download(`/compliance/reports/${r.id}/csv`, `${r.ref}.csv`))}>CSV</Button>
            {r.status === 'draft' && <Button variant="secondary" busy={act.busy} onClick={() => act.run(async () => { await api.post(`/compliance/reports/${r.id}/submit-for-approval`); await list.reload(); }, t('co.sentForApproval'))}>{t('co.forApproval')}</Button>}
            {r.status === 'approved' && <Button busy={act.busy} onClick={() => act.run(async () => {
              const submissionRef = window.prompt(t('co.submissionRef')) ?? '';
              if (submissionRef.length < 2) return;
              await api.post(`/compliance/reports/${r.id}/submitted`, { submissionRef }); await list.reload();
            })}>{t('co.markSubmitted')}</Button>}
          </span>
        ) },
      ]} />
    </>
  );
}

interface Dsr { id: string; ref: string; type: string; status: string; details: string; dueAt?: string; overdue: boolean; subject: string }
interface Breach { id: string; ref: string; status: string; description: string; recordsAffected: number; dueAt?: string; notificationOverdue: boolean; pdpcRef?: string }
function Privacy() {
  const { t, label } = useI18n();
  const api = useApi();
  const act = useAction();
  const reqs = useLoad((a) => a.get<Dsr[]>('/compliance/data-requests'));
  const breaches = useLoad((a) => a.get<Breach[]>('/compliance/breaches'));
  const [b, setB] = useState({ description: '', dataCategories: '', recordsAffected: 0, containment: '' });
  const respond = (r: Dsr, path: 'complete' | 'refuse' | 'erasure') => act.run(async () => {
    const response = path === 'erasure' ? undefined : window.prompt(t('co.responseToPerson')) ?? '';
    if (response !== undefined && response.length < 5) return;
    await api.post(`/compliance/data-requests/${r.id}/${path}`, response === undefined ? {} : { response }); await reqs.reload();
  }, t('co.done'));
  return (
    <>
      <ErrorBanner error={reqs.error ?? breaches.error ?? act.error} />
      <Notice text={act.notice} />
      <Card title={t('co.dataRequests')}>
        <Table rows={reqs.data} rowKey={(r) => r.id} empty={t('acct.noRequests')} columns={[
          { header: t('offer.reference'), render: (r) => <span dir="ltr">{r.ref}</span> },
          { header: t('acct.type'), render: (r) => label(`dsr_${r.type}`) },
          { header: t('acct.details'), render: (r) => r.details },
          { header: t('acct.answerBy'), render: (r) => <>{<DateText iso={r.dueAt} />} {r.overdue && <Badge code="overdue" />}</> },
          { header: t('common.status'), render: (r) => <Badge code={r.status} /> },
          { header: '', render: (r) => r.status === 'open' && (
            <span className="actions">
              {r.type === 'erasure'
                ? <Button variant="secondary" busy={act.busy} onClick={() => respond(r, 'erasure')}>{t('co.decideErasure')}</Button>
                : <Button variant="secondary" busy={act.busy} onClick={() => respond(r, 'complete')}>{t('co.complete')}</Button>}
              <Button variant="ghost" busy={act.busy} onClick={() => respond(r, 'refuse')}>{t('co.refuse')}</Button>
            </span>
          ) },
        ]} />
      </Card>
      <Card title={t('co.breaches')}>
        <Table rows={breaches.data} rowKey={(x) => x.id} empty={t('co.noBreaches')} columns={[
          { header: t('offer.reference'), render: (x) => <span dir="ltr">{x.ref}</span> },
          { header: t('bo.details'), render: (x) => x.description },
          { header: t('co.records'), align: 'end', render: (x) => x.recordsAffected },
          { header: t('co.notifyBy'), render: (x) => <>{x.dueAt && new Date(x.dueAt).toLocaleString()} {x.notificationOverdue && <Badge code="overdue" />}</> },
          { header: t('common.status'), render: (x) => <Badge code={x.status} /> },
          { header: '', render: (x) => x.status === 'open' && (
            <Button variant="secondary" busy={act.busy} onClick={() => act.run(async () => {
              const pdpcRef = window.prompt(t('co.pdpcRef')) ?? '';
              if (pdpcRef.length < 2) return;
              await api.post(`/compliance/breaches/${x.id}`, { pdpcRef }); await breaches.reload();
            })}>{t('co.recordPdpc')}</Button>
          ) },
        ]} />
        <form className="grid2" onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
          await api.post('/compliance/breaches', { ...b, discoveredAt: new Date().toISOString(), dataCategories: b.dataCategories.split(',').map((s) => s.trim()).filter(Boolean) });
          setB({ description: '', dataCategories: '', recordsAffected: 0, containment: '' }); await breaches.reload();
        }, t('co.breachRecorded')); }}>
          <Field label={t('co.whatHappened')}>{(id) => <input id={id} value={b.description} onChange={(e) => setB({ ...b, description: e.target.value })} minLength={10} required />}</Field>
          <Field label={t('co.dataCategories')}>{(id) => <input id={id} value={b.dataCategories} onChange={(e) => setB({ ...b, dataCategories: e.target.value })} required />}</Field>
          <Field label={t('co.records')}>{(id) => <input id={id} type="number" min="0" value={b.recordsAffected} onChange={(e) => setB({ ...b, recordsAffected: Number(e.target.value) })} dir="ltr" />}</Field>
          <Field label={t('co.containment')}>{(id) => <input id={id} value={b.containment} onChange={(e) => setB({ ...b, containment: e.target.value })} minLength={5} required />}</Field>
          <div><Button type="submit" variant="danger" busy={act.busy}>{t('co.recordBreach')}</Button><p className="muted small">{t('co.breachClock')}</p></div>
        </form>
      </Card>
    </>
  );
}

interface Vendor { id: string; name: string; service: string; location: { country: string; city?: string }; storesCustomerData: boolean; critical: boolean; fraNotifiedOn?: string }
interface Residency { ok: boolean; violations: { vendor: string; problem: string }[]; unnotified: { vendor: string; problem: string }[] }
function Vendors() {
  const { t } = useI18n();
  const v = useLoad((a) => a.get<Vendor[]>('/compliance/vendors'));
  const r = useLoad((a) => a.get<Residency>('/compliance/data-residency'));
  return (
    <>
      <ErrorBanner error={v.error ?? r.error} />
      {r.data && (r.data.ok ? <div className="banner good">{t('co.residencyOk')}</div> : (
        <div className="banner warn"><ul>{[...r.data.violations, ...r.data.unnotified].map((x, i) => <li key={i}>{x.vendor}: {x.problem}</li>)}</ul></div>
      ))}
      <Table rows={v.data} rowKey={(x) => x.id} columns={[
        { header: t('bo.name'), render: (x) => x.name },
        { header: t('co.service'), render: (x) => x.service },
        { header: t('co.where'), render: (x) => `${x.location.city ?? ''} ${x.location.country}` },
        { header: t('co.critical'), render: (x) => (x.critical ? t('common.yes') : t('common.no')) },
        { header: t('co.fraNotified'), render: (x) => <DateText iso={x.fraNotifiedOn} /> },
      ]} />
      <p className="muted small">{t('co.vendorChanges')}</p>
    </>
  );
}
