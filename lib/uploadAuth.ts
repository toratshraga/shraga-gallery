import { createHmac, createHash, timingSafeEqual } from 'crypto';

export const COOKIE = 'yts_upload';
export const MAX_AGE = 60 * 60 * 24 * 180; // stay signed in for about 6 months

// One secret to manage: changing UPLOAD_PASSCODE in Vercel signs every device out.
function passcode() {
  const p = process.env.UPLOAD_PASSCODE || '';
  return p.length >= 8 ? p : null;
}

const same = (a: string, b: string) =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

const sign = (expires: string, key: string) =>
  createHmac('sha256', key).update(`upload:${expires}`).digest('hex');

export const isConfigured = () => passcode() !== null;

export function checkPasscode(input: unknown) {
  const p = passcode();
  return p !== null && typeof input === 'string' && same(input.trim(), p);
}

export function makeToken() {
  const expires = String(Date.now() + MAX_AGE * 1000);
  return `${expires}.${sign(expires, passcode()!)}`;
}

export function isValidToken(token?: string) {
  const p = passcode();
  if (!p || !token) return false;
  const [expires, sig] = token.split('.');
  return !!sig && Number(expires) > Date.now() && same(sig, sign(expires, p));
}
