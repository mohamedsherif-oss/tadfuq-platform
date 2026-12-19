import { useState } from 'react';
import { useApi, useLoad } from '../shared/api';
import { useI18n } from '../shared/i18n';
import { Badge, Button, Card, DateText, ErrorBanner, Notice, Page, Table, useAction } from '../shared/ui';

interface Consents { current: { purpose: string; granted: boolean; version: string; at: string }[]; privacyNotice: { version: string; accepted: boolean } }
interface DataRequest { id: string; ref: string; type: string; status: string; dueAt?: string; response?: string; exportReady: boolean; createdAt: string }
interface SignIn { at: string; method: string; outcome: string; ip?: string }

const OPTIONAL = ['credit_bureau', 'data_sharing_banks', 'marketing'] as const;

/** The person's own data (Law 151): consents, requests about their data, and their sign-in history. */
export function AccountPage() {
  const { t, label } = useI18n();
  const api = useApi();
  const act = useAction();
  const consents = useLoad((a) => a.get<Consents>('/me/consents'));
  const requests = useLoad((a) => a.get<DataRequest[]>('/me/data-requests'));
  const signIns = useLoad((a) => a.get<SignIn[]>('/me/sign-ins'));
  const [type, setType] = useState('access');
  const [details, setDetails] = useState('');
  const granted = (p: string) => consents.data?.current.find((c) => c.purpose === p)?.granted ?? false;
  const record = (purpose: string, g: boolean) => act.run(async () => {
    await api.post('/me/consents', { purpose, granted: g, version: consents.data!.privacyNotice.version, channel: 'web' }); await consents.reload();
  }, t('acct.saved'));
  return (
    <Page title={t('acct.title')}>
      <ErrorBanner error={consents.error ?? requests.error ?? act.error} />
      <Notice text={act.notice} />
      <Card title={t('acct.privacy')}>
        {consents.data && !consents.data.privacyNotice.accepted && (
          <div className="banner warn">{t('acct.noticeNew', { v: consents.data.privacyNotice.version })}
            <Button busy={act.busy} onClick={() => record('privacy_notice', true)}>{t('acct.accept')}</Button></div>
        )}
        {consents.data?.privacyNotice.accepted && <p className="muted">{t('acct.noticeAccepted', { v: consents.data.privacyNotice.version })}</p>}
        <ul className="plain">
          {OPTIONAL.map((p) => (
            <li key={p}><label className="check"><input type="checkbox" checked={granted(p)} disabled={act.busy || !consents.data} onChange={(e) => record(p, e.target.checked)} /> {label(`consent_${p}`)}</label></li>
          ))}
        </ul>
      </Card>
      <Card title={t('acct.requests')}>
        <p className="muted">{t('acct.requestsHelp')}</p>
        <form className="row" onSubmit={(e) => { e.preventDefault(); void act.run(async () => { await api.post('/me/data-requests', { type, details }); setDetails(''); await requests.reload(); }, t('acct.requestSent')); }}>
          <select aria-label={t('acct.type')} value={type} onChange={(e) => setType(e.target.value)}>
            {['access', 'correction', 'erasure', 'objection'].map((x) => <option key={x} value={x}>{label(`dsr_${x}`)}</option>)}
          </select>
          <input aria-label={t('acct.details')} placeholder={t('acct.details')} value={details} onChange={(e) => setDetails(e.target.value)} minLength={3} required />
          <Button type="submit" busy={act.busy}>{t('common.submit')}</Button>
        </form>
        <Table rows={requests.data} rowKey={(r) => r.id} empty={t('acct.noRequests')} columns={[
          { header: t('offer.reference'), render: (r) => <span dir="ltr">{r.ref}</span> },
          { header: t('acct.type'), render: (r) => label(`dsr_${r.type}`) },
          { header: t('acct.answerBy'), render: (r) => <DateText iso={r.dueAt} /> },
          { header: t('common.status'), render: (r) => <Badge code={r.status} /> },
          { header: '', render: (r) => (r.exportReady
            ? <Button variant="ghost" onClick={() => act.run(() => api.download(`/me/data-requests/${r.id}/export`, 'tadfuq-my-data.json'))}>{t('common.download')}</Button>
            : <small className="muted">{r.response}</small>) },
        ]} />
      </Card>
      <Card title={t('acct.signIns')}>
        <Table rows={signIns.data?.slice(0, 20)} rowKey={(s) => s.at} columns={[
          { header: t('common.date'), render: (s) => new Date(s.at).toLocaleString() },
          { header: t('acct.method'), render: (s) => s.method },
          { header: t('common.status'), render: (s) => <Badge code={s.outcome === 'success' ? 'ok' : s.outcome} /> },
        ]} />
      </Card>
    </Page>
  );
}
