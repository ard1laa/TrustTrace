// HTTP security headers (Helmet) and the Content Security Policy.
//
// The policy allows only what the app actually loads:
//   • its own scripts, styles, images, fonts, service worker and API ('self')
//   • Google Identity Services for Google Sign-In (script, button iframe,
//     its stylesheet and its token endpoint) — the sources Google documents
//   • Google Fonts (Inter, JetBrains Mono), also fetched by the service worker
//   • Google profile pictures (avatars of Google accounts)
//   • data:/blob: images (QR codes, avatars, certificate previews, camera)
// Inline styles stay allowed because the UI libraries set style attributes;
// inline scripts and eval do not.
import helmet from 'helmet';

const isProduction = () => process.env.NODE_ENV === 'production';

export const CSP_DIRECTIVES = {
  defaultSrc: ["'self'"],
  baseUri: ["'self'"],
  objectSrc: ["'none'"],
  frameAncestors: ["'none'"],
  formAction: ["'self'"],
  scriptSrc: ["'self'", 'https://accounts.google.com/gsi/client'],
  scriptSrcAttr: ["'none'"],
  styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://accounts.google.com/gsi/style'],
  fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
  imgSrc: ["'self'", 'data:', 'blob:', 'https://*.googleusercontent.com'],
  // The service worker fetches (and caches) Google Fonts itself, and a
  // worker's fetch() is governed by connect-src.
  connectSrc: ["'self'", 'https://accounts.google.com/gsi/', 'https://fonts.googleapis.com', 'https://fonts.gstatic.com'],
  // blob: — an original certificate PDF, fetched through the authorised API and
  // shown from memory in the browser's PDF viewer (Stage 4).
  frameSrc: ['https://accounts.google.com/gsi/', 'blob:'],
  workerSrc: ["'self'", 'blob:'],
  manifestSrc: ["'self'"],
  mediaSrc: ["'self'", 'blob:']
};

export function securityHeaders() {
  const prod = isProduction();
  const helmetMiddleware = helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: { ...CSP_DIRECTIVES, ...(prod ? { upgradeInsecureRequests: [] } : {}) }
    },
    // Google Sign-In opens a popup that must be able to report back.
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    // Cross-origin resources (Google fonts and avatars) don't send CORP headers.
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-origin' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    xFrameOptions: { action: 'deny' },
    // HSTS only where the site is served over HTTPS (production); local
    // development and LAN device testing use plain HTTP.
    strictTransportSecurity: prod ? { maxAge: 15552000, includeSubDomains: true } : false
  });
  return (req, res, next) => {
    // The camera is used for QR and certificate scanning on this origin only.
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(), payment=(), usb=()');
    helmetMiddleware(req, res, next);
  };
}
