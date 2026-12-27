import { NextRequest, NextResponse } from 'next/server';
import { COOKIE, MAX_AGE, checkPasscode, isConfigured, isValidToken, makeToken } from '@/lib/uploadAuth';

export async function GET(req: NextRequest) {
  return NextResponse.json({ signedIn: isValidToken(req.cookies.get(COOKIE)?.value) });
}

export async function POST(req: NextRequest) {
  if (!isConfigured()) {
    return NextResponse.json({ error: 'Uploads are not set up yet: UPLOAD_PASSCODE is missing or under 8 characters.' }, { status: 503 });
  }
  const body = await req.json().catch(() => null);
  if (!checkPasscode(body?.passcode)) {
    await new Promise((r) => setTimeout(r, 1500)); // slows down guessing
    return NextResponse.json({ error: 'That passcode is not right.' }, { status: 401 });
  }
  const res = NextResponse.json({ signedIn: true });
  res.cookies.set(COOKIE, makeToken(), {
    httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: MAX_AGE,
  });
  return res;
}
