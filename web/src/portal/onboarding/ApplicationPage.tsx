import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useApi, useLoad } from '../../shared/api';
import { useI18n, type Key } from '../../shared/i18n';
import { usePilot } from '../../shared/pilot';
import { Badge, Button, Card, DateText, ErrorBanner, Field, Loading, Notice, Page, useAction } from '../../shared/ui';
import { useMe } from '../PortalApp';
import { contentTypeOf, fileToBase64, MAX_UPLOAD_BYTES } from './files';
import type { Application, AppOwner } from './types';

/** Starting an application: the e-invoicing portal (ETA) link that proves eligibility. */
export function NewApplicationPage() {
  const { t } = useI18n();
  const api = useApi();
  const nav = useNavigate();
  const { reload } = useMe();
  const { pilot } = usePilot();
  const act = useAction();
  const [f, setF] = useState({ taxRegistrationNo: '', legalName: '', etaClientId: '', etaClientSecret: '', consent: false });
  const set = (k: 'taxRegistrationNo' | 'legalName' | 'etaClientId' | 'etaClientSecret') => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  return (
    <Page title={t('apply.title')} subtitle={t('apply.subtitle')}>
      <Card>
        <ErrorBanner error={act.error} />
        <form onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
          const app = await api.post<Application>('/applications', { ...f, taxRegistrationNo: f.taxRegistrationNo.trim(), legalName: pilot ? f.legalName.trim() : undefined });
          reload();
          nav(`/sme/${app.smeId}`, { replace: true });
        }); }}>
          <div className="grid2">
            <Field label={t('pay.taxNo')} hint={t('apply.taxHint')}>{(id) => <input id={id} inputMode="numeric" dir="ltr" pattern="\d{9}" value={f.taxRegistrationNo} onChange={set('taxRegistrationNo')} required />}</Field>
            {pilot && <Field label={t('apply.legalName')} hint={t('apply.legalNameHint')}>{(id) => <input id={id} value={f.legalName} onChange={set('legalName')} required minLength={3} />}</Field>}
            <Field label={t('apply.etaClientId')} hint={t('apply.etaHint')}>{(id) => <input id={id} dir="ltr" autoComplete="off" value={f.etaClientId} onChange={set('etaClientId')} required />}</Field>
            <Field label={t('apply.etaClientSecret')}>{(id) => <input id={id} dir="ltr" type="password" autoComplete="off" value={f.etaClientSecret} onChange={set('etaClientSecret')} required />}</Field>
          </div>
          <label className="checks"><span><input type="checkbox" checked={f.consent} onChange={(e) => setF({ ...f, consent: e.target.checked })} required /> {t('apply.consent')}</span></label>
          <div className="actions"><Button type="submit" busy={act.busy}>{t('apply.start')}</Button></div>
        </form>
      </Card>
    </Page>
  );
}



/** The application while it is a draft, under review or declined. */
export function ApplicationPage({ smeId }: { smeId: string }) {
  const { t, label } = useI18n();
  const api = useApi();
  const { reload: reloadMe } = useMe();
  const app = useLoad((a) => a.get<Application>(`/smes/${smeId}/application`), [smeId]);
  const act = useAction();
  if (app.error) return <ErrorBanner error={app.error} />;
  if (!app.data) return <Loading />;
  const a = app.data;
  const draft = a.status === 'draft';
  const refresh = () => { void app.reload(); };
  return (
    <Page title={a.legalName} subtitle={t(`apply.status.${a.status}` as Key)} actions={<Badge code={a.status} />}>
      {a.status === 'in_review' && <Notice tone="info" text={t('apply.inReview', { date: a.submittedAt?.slice(0, 10) ?? '' })} />}
      {a.status === 'declined' && <div className="banner bad" role="alert">{t('apply.declined')}{a.decisionNote ? ` ${a.decisionNote}` : ''}</div>}
      <div className="steps-list">
        <Step n={1} done={a.steps.eta.done} title={t('apply.step.eta')}>
          <dl className="kv">
            <dt>{t('pay.taxNo')}</dt><dd dir="ltr">{a.taxRegistrationNo}</dd>
            <dt>{t('apply.months')}</dt><dd>{a.steps.eta.monthsHistory}</dd>
            <dt>{t('apply.invoices12m')}</dt><dd>{a.steps.eta.invoiceCount12m}</dd>
            <dt>{t('apply.turnover')}</dt><dd><MoneyP p={a.steps.eta.turnover12mPiastres} /></dd>
            <dt>{t('apply.indicative')}</dt><dd><MoneyE egp={a.steps.eta.proposedLimit} /> <small className="muted">{t('apply.indicativeHint')}</small></dd>
          </dl>
        </Step>
        <Step n={2} done={a.steps.payoutAccount.done && a.steps.payoutAccount.verification.status === 'verified'} title={t('apply.step.payout')}>
          <PayoutStep a={a} editable={draft} onChange={refresh} />
        </Step>
        <Step n={3} done={a.steps.documents.done} title={t('apply.step.documents')}>
          <DocumentsStep a={a} editable={draft} onChange={refresh} />
        </Step>
        <Step n={4} done={a.steps.owners.done} title={t('apply.step.owners')}>
          <OwnersStep a={a} editable={draft} onChange={refresh} />
        </Step>
        <Step n={5} done={a.steps.identity.done} title={t('apply.step.identity')}>
          <IdentityStep a={a} editable={draft} onChange={refresh} />
        </Step>
      </div>
      {draft && (
        <Card title={t('apply.submitTitle')}>
          <ErrorBanner error={act.error} />
          {a.canSubmit ? <p>{t('apply.ready')}</p> : <p className="muted">{t('apply.stillNeeded', { list: a.blocking.map((b) => label(`step_${b}`)).join(', ') })}</p>}
          <div className="actions">
            <Button disabled={!a.canSubmit} busy={act.busy} onClick={() => act.run(async () => {
              await api.post(`/smes/${smeId}/submit`); refresh(); reloadMe();
            })}>{t('apply.submit')}</Button>
          </div>
        </Card>
      )}
    </Page>
  );
}

function Step({ n, done, title, children }: { n: number; done: boolean; title: string; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <Card>
      <div className="step-head">
        <span className={done ? 'step-dot done' : 'step-dot'} aria-hidden="true">{done ? '✓' : n}</span>
        <h2>{title}</h2>
        <span className="grow" />
        <small className={done ? 'muted' : 'bad'}>{done ? t('apply.done') : t('apply.todo')}</small>
      </div>
      {children}
    </Card>
  );
}

const MoneyP = ({ p }: { p?: number }) => { const { moneyP } = useI18n(); return <span className="num">{moneyP(p)}</span>; };
const MoneyE = ({ egp }: { egp?: number }) => { const { money } = useI18n(); return <span className="num">{money(egp)}</span>; };

function PayoutStep({ a, editable, onChange }: { a: Application; editable: boolean; onChange: () => void }) {
  const { t, label } = useI18n();
  const api = useApi();
  const act = useAction();
  const s = a.steps.payoutAccount;
  const v = s.verification;
  const [f, setF] = useState({ bank: s.bank ?? '', accountHolder: a.legalName, iban: '' });
  const [amount, setAmount] = useState('');
  const base = `/smes/${a.smeId}`;
  return (
    <>
      <ErrorBanner error={act.error} />
      <Notice text={act.notice} />
      {s.ibanLast4 && <p>{t('apply.accountOnFile', { bank: s.bank ?? '', last4: s.ibanLast4 })} · {label(v.status)}</p>}
      {editable && v.status !== 'verified' && (
        <form onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
          await api.put(`${base}/application/payout-account`, { ...f, iban: f.iban.replace(/\s/g, '').toUpperCase() }); setF({ ...f, iban: '' }); onChange();
        }, t('apply.transferStarted')); }}>
          <p className="muted">{t('apply.payoutExplain')}</p>
          <div className="grid2">
            <Field label={t('apply.bank')}>{(id) => <input id={id} value={f.bank} onChange={(e) => setF({ ...f, bank: e.target.value })} required />}</Field>
            <Field label={t('apply.holder')}>{(id) => <input id={id} value={f.accountHolder} onChange={(e) => setF({ ...f, accountHolder: e.target.value })} required />}</Field>
            <Field label="IBAN" hint={t('apply.ibanHint')}>{(id) => <input id={id} dir="ltr" value={f.iban} onChange={(e) => setF({ ...f, iban: e.target.value })} required placeholder="EG.." />}</Field>
          </div>
          <div className="actions"><Button type="submit" variant={s.ibanLast4 ? 'secondary' : 'primary'} busy={act.busy}>{s.ibanLast4 ? t('apply.changeAccount') : t('common.save')}</Button></div>
        </form>
      )}
      {(v.status === 'pending_send') && <p className="muted">{t('apply.transferQueued', { code: v.code ?? '' })}</p>}
      {v.status === 'sent' && (
        <form onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
          await api.post(`${base}/payout-verification/confirm`, { amount: amount.trim() }); setAmount(''); onChange();
        }); }}>
          <p>{t('apply.transferSent', { code: v.code ?? '' })}</p>
          {v.simulatedAmount && <div className="banner warn">{t('pilot.transferAmount', { amount: v.simulatedAmount })}</div>}
          <Field label={t('apply.amountReceived')} hint={t('apply.attemptsLeft', { n: v.attemptsLeft ?? 0 })}>{(id) => <input id={id} inputMode="decimal" dir="ltr" placeholder="0.37" value={amount} onChange={(e) => setAmount(e.target.value)} required />}</Field>
          <div className="actions"><Button type="submit" busy={act.busy}>{t('common.confirm')}</Button></div>
        </form>
      )}
      {(v.status === 'failed' || v.status === 'expired') && editable && (
        <div className="actions"><Button variant="secondary" busy={act.busy} onClick={() => act.run(async () => { await api.post(`${base}/payout-verification/restart`); onChange(); })}>{t('apply.newTransfer')}</Button></div>
      )}
    </>
  );
}

const DOC_TYPES = ['commercial_register', 'tax_card', 'signatory_national_id', 'bank_statement', 'other'] as const;

function DocumentsStep({ a, editable, onChange }: { a: Application; editable: boolean; onChange: () => void }) {
  const { t, label } = useI18n();
  const api = useApi();
  const act = useAction();
  const [issuedOn, setIssuedOn] = useState('');
  const d = a.steps.documents;
  const upload = (docType: string, file: File | undefined) => act.run(async () => {
    if (!file) return;
    const contentType = contentTypeOf(file);
    if (!contentType) throw new Error(t('apply.fileTypes'));
    if (file.size > MAX_UPLOAD_BYTES) throw new Error(t('apply.fileSize'));
    if (docType === 'commercial_register' && !issuedOn) throw new Error(t('apply.issuedOnNeeded'));
    await api.post(`/smes/${a.smeId}/documents`, {
      docType, fileName: file.name, contentType, dataBase64: await fileToBase64(file), issuedOn: docType === 'commercial_register' ? issuedOn : undefined,
    });
    onChange();
  }, t('apply.uploaded'));
  return (
    <>
      <ErrorBanner error={act.error} />
      <Notice text={act.notice} />
      {d.commercialRegisterExpired && <div className="banner warn">{t('apply.crExpired')}</div>}
      <p className="muted">{t('apply.docsExplain')}</p>
      <div className="table-wrap"><table>
        <thead><tr><th>{t('apply.docType')}</th><th>{t('apply.files')}</th>{editable && <th>{t('apply.upload')}</th>}</tr></thead>
        <tbody>
          {DOC_TYPES.map((type) => {
            const files = d.files.filter((f) => f.docType === type);
            return (
              <tr key={type}>
                <td>{label(`doc_${type}`)}{d.missing.includes(type) && <small className="bad"> · {t('apply.required')}</small>}</td>
                <td>{files.length ? files.map((f) => <div key={f.id}>{f.fileName} <small className="muted"><DateText iso={f.uploadedAt} />{f.issuedOn ? ` · ${t('apply.issued')} ${f.issuedOn}` : ''}</small></div>) : <span className="muted">—</span>}</td>
                {editable && (
                  <td>
                    {type === 'commercial_register' && (
                      <Field label={t('apply.issuedOn')}>{(id) => <input id={id} type="date" dir="ltr" value={issuedOn} onChange={(e) => setIssuedOn(e.target.value)} />}</Field>
                    )}
                    <input type="file" aria-label={`${t('apply.upload')}: ${label(`doc_${type}`)}`} accept={type === 'bank_statement' ? '.pdf,.jpg,.jpeg,.png,.csv' : '.pdf,.jpg,.jpeg,.png'}
                      disabled={act.busy} onChange={(e) => { void upload(type, e.target.files?.[0]); e.target.value = ''; }} />
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table></div>
    </>
  );
}

interface OwnerForm { fullName: string; nationality: string; idType: 'national_id' | 'passport'; idNumber: string; dateOfBirth: string; sharePercent: string; roles: string[]; pep: boolean }
const blankOwner = (): OwnerForm => ({ fullName: '', nationality: 'EG', idType: 'national_id', idNumber: '', dateOfBirth: '', sharePercent: '', roles: ['shareholder'], pep: false });
const ROLES = ['shareholder', 'director', 'manager', 'signatory'] as const;

/** Egyptian national IDs carry the date of birth: century digit (2 = 1900s, 3 = 2000s), then YYMMDD. */
export function dobFromNationalId(id: string): string | undefined {
  const m = /^([23])(\d{2})(\d{2})(\d{2})\d{7}$/.exec(id.trim());
  if (!m) return undefined;
  return `${m[1] === '2' ? '19' : '20'}${m[2]}-${m[3]}-${m[4]}`;
}

function OwnersStep({ a, editable, onChange }: { a: Application; editable: boolean; onChange: () => void }) {
  const { t, label } = useI18n();
  const api = useApi();
  const act = useAction();
  const o = a.steps.owners;
  const [editing, setEditing] = useState(false);
  const [rows, setRows] = useState<OwnerForm[]>([blankOwner()]);
  const update = (i: number, patch: Partial<OwnerForm>) => setRows(rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  const total = rows.reduce((s, r) => s + (Number(r.sharePercent) || 0), 0);
  return (
    <>
      <ErrorBanner error={act.error} />
      <p className="muted">{t('apply.ownersExplain')}</p>
      {!editing && (
        <>
          {o.people.length ? (
            <div className="table-wrap"><table>
              <thead><tr><th>{t('apply.ownerName')}</th><th>{t('apply.idNumber')}</th><th>{t('apply.share')}</th><th>{t('apply.roles')}</th></tr></thead>
              <tbody>{o.people.map((p: AppOwner) => (
                <tr key={p.id}><td>{p.fullName}{p.pep ? ` · ${t('apply.pep')}` : ''}</td><td dir="ltr">••••{p.idLast4}</td><td className="num">{p.sharePercent}%</td><td>{p.roles.map((r) => label(`role_${r}`)).join(', ')}</td></tr>
              ))}</tbody>
            </table></div>
          ) : <p className="muted">{t('common.empty')}</p>}
          {o.people.length > 0 && <p className="muted">{t('apply.totalShare', { n: o.totalSharePercent })}</p>}
          {editable && <div className="actions"><Button variant="secondary" onClick={() => { setRows([blankOwner()]); setEditing(true); }}>{o.people.length ? t('apply.editOwners') : t('apply.addOwners')}</Button></div>}
        </>
      )}
      {editing && (
        <form onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
          await api.put(`/smes/${a.smeId}/owners`, { owners: rows.map((r) => ({ ...r, fullName: r.fullName.trim(), idNumber: r.idNumber.trim(), nationality: r.nationality.trim().toUpperCase(), sharePercent: Number(r.sharePercent) })) });
          setEditing(false); onChange();
        }); }}>
          {o.people.length > 0 && <p className="muted">{t('apply.reenter')}</p>}
          {rows.map((r, i) => (
            <div key={i} className="owner-row">
              <div className="grid2">
                <Field label={t('apply.ownerName')}>{(id) => <input id={id} value={r.fullName} onChange={(e) => update(i, { fullName: e.target.value })} required minLength={3} />}</Field>
                <Field label={t('apply.nationality')} hint={t('apply.nationalityHint')}>{(id) => <input id={id} dir="ltr" maxLength={2} value={r.nationality} onChange={(e) => update(i, { nationality: e.target.value })} required />}</Field>
                <Field label={t('apply.idType')}>{(id) => (
                  <select id={id} value={r.idType} onChange={(e) => update(i, { idType: e.target.value as OwnerForm['idType'] })}>
                    <option value="national_id">{t('apply.nationalId')}</option><option value="passport">{t('apply.passport')}</option>
                  </select>
                )}</Field>
                <Field label={t('apply.idNumber')}>{(id) => <input id={id} dir="ltr" value={r.idNumber} required minLength={6}
                  onChange={(e) => { const v = e.target.value; const dob = r.idType === 'national_id' ? dobFromNationalId(v) : undefined; update(i, { idNumber: v, ...(dob ? { dateOfBirth: dob } : {}) }); }} />}</Field>
                <Field label={t('apply.dob')}>{(id) => <input id={id} type="date" dir="ltr" value={r.dateOfBirth} onChange={(e) => update(i, { dateOfBirth: e.target.value })} required />}</Field>
                <Field label={t('apply.share')}>{(id) => <input id={id} type="number" min={0} max={100} step="0.01" dir="ltr" value={r.sharePercent} onChange={(e) => update(i, { sharePercent: e.target.value })} required />}</Field>
              </div>
              <div className="checks">
                {ROLES.map((role) => (
                  <label key={role}><input type="checkbox" checked={r.roles.includes(role)}
                    onChange={(e) => update(i, { roles: e.target.checked ? [...r.roles, role] : r.roles.filter((x) => x !== role) })} /> {label(`role_${role}`)}</label>
                ))}
                <label><input type="checkbox" checked={r.pep} onChange={(e) => update(i, { pep: e.target.checked })} /> {t('apply.pepQuestion')}</label>
              </div>
              {rows.length > 1 && <div className="actions"><Button variant="ghost" onClick={() => setRows(rows.filter((_, k) => k !== i))}>{t('common.remove')}</Button></div>}
            </div>
          ))}
          <p className={total === 100 ? 'muted' : 'bad'}>{t('apply.totalShare', { n: total })}</p>
          <div className="actions">
            <Button variant="ghost" onClick={() => setRows([...rows, blankOwner()])}>{t('apply.addPerson')}</Button>
            <Button type="submit" busy={act.busy}>{t('common.save')}</Button>
            <Button variant="ghost" onClick={() => setEditing(false)}>{t('common.cancel')}</Button>
          </div>
        </form>
      )}
    </>
  );
}

function IdentityStep({ a, editable, onChange }: { a: Application; editable: boolean; onChange: () => void }) {
  const { t, label } = useI18n();
  const api = useApi();
  const act = useAction();
  const { me } = useMe();
  const [nationalId, setNationalId] = useState('');
  const [fullName, setFullName] = useState(me.username ?? '');
  const [files, setFiles] = useState<{ front?: File; back?: File; selfie?: File }>({});
  const s = a.steps.identity;
  const pick = (k: 'front' | 'back' | 'selfie') => (e: React.ChangeEvent<HTMLInputElement>) => setFiles({ ...files, [k]: e.target.files?.[0] });
  return (
    <>
      <ErrorBanner error={act.error} />
      {s.latest && <p>{t('apply.identityLatest')}: <Badge code={s.latest.status} /> {s.latest.reason && <span className="bad">{s.latest.reason}</span>}</p>}
      {editable && !s.done && (
        <form onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
          const jpg = async (f?: File) => {
            if (!f) throw new Error(t('apply.photosNeeded'));
            if (contentTypeOf(f) !== 'image/jpeg') throw new Error(t('apply.jpegOnly'));
            if (f.size > MAX_UPLOAD_BYTES) throw new Error(t('apply.fileSize'));
            return fileToBase64(f);
          };
          await api.post(`/smes/${a.smeId}/identity`, {
            nationalId: nationalId.trim(), fullName: fullName.trim(),
            frontJpegBase64: await jpg(files.front), backJpegBase64: await jpg(files.back), selfieJpegBase64: await jpg(files.selfie),
          });
          onChange();
        }); }}>
          <p className="muted">{t('apply.identityExplain')}</p>
          <div className="grid2">
            <Field label={t('apply.nationalId')}>{(id) => <input id={id} inputMode="numeric" dir="ltr" pattern="\d{14}" value={nationalId} onChange={(e) => setNationalId(e.target.value)} required />}</Field>
            <Field label={t('apply.fullNameOnId')}>{(id) => <input id={id} value={fullName} onChange={(e) => setFullName(e.target.value)} required minLength={3} />}</Field>
            <Field label={t('apply.idFront')}>{(id) => <input id={id} type="file" accept=".jpg,.jpeg,image/jpeg" capture="environment" onChange={pick('front')} required />}</Field>
            <Field label={t('apply.idBack')}>{(id) => <input id={id} type="file" accept=".jpg,.jpeg,image/jpeg" capture="environment" onChange={pick('back')} required />}</Field>
            <Field label={t('apply.selfie')} hint={t('apply.selfieHint')}>{(id) => <input id={id} type="file" accept=".jpg,.jpeg,image/jpeg" capture="user" onChange={pick('selfie')} required />}</Field>
          </div>
          <div className="actions"><Button type="submit" busy={act.busy}>{t('apply.verify')}</Button></div>
        </form>
      )}
      {s.done && <p>{label('verified')}</p>}
    </>
  );
}
