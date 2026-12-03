/* Google reCAPTCHA on the sign-in form, the same keys Rep Hub uses. Nothing
   is shown until the owner has added keys in Rep Hub. */
declare global {
  interface Window {
    grecaptcha?: {
      ready(cb: () => void): void;
      execute(key: string, opts: { action: string }): Promise<string>;
      render(el: HTMLElement, opts: { sitekey: string }): number;
      getResponse(id?: number): string;
      reset(id?: number): void;
    };
  }
}

export interface CaptchaConfig { siteKey: string | null; type: 'v2' | 'v3' }

let loading: Promise<void> | null = null;
function load(src: string) {
  if (loading) return loading;
  loading = new Promise((ok, no) => {
    const s = document.createElement('script');
    s.src = src; s.async = true; s.onload = () => ok(); s.onerror = () => { loading = null; no(new Error('reCAPTCHA did not load')); };
    document.head.appendChild(s);
  });
  return loading;
}

export async function captchaConfig(): Promise<CaptchaConfig> {
  try {
    const r = await fetch('/api/auth/captcha');
    const v = r.ok ? await r.json() : {};
    return { siteKey: v.siteKey || null, type: v.type === 'v2' ? 'v2' : 'v3' };
  } catch { return { siteKey: null, type: 'v3' }; }
}

/** v2: draw the tick box into el. Returns a getter for its answer. */
export async function renderBox(el: HTMLElement, key: string) {
  await load('https://www.google.com/recaptcha/api.js?render=explicit');
  await new Promise<void>(ok => window.grecaptcha!.ready(ok));
  const id = window.grecaptcha!.render(el, { sitekey: key });
  return { token: () => window.grecaptcha!.getResponse(id), reset: () => window.grecaptcha!.reset(id) };
}

/** v3: an invisible score check. Gives up after 2.5 s (ad blockers stop Google). */
export async function scoreToken(key: string): Promise<string> {
  const work = (async () => {
    await load(`https://www.google.com/recaptcha/api.js?render=${encodeURIComponent(key)}`);
    await new Promise<void>(ok => window.grecaptcha!.ready(ok));
    return window.grecaptcha!.execute(key, { action: 'login' });
  })();
  const timeout = new Promise<string>(ok => setTimeout(() => ok(''), 2500));
  return Promise.race([work.catch(() => ''), timeout]);
}
