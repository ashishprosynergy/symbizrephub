import { useEffect, useId, useRef, useState } from 'react';
import { api, ApiError, session, type Me } from './api';
import { captchaConfig, renderBox, scoreToken, type CaptchaConfig } from './captcha';
import { Icon, Logo } from './ui';

interface LoginAnswer { token?: string; device?: string; twoStep?: boolean; challenge?: string; sentTo?: string; sending?: boolean; hub?: Me }

/** One sign-in for every workspace: the same account and password as Rep Hub. */
export function SignIn({ onSignedIn }: { onSignedIn: (me?: Me) => void }) {
  const setupToken = new URLSearchParams(window.location.search).get('setup') || '';
  const [step, setStep] = useState<'password' | 'code' | 'setup' | 'forgot' | 'reset'>(setupToken ? 'setup' : 'password');
  const [setupName, setSetupName] = useState('');
  const [password2, setPassword2] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [trust, setTrust] = useState(true);
  const [challenge, setChallenge] = useState('');
  const [sentTo, setSentTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [captcha, setCaptcha] = useState<CaptchaConfig>({ siteKey: null, type: 'v3' });
  const boxEl = useRef<HTMLDivElement>(null);
  const box = useRef<{ token(): string; reset(): void } | null>(null);

  useEffect(() => { captchaConfig().then(setCaptcha); fetch('/api/auth/warm').catch(() => {}); }, []);
  useEffect(() => {
    if (!setupToken) return;
    api<{ name: string; email: string }>('/auth/check-setup', { method: 'POST', json: { token: setupToken } })
      .then(v => { setSetupName(v.name); setEmail(v.email); })
      .catch(e => setError((e as Error).message));
  }, [setupToken]);

  async function submitSetup(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    if (password.length < 8) return setError('Use at least 8 characters');
    if (password !== password2) return setError('The two passwords are not the same');
    setBusy(true);
    try {
      await api('/auth/set-password', { method: 'POST', json: { token: setupToken, password } });
      window.history.replaceState(null, '', '/hub/');
      setPassword(''); setPassword2(''); setStep('password');
      setNote('Your password is set. Sign in with it now.');
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  // The tick box lives in the sign-in and the reset forms: drawn afresh in each
  useEffect(() => {
    box.current = null;
    const el = boxEl.current;
    if (captcha.siteKey && captcha.type === 'v2' && el && !el.childElementCount) {
      renderBox(el, captcha.siteKey).then(b => { if (boxEl.current === el) box.current = b; }).catch(() => {});
    }
  }, [captcha, step]);
  const robotToken = async (): Promise<string> => !captcha.siteKey ? '' : captcha.type === 'v2' ? (box.current?.token() || '') : scoreToken(captcha.siteKey);

  /* Forgotten password, here rather than in Rep Hub (Ashish, 23 Dec):
     email → a six-digit code by email → the code and a new password */
  async function submitForgot(e: React.FormEvent) {
    e.preventDefault();
    setError(''); setNote(''); setBusy(true);
    try {
      const captchaTok = await robotToken();
      await api('/auth/forgot', { method: 'POST', json: { email, captcha: captchaTok } });
      setCode(''); setPassword(''); setPassword2(''); setStep('reset');
      setNote(`If ${email} has an account, a six-digit code is on its way. It works for 15 minutes.`);
    } catch (err) { setError((err as Error).message); box.current?.reset(); } finally { setBusy(false); }
  }
  async function submitReset(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    if (password.length < 8) return setError('Use at least 8 characters');
    if (password !== password2) return setError('The two passwords are not the same');
    setBusy(true);
    try {
      const v = await api<{ token: string }>('/auth/verify-code', { method: 'POST', json: { email, code } });
      await api('/auth/set-password', { method: 'POST', json: { token: v.token, password } });
      setPassword(''); setPassword2(''); setCode(''); setStep('password');
      setNote('Your new password is set. Sign in with it now.');
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  const toForgot = () => { setError(''); setNote(''); setPassword(''); setStep('forgot'); };
  const toSignIn = () => { setError(''); setNote(''); setPassword(''); setPassword2(''); setStep('password'); };

  const finish = (out: LoginAnswer) => {
    if (out.device) session.device = out.device;
    session.token = out.token || null;
    onSignedIn(out.hub);
  };

  async function submitPassword(e: React.FormEvent) {
    e.preventDefault();
    setError(''); setBusy(true);
    try {
      const token = await robotToken();
      const out = await api<LoginAnswer>('/auth/login', { method: 'POST', json: { email, password, device: session.device, captcha: token, hub: true, sendLater: true } });
      if (out.twoStep) { setNote(''); setCode(''); setChallenge(out.challenge || ''); setSentTo(out.sentTo || ''); setStep('code'); if (out.sending) sendFirstCode(out.challenge || ''); return; }
      finish(out);
    } catch (err) {
      const e2 = err as ApiError;
      if (e2.body?.needsVerification) setError('Your email address is not confirmed yet. Open Rep Hub and enter the code we emailed you.');
      else setError(e2.message || 'Could not sign in');
      box.current?.reset();
    } finally { setBusy(false); }
  }

  // The code screen opens at once; the email goes out meanwhile (Gmail takes a few seconds)
  async function sendFirstCode(ch: string) {
    setSending(true);
    try { await api('/auth/login/resend', { method: 'POST', json: { challenge: ch } }); }
    catch (err) { setError((err as Error).message); } finally { setSending(false); }
  }

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    setError(''); setBusy(true);
    try {
      finish(await api<LoginAnswer>('/auth/login/code', { method: 'POST', json: { challenge, code, trust, hub: true } }));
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
      <aside className="signin-side">
        <svg className="signin-rings" viewBox="0 0 400 400" aria-hidden="true"><circle cx="200" cy="200" r="190" /><circle cx="200" cy="200" r="140" /><circle cx="200" cy="200" r="90" /><circle cx="200" cy="200" r="40" /></svg>
        <div className="signin-side-top"><Logo /></div>
        <div className="signin-side-body">
          <h2>Every Symbiz department, one place to work.</h2>
          <ul>
            {['Sales, Member Support and Leadership, each with its own team', 'The weekly L10, scorecard, rocks and issues, run together',
              'The same sign-in as Rep Hub'].map(t => <li key={t}><Icon name="check" size={18} /><span>{t}</span></li>)}
          </ul>
        </div>
        <div className="signin-side-foot">Secure sign-in · Managed by <a className="ps-link" href="https://www.prosynergybookkeeping.com" target="_blank" rel="noopener noreferrer">Prosynergy Bookkeeping</a></div>
      </aside>
      <div className="signin-main">
      <div className="signin-card">
        <div className="signin-card-logo"><Logo /></div>
        {step === 'setup' ? (
          <form onSubmit={submitSetup}>
            <h1>{setupName ? `Welcome, ${setupName.split(' ')[0]}` : 'Choose your password'}</h1>
            <p className="muted">Choose a password for Symbiz Hub{email && <>. You will sign in as <strong>{email}</strong></>}.</p>
            <PasswordBox label="Password" autoComplete="new-password" value={password} onChange={setPassword} required minLength={8} autoFocus />
            <PasswordBox label="Type it again" autoComplete="new-password" value={password2} onChange={setPassword2} required />
            {error && <div className="alert" role="alert">{error}</div>}
            <button className="btn primary wide" disabled={busy}>{busy ? 'Saving…' : 'Set my password'}</button>
            <p className="tiny muted">At least 8 characters.</p>
          </form>
        ) : step === 'forgot' ? (
          <form onSubmit={submitForgot}>
            <h1>Reset your password</h1>
            <p className="muted">Enter the email you sign in with. We will email you a six-digit code to set a new password. It is the same password for Rep Hub.</p>
            <label>Email<input type="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} required autoFocus /></label>
            {captcha.siteKey && captcha.type === 'v2' && <div ref={boxEl} className="captcha" />}
            {error && <div className="alert" role="alert">{error}</div>}
            <button className="btn primary wide" disabled={busy}>{busy ? 'Sending…' : 'Email me a code'}</button>
            <p className="small"><button type="button" className="linkish" onClick={toSignIn}>Back to sign in</button></p>
          </form>
        ) : step === 'reset' ? (
          <form onSubmit={submitReset}>
            <h1>Choose a new password</h1>
            {note && <div className="note">{note}</div>}
            <label>Code from the email<input inputMode="numeric" autoComplete="one-time-code" maxLength={7} value={code} onChange={e => setCode(e.target.value)} required autoFocus /></label>
            <PasswordBox label="New password" autoComplete="new-password" value={password} onChange={setPassword} required minLength={8} />
            <PasswordBox label="Type it again" autoComplete="new-password" value={password2} onChange={setPassword2} required />
            {error && <div className="alert" role="alert">{error}</div>}
            <button className="btn primary wide" disabled={busy}>{busy ? 'Saving…' : 'Set my new password'}</button>
            <p className="small"><button type="button" className="linkish" onClick={() => { setError(''); setStep('forgot'); }}>Send a new code</button> · <button type="button" className="linkish" onClick={toSignIn}>Back to sign in</button></p>
            <p className="tiny muted">At least 8 characters. Afterwards, other devices ask for an email code again when you sign in.</p>
          </form>
        ) : step === 'password' ? (
          <form onSubmit={submitPassword}>
            <h1>Sign in</h1>
            <p className="muted">One account for every Symbiz workspace. If you use Rep Hub, it is the same email and password.</p>
            <label>Email<input type="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} required autoFocus /></label>
            <PasswordBox label="Password" autoComplete="current-password" value={password} onChange={setPassword} required />
            {captcha.siteKey && captcha.type === 'v2' && <div ref={boxEl} className="captcha" />}
            {error && <div className="alert" role="alert">{error}</div>}
            {note && <div className="note">{note}</div>}
            <button className="btn primary wide" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
            <p className="small"><button type="button" className="linkish" onClick={toForgot}>Forgotten your password?</button></p>
            {captcha.siteKey && captcha.type === 'v3' && <p className="tiny muted">Protected by Google reCAPTCHA.</p>}
          </form>
        ) : (
          <form onSubmit={submitCode}>
            <h1>Check your email</h1>
            <p className="muted" role="status">{sending ? 'Sending a six-digit code to ' : 'Look for the six-digit code sent to '}<strong>{sentTo}</strong>{sending ? '…' : '.'}</p>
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
    </div>
  );
}

/** A password box with a button to show what was typed */
function PasswordBox({ label, onChange, ...rest }: { label: string; onChange: (v: string) => void; value: string; autoComplete: string; required?: boolean; minLength?: number; autoFocus?: boolean }) {
  const [shown, setShown] = useState(false);
  const id = useId();
  return (
    <div className="pw-field"><label htmlFor={id}>{label}</label>
      <span className="pw-box"><input id={id} type={shown ? 'text' : 'password'} autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={e => onChange(e.target.value)} {...rest} />
        <button type="button" className="pw-eye" aria-label={shown ? 'Hide password' : 'Show password'} aria-pressed={shown} onClick={() => setShown(s => !s)}><Icon name={shown ? 'eyeoff' : 'eye'} size={20} /></button></span>
    </div>
  );
}
