import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { Icon } from './ui';

type Side = 'front' | 'back' | 'selfie';

/**
 * Takes one photo: live camera when the page is on HTTPS (or localhost),
 * otherwise a file upload (which still opens the camera on phones), or a
 * generated sample for presenters. Output is a JPEG data URL, at most 1280 px wide.
 */
export function Capture({ side, value, onChange, sampleName }: { side: Side; value?: string; onChange: (dataUrl?: string) => void; sampleName: string }) {
  const { t } = useI18n();
  const video = useRef<HTMLVideoElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [stream, setStream] = useState<MediaStream>();
  const [msg, setMsg] = useState<string>();
  const [error, setError] = useState<string>();
  const canCamera = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && window.isSecureContext;
  const selfie = side === 'selfie';

  useEffect(() => () => stream?.getTracks().forEach((tr) => tr.stop()), [stream]);
  useEffect(() => { stop(); setError(undefined); setMsg(undefined); /* eslint-disable-next-line */ }, [side]);

  function stop() { stream?.getTracks().forEach((tr) => tr.stop()); setStream(undefined); }

  async function start() {
    setError(undefined);
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: selfie ? 'user' : 'environment', width: { ideal: 1280 } }, audio: false });
      setStream(s);
      requestAnimationFrame(() => { if (video.current) { video.current.srcObject = s; void video.current.play(); } });
    } catch {
      setError(t('cameraDenied'));
    }
  }

  async function snap() {
    const v = video.current;
    if (!v) return;
    if (selfie) { setMsg(t('blink')); await new Promise((r) => setTimeout(r, 1500)); setMsg(undefined); }
    const c = document.createElement('canvas');
    const scale = Math.min(1, 1280 / v.videoWidth);
    c.width = v.videoWidth * scale; c.height = v.videoHeight * scale;
    const ctx = c.getContext('2d')!;
    if (selfie) { ctx.translate(c.width, 0); ctx.scale(-1, 1); }
    ctx.drawImage(v, 0, 0, c.width, c.height);
    onChange(c.toDataURL('image/jpeg', 0.85));
    stop();
  }

  async function upload(f?: File) {
    if (!f) return;
    onChange(await downscale(f));
  }

  return (
    <div className="stack">
      <div className={`viewer${selfie ? ' face' : ''}`}>
        {value ? <img src={value} alt="" />
          : stream ? <><video ref={video} playsInline muted className={selfie ? 'mirror' : ''} /><div className="frame" />{msg && <div className="msg">{msg}</div>}</>
          : <div className="placeholder"><Icon.camera /><span>{t(side === 'front' ? 'idFrontHelp' : side === 'back' ? 'idBackHelp' : 'idSelfieHelp')}</span></div>}
      </div>
      {error && <div className="alertbox warn">{error}</div>}
      {!canCamera && !value && <div className="alertbox info small">{t('cameraUnavailable')}</div>}
      <div className="row">
        {value ? (
          <button type="button" className="btn ghost" onClick={() => onChange(undefined)}>{t('retake')}</button>
        ) : stream ? (
          <>
            <button type="button" className="btn" onClick={snap}>{t('takePhoto')}</button>
            <button type="button" className="btn light" onClick={stop}>{t('cancel')}</button>
          </>
        ) : (
          <>
            {canCamera && <button type="button" className="btn" onClick={start}>{t('useCamera')}</button>}
            <button type="button" className={canCamera ? 'btn ghost' : 'btn'} onClick={() => file.current?.click()}>{t('uploadPhoto')}</button>
            <button type="button" className="btn light" onClick={() => onChange(sample(side, sampleName))}>{t('useSample')}</button>
            <input ref={file} type="file" accept="image/*" capture={selfie ? 'user' : 'environment'} hidden onChange={(e) => upload(e.target.files?.[0])} />
          </>
        )}
      </div>
    </div>
  );
}

async function downscale(f: File): Promise<string> {
  const url = URL.createObjectURL(f);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const scale = Math.min(1, 1280 / img.width);
    const c = document.createElement('canvas');
    c.width = img.width * scale; c.height = img.height * scale;
    c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.85);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** A clearly-marked specimen card or face, drawn locally, for demos without a real ID. */
function sample(side: Side, name: string): string {
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d')!;
  if (side === 'selfie') {
    c.width = 960; c.height = 720;
    const g = ctx.createLinearGradient(0, 0, 0, 720); g.addColorStop(0, '#dfe7f3'); g.addColorStop(1, '#b9c7dc');
    ctx.fillStyle = g; ctx.fillRect(0, 0, 960, 720);
    ctx.fillStyle = '#6b7a94'; ctx.beginPath(); ctx.ellipse(480, 300, 120, 150, 0, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.ellipse(480, 690, 260, 200, 0, Math.PI, 0); ctx.fill();
    stamp(ctx, 960, 720);
  } else {
    c.width = 1012; c.height = 638;
    const g = ctx.createLinearGradient(0, 0, 1012, 638); g.addColorStop(0, '#e9f1e4'); g.addColorStop(1, '#cfe0f0');
    ctx.fillStyle = g; roundRect(ctx, 0, 0, 1012, 638, 36); ctx.fill();
    ctx.fillStyle = '#14213D'; ctx.font = 'bold 34px Arial';
    ctx.textAlign = 'right';
    ctx.fillText('جمهورية مصر العربية', 960, 70);
    ctx.font = '26px Arial'; ctx.fillText('بطاقة تحقيق الشخصية', 960, 112);
    if (side === 'front') {
      ctx.fillStyle = '#8796ad'; roundRect(ctx, 52, 150, 240, 300, 18); ctx.fill();
      ctx.fillStyle = '#14213D'; ctx.font = 'bold 36px Arial'; ctx.fillText(name, 960, 220);
      ctx.font = '28px Arial'; ctx.fillText('القاهرة', 960, 280);
      ctx.font = 'bold 44px monospace'; ctx.textAlign = 'center'; ctx.fillText('2 8 8 0 5 1 5 2 1 0 1 2 4 9', 600, 560);
    } else {
      ctx.textAlign = 'right'; ctx.font = '28px Arial';
      ['المهنة: مدير', 'الحالة: متزوج', 'تاريخ الانتهاء: 2030'].forEach((l, i) => ctx.fillText(l, 960, 210 + i * 56));
      for (let i = 0; i < 90; i++) { ctx.fillStyle = i % 3 ? '#14213D' : '#cfe0f0'; ctx.fillRect(80 + i * 9.5, 470, (i % 4) + 2, 110); }
    }
    stamp(ctx, 1012, 638);
  }
  return c.toDataURL('image/jpeg', 0.85);
}

function stamp(ctx: CanvasRenderingContext2D, w: number, h: number) {
  ctx.save(); ctx.translate(w / 2, h / 2); ctx.rotate(-0.28);
  ctx.fillStyle = 'rgba(200,54,43,.55)'; ctx.font = 'bold 110px Arial'; ctx.textAlign = 'center';
  ctx.fillText('SPECIMEN', 0, 30); ctx.restore();
}
function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
