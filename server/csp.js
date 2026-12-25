// Content-Security-Policy for every response. Google sign-in needs the Firebase SDK
// (www.gstatic.com), Google's auth endpoints, and the project's auth domain as a frame.
// Optional Microsoft Clarity and PostHog domains are added only when configured.
export function buildCsp(nonce, firebaseAuthOrigin = '', opts = {}) {
  const authFrame = firebaseAuthOrigin ? ` ${firebaseAuthOrigin}` : '';
  const scriptExtras = [];
  const imgExtras = [];
  const connectExtras = [];

  if (opts.clarity) {
    scriptExtras.push('https://www.clarity.ms', 'https://scripts.clarity.ms');
    imgExtras.push('https://*.clarity.ms', 'https://c.bing.com');
    connectExtras.push('https://*.clarity.ms', 'https://c.bing.com');
  }
  if (opts.posthogHost) {
    const origins = Array.isArray(opts.posthogOrigins) && opts.posthogOrigins.length
      ? opts.posthogOrigins
      : [opts.posthogHost];
    for (const o of origins) {
      if (o && /^https:\/\//.test(o)) {
        scriptExtras.push(o);
        connectExtras.push(o);
      }
    }
  }

  const extra = (arr) => (arr.length ? ' ' + [...new Set(arr)].join(' ') : '');
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' https://www.gstatic.com https://apis.google.com https://js.stripe.com${extra(scriptExtras)}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    `img-src 'self' data: blob: https://lh3.googleusercontent.com https://images.unsplash.com${extra(imgExtras)}`,
    `connect-src 'self' https://api.stripe.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com https://apis.google.com${extra(connectExtras)}`,
    `frame-src https://js.stripe.com https://hooks.stripe.com https://accounts.google.com https://apis.google.com${authFrame}`,
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

// Inline <script> tags only run under this CSP if they carry the request's nonce.
export function withScriptNonce(html, nonce) {
  return html.replace(/<script(?![^>]*\bnonce=)(?=[\s>])/g, `<script nonce="${nonce}"`);
}
