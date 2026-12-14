// Original certificate files (Stage 4): what may be stored, and how it is named.
//
// The type of a file is decided by its first bytes ("magic bytes"), never by
// the name or the type the client declares: a client can label anything as
// image/png. The declared type must still agree with the content (a "PDF"
// that is really an image, or the reverse, is refused). Only the formats the
// apps accept are stored: PDF, PNG, JPEG and WebP. Everything else — SVG, HTML,
// GIF, HEIC, archives, executables — is refused.

export const ORIGINAL_MAX_BYTES = 15 * 1024 * 1024; // same limit the apps show (15 MB)

export const ORIGINAL_TYPES = {
  pdf: { mime: 'application/pdf', ext: 'pdf', family: 'pdf' },
  png: { mime: 'image/png', ext: 'png', family: 'image' },
  jpeg: { mime: 'image/jpeg', ext: 'jpg', family: 'image' },
  webp: { mime: 'image/webp', ext: 'webp', family: 'image' }
};

const DECLARED_FAMILIES = {
  'application/pdf': 'pdf',
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/jpg': 'image',
  'image/pjpeg': 'image',
  'image/webp': 'image'
};

/** The file's real type from its first bytes, or null. */
export function detectFileType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer.toString('latin1', 0, 5) === '%PDF-') return ORIGINAL_TYPES.pdf;
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return ORIGINAL_TYPES.png;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return ORIGINAL_TYPES.jpeg;
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return ORIGINAL_TYPES.webp;
  return null;
}

function normaliseMime(value) {
  return String(value || '').split(';')[0].trim().toLowerCase();
}

/**
 * A file name that is safe to store, show and send back in a header: no
 * directories, no control or reserved characters, at most 100 characters, and
 * the extension of the file's real type.
 */
export function safeFileName(name, ext) {
  let base = String(name || '').split(/[\\/]/).pop() || '';
  base = base.normalize('NFKC').replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  base = base.replace(/\.[A-Za-z0-9]{1,5}$/, ''); // the declared extension is replaced by the real one
  base = base
    .replace(/[^\p{L}\p{N} ._()-]/gu, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.\s_-]+/, '')
    .replace(/\s+/g, ' ')
    .replace(/_{2,}/g, '_')
    .slice(0, 100)
    .trim();
  return `${base || 'certificate'}.${ext}`;
}

/** Content-Disposition for a stored name (ASCII fallback plus the UTF-8 form). */
export function contentDisposition(fileName) {
  const ascii = String(fileName).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(String(fileName))}`;
}

/**
 * Checks an uploaded certificate before it is analysed or stored.
 * Returns { ok: true, type, declaredMime, fileName } or { ok: false, status, code, error }.
 */
export function validateOriginalUpload({ buffer, declaredMime, fileName }) {
  const fail = (status, code, error) => ({ ok: false, status, code, error });
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) return fail(400, 'EMPTY_FILE', 'The uploaded file is empty or unreadable.');
  if (buffer.length > ORIGINAL_MAX_BYTES) return fail(413, 'FILE_TOO_LARGE', 'That file is larger than 15 MB. Please upload a smaller scan or the original PDF.');
  const type = detectFileType(buffer);
  if (!type) return fail(415, 'UNSUPPORTED_FILE_TYPE', 'Only PDF, PNG, JPG and WebP certificates can be uploaded.');
  const declared = normaliseMime(declaredMime);
  if (declared && declared !== 'application/octet-stream') {
    const family = DECLARED_FAMILIES[declared];
    if (!family) return fail(415, 'UNSUPPORTED_FILE_TYPE', 'Only PDF, PNG, JPG and WebP certificates can be uploaded.');
    // An image labelled with another image type (some phone pickers call every
    // photo "image/jpeg") is stored as what it really is; a PDF/image mix-up is refused.
    if (family !== type.family) return fail(415, 'FILE_TYPE_MISMATCH', 'The file’s contents do not match its type. Please upload the original PDF or image.');
  }
  return { ok: true, type, declaredMime: declared || null, fileName: safeFileName(fileName, type.ext) };
}
