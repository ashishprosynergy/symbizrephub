import { useEffect, useRef, useState } from 'react';
import { api, ApiError, session } from './api';
import { captchaConfig, renderBox, scoreToken, type CaptchaConfig } from './captcha';
import { Logo } from './ui';

interface LoginAnswer { token?: string; device?: string; twoStep?: boolean; challenge?: string; sentTo?: string }

/** One sign-in for every workspace: the same account and password as Rep Hub. */
export function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [step, setStep] = useState<'password' | 'code'>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [trust, setTrust] = useState(true);
  const [challenge, setChallenge] = useState('');
  const [sentTo, setSentTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [captcha, setCaptcha] = useState<CaptchaConfig>({ siteKey: null, type: 'v3' });
  const boxEl = useRef<HTMLDivElement>(null);
  const box = useRef<{ token(): string; reset(): void } | null>(null);

  useEffect(() => { captchaConfig().then(setCaptcha); }, []);
  useEffect(() => {
    if (captcha.siteKey && captcha.type === 'v2' && boxEl.current && !box.current) {
      renderBox(boxEl.current, captcha.siteKey).then(b => { box.current = b; }).catch(() => {});
    }
  }, [captcha]);

  const finish = (out: LoginAnswer) => {
    if (out.device) session.device = out.device;
    session.token = out.token || null;
    onSignedIn();
  };

  async function submitPassword(e: React.FormEvent) {
    e.preventDefault();
    setError(''); setBusy(true);
    try {
      let token = '';
      if (captcha.siteKey) token = captcha.type === 'v2' ? (box.current?.token() || '') : await scoreToken(captcha.siteKey);
      const out = await api<LoginAnswer>('/auth/login', { method: 'POST', json: { email, password, device: session.device, captcha: token } });
      if (out.twoStep) { setChallenge(out.challenge || ''); setSentTo(out.sentTo || ''); setStep('code'); return; }
      finish(out);
    } catch (err) {
      const e2 = err as ApiError;
      if (e2.body?.needsVerification) setError('Your email address is not confirmed yet. Open Rep Hub and enter the code we emailed you.');
      else setError(e2.message || 'Could not sign in');
      box.current?.reset();
    } finally { setBusy(false); }
  }

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    setError(''); setBusy(true);
    try {
      finish(await api<LoginAnswer>('/auth/login/code', { method: 'POST', json: { challenge, code, trust } }));
    } catch (err) {
      const e2 = err as ApiError;
      setError(e2.message);
      if (e2.body?.restart) { setStep('password'); setCode(''); }
    } finally { setBusy(false); }
  }

  async function resend() {
    setError(''); setNote('');
    try { const out = await api<{ sentTo: string }>('/auth/login/resend', { method: 'POST', json: { challenge } }); setNote(`A new code is on its way to ${out.sentTo}.`); }
    catch (err) { setError((err as Error).message); }
  }

  return (
    <div className="signin">
      <div className="signin-card">
        <Logo />
        {step === 'password' ? (
          <form onSubmit={submitPassword}>
            <h1>Sign in</h1>
            <p className="muted">One account for every Symbiz workspace. Use the email and password you use for Rep Hub.</p>
            <label>Email<input type="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} required autoFocus /></label>
            <label>Password<input type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required /></label>
            {captcha.siteKey && captcha.type === 'v2' && <div ref={boxEl} className="captcha" />}
            {error && <div className="alert" role="alert">{error}</div>}
            <button className="btn primary wide" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
            <p className="small"><a href="/">Forgotten your password?</a> Reset it in Rep Hub, then come back here.</p>
            {captcha.siteKey && captcha.type === 'v3' && <p className="tiny muted">Protected by Google reCAPTCHA.</p>}
          </form>
        ) : (
          <form onSubmit={submitCode}>
            <h1>Check your email</h1>
            <p className="muted">We sent a six-digit code to <strong>{sentTo}</strong>.</p>
            <label>Code<input inputMode="numeric" autoComplete="one-time-code" maxLength={7} value={code} onChange={e => setCode(e.target.value)} required autoFocus /></label>
            <label className="check"><input type="checkbox" checked={trust} onChange={e => setTrust(e.target.checked)} /> Don't ask again on this device for 30 days</label>
            {error && <div className="alert" role="alert">{error}</div>}
            {note && <div className="note">{note}</div>}
            <button className="btn primary wide" disabled={busy}>{busy ? 'Checking…' : 'Continue'}</button>
            <p className="small"><button type="button" className="linkish" onClick={resend}>Send a new code</button> · <button type="button" className="linkish" onClick={() => { setStep('password'); setError(''); }}>Start again</button></p>
          </form>
        )}
      </div>
    </div>
  );
}
