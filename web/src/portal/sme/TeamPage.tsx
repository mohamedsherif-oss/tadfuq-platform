import { useState } from 'react';
import { useApi, useLoad } from '../../shared/api';
import { useI18n } from '../../shared/i18n';
import { Badge, Button, Card, ErrorBanner, Field, Notice, Page, Table, useAction } from '../../shared/ui';
import { useSme } from '../PortalApp';

interface User { id: string; fullName: string; phoneLast4: string; email?: string; role: string; status: string; joined: boolean }
const ROLES = ['owner', 'signatory', 'finance_manager', 'viewer'];

export function TeamPage() {
  const { smeId, can } = useSme();
  const { t, label } = useI18n();
  const api = useApi();
  const act = useAction();
  const list = useLoad((a) => a.get<User[]>(`/smes/${smeId}/users`), [smeId]);
  const [form, setForm] = useState({ fullName: '', phone: '+20', email: '', role: 'viewer' });
  const manage = can('company.manage_users');
  return (
    <Page title={t('team.title')} subtitle={t('team.subtitle')}>
      <ErrorBanner error={list.error ?? act.error} />
      <Notice text={act.notice} />
      <Table rows={list.data} rowKey={(u) => u.id} columns={[
        { header: t('team.name'), render: (u) => u.fullName },
        { header: t('team.phone'), render: (u) => <span dir="ltr">••• {u.phoneLast4}</span> },
        { header: t('team.role'), render: (u) => label(`role_${u.role}`) },
        { header: t('common.status'), render: (u) => <Badge code={u.joined ? 'active' : 'invited'} /> },
        { header: '', render: (u) => manage && u.role !== 'owner' && (
          <Button variant="ghost" busy={act.busy} onClick={() => act.run(async () => { await api.del(`/smes/${smeId}/users/${u.id}`); await list.reload(); })}>{t('common.remove')}</Button>
        ) },
      ]} />
      {manage && (
        <Card title={t('team.invite')}>
          <p className="muted">{t('team.inviteHelp')}</p>
          <form className="grid2" onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
            await api.post(`/smes/${smeId}/users`, { ...form, email: form.email || undefined }); setForm({ fullName: '', phone: '+20', email: '', role: 'viewer' }); await list.reload();
          }, t('team.invited')); }}>
            <Field label={t('team.name')}>{(id) => <input id={id} value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} minLength={3} required />}</Field>
            <Field label={t('team.mobile')}>{(id) => <input id={id} value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} pattern="\+20\d{10}" required dir="ltr" />}</Field>
            <Field label={t('team.email')}>{(id) => <input id={id} type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} dir="ltr" />}</Field>
            <Field label={t('team.role')}>{(id) => (
              <select id={id} value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>{ROLES.map((r) => <option key={r} value={r}>{label(`role_${r}`)}</option>)}</select>
            )}</Field>
            <div><Button type="submit" busy={act.busy}>{t('team.send')}</Button></div>
          </form>
        </Card>
      )}
    </Page>
  );
}
