// Content-Security-Policy for every response. Google sign-in needs the Firebase SDK
// (www.gstatic.com), Google's auth endpoints, and the project's auth domain as a frame.
export function buildCsp(nonce, firebaseAuthOrigin = '') {
  const authFrame = firebaseAuthOrigin ? ` ${firebaseAuthOrigin}` : '';
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' https://www.gstatic.com https://apis.google.com https://js.stripe.com`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://lh3.googleusercontent.com https://images.unsplash.com",
    "connect-src 'self' https://api.stripe.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com https://apis.google.com",
    `frame-src https://js.stripe.com https://hooks.stripe.com https://accounts.google.com https://apis.google.com${authFrame}`,
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

// Inline <script> tags only run under this CSP if they carry the request's nonce.
export function withScriptNonce(html, nonce) {
  return html.replace(/<script(?![^>]*\bnonce=)(?=[\s>])/g, `<script nonce="${nonce}"`);
}
