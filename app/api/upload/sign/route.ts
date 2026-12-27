import { NextRequest, NextResponse } from 'next/server';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { awsCredentialsProvider } from '@vercel/oidc-aws-credentials-provider';
import { COOKIE, isValidToken } from '@/lib/uploadAuth';
import { cleanEventName } from '@/lib/eventName';

const BUCKET = 'yeshiva-photos';
const REGION = 'eu-west-2';
const MAX_BYTES = 15 * 1024 * 1024; // Rekognition's limit for a photo in S3
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png' };

// On Vercel the site borrows a short-lived AWS role, so no AWS keys are stored.
const roleArn = process.env.UPLOAD_ROLE_ARN;
const s3 = new S3Client({
  region: REGION,
  requestChecksumCalculation: 'WHEN_REQUIRED',
  ...(roleArn ? { credentials: awsCredentialsProvider({ roleArn }) } : {}),
});

export async function POST(req: NextRequest) {
  if (!isValidToken(req.cookies.get(COOKIE)?.value)) {
    return NextResponse.json({ error: 'Please sign in again.' }, { status: 401 });
  }
  const { event, name, type, size, hash } = (await req.json().catch(() => null)) ?? {};
  const eventName = cleanEventName(event);
  const ext = typeof type === 'string' ? EXT[type] : undefined;
  if (!eventName || !ext || typeof name !== 'string' || !/^[0-9a-f]{12}$/.test(hash) ||
      !Number.isInteger(size) || size <= 0 || size > MAX_BYTES) {
    return NextResponse.json({ error: 'This photo cannot be uploaded.' }, { status: 400 });
  }
  const base = name.replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 60) || 'photo';
  // The hash comes from the photo itself: different photos never collide, the same photo is never doubled.
  const key = `events/${eventName}/${base}-${hash}.${ext}`;
  try {
    const url = await getSignedUrl(
      s3,
      new PutObjectCommand({ Bucket: BUCKET, Key: key, ContentType: type, ContentLength: size, IfNoneMatch: '*' }),
      { expiresIn: 900, signableHeaders: new Set(['host', 'content-type', 'content-length', 'if-none-match']),
        unhoistableHeaders: new Set(['if-none-match']) },
    );
    return NextResponse.json({ url });
  } catch (e) {
    console.error('Could not sign upload', e);
    return NextResponse.json({ error: 'The site could not connect to photo storage.' }, { status: 502 });
  }
}
