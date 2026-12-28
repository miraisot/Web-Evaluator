// Which files may go into a project's asset library. The storage bucket
// enforces the same list and size (migration_3_limits_grading_queue_versions.sql);
// checking here first gives a clear message.

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024

export const UPLOAD_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  svg: 'image/svg+xml', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4', webm: 'video/webm',
  css: 'text/css', js: 'text/javascript', json: 'application/json', txt: 'text/plain', csv: 'text/csv', md: 'text/markdown', pdf: 'application/pdf',
}

// How these files start. A program renamed to photo.png does not.
const STARTS: Record<string, string[]> = {
  'image/png': ['\x89PNG'], 'image/jpeg': ['\xff\xd8\xff'], 'image/gif': ['GIF8'], 'image/webp': ['RIFF'], 'application/pdf': ['%PDF'],
}

/** The type to store the file as, or why it can't be uploaded. */
export async function checkUpload(file: File, imagesOnly = false): Promise<{ type: string } | { error: string }> {
  const type = UPLOAD_TYPES[file.name.split('.').pop()?.toLowerCase() ?? '']
  if (!type || (imagesOnly && !type.startsWith('image/'))) {
    return { error: imagesOnly ? 'choose an image (PNG, JPG, WebP, GIF or SVG).'
      : `this file type is not allowed. Allowed: ${Object.keys(UPLOAD_TYPES).join(', ')}.` }
  }
  if (file.size === 0) return { error: 'the file is empty.' }
  if (file.size > MAX_UPLOAD_BYTES) return { error: `it is ${(file.size / 1048576).toFixed(1)} MB; the limit is ${MAX_UPLOAD_BYTES / 1048576} MB.` }
  if (STARTS[type]) {
    const first = String.fromCharCode(...new Uint8Array(await file.slice(0, 8).arrayBuffer()))
    if (!STARTS[type].some(s => first.startsWith(s))) return { error: 'its content does not match its name. Export it again from an image or PDF program.' }
  }
  return { type }
}
