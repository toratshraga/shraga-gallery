const LIMIT = 14.5 * 1024 * 1024;

export const looksLikePhoto = (f: File) =>
  !f.name.startsWith('.') && (f.type.startsWith('image/') || /\.(jpe?g|png|heic|heif|webp)$/i.test(f.name));

async function toJpeg(blob: Blob, maxSide: number) {
  const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  const out = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/jpeg', 0.92));
  if (!out) throw new Error('Could not convert this photo.');
  return out;
}

// Face matching only reads JPEG and PNG up to 15 MB. Photos that already fit are sent untouched.
export async function preparePhoto(file: File) {
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const text = String.fromCharCode(...head);
  const real = head[0] === 0xff && head[1] === 0xd8 ? 'image/jpeg' : text.slice(1, 4) === 'PNG' ? 'image/png'
    : text.slice(4, 8) === 'ftyp' ? 'image/heic' : '';
  let blob: Blob = file;
  let type = real;
  if (real === 'image/heic') {
    const { heicTo } = await import('heic-to');
    blob = await heicTo({ blob: file, type: 'image/jpeg', quality: 0.92 });
    type = 'image/jpeg';
  } else if (!real) {
    blob = await toJpeg(file, 6000);
    type = 'image/jpeg';
  }
  if (blob.size > LIMIT) {
    blob = await toJpeg(blob, 5000);
    type = 'image/jpeg';
  }
  const bytes = await blob.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hash = Array.from(digest.slice(0, 6), (b) => b.toString(16).padStart(2, '0')).join('');
  return { body: new Blob([bytes], { type }), type, hash };
}
