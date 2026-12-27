import { NextRequest, NextResponse } from 'next/server';
import { S3Client } from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { awsCredentialsProvider } from '@vercel/oidc-aws-credentials-provider';
import { COOKIE, isValidToken } from '@/lib/uploadAuth';
import { cleanEventName } from '@/lib/eventName';

const BUCKET = 'yeshiva-photos';
const REGION = 'eu-west-2';
const MAX_BYTES = 15 * 1024 * 1024; // Rekognition's limit for a photo in S3
const MAX_PHOTOS = 50;
const VALID_FOR = 6 * 60 * 60; // background uploads may wait for a connection
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png' };

interface PhotoInfo { name?: unknown; type?: unknown; size?: unknown; hash?: unknown }

// The bucket is publicly readable, so a plain HEAD shows whether this exact photo is already there.
async function exists(key: string) {
  const url = `https://${BUCKET}.s3.${REGION}.amazonaws.com/${key.split('/').map(encodeURIComponent).join('/')}`;
  try {
    return (await fetch(url, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(5000) })).ok;
  } catch {
    return false;
  }
}

export async function POST(req: NextRequest) {
  if (!isValidToken(req.cookies.get(COOKIE)?.value)) {
    return NextResponse.json({ error: 'Please sign in again.' }, { status: 401 });
  }
  const { event, photos } = (await req.json().catch(() => null)) ?? {};
  const eventName = cleanEventName(event);
  if (!eventName || !Array.isArray(photos) || !photos.length || photos.length > MAX_PHOTOS) {
    return NextResponse.json({ error: 'These photos cannot be uploaded.' }, { status: 400 });
  }
  // On Vercel the site borrows a short-lived AWS role, so no AWS keys are stored.
  // A new client each time gives every batch a full-length session.
  const roleArn = process.env.UPLOAD_ROLE_ARN;
  const s3 = new S3Client({
    region: REGION,
    ...(roleArn ? { credentials: awsCredentialsProvider({ roleArn, durationSeconds: VALID_FOR }) } : {}),
  });
  try {
    await s3.config.credentials();
    const results = await Promise.all(photos.map(async ({ name, type, size, hash }: PhotoInfo) => {
      const ext = typeof type === 'string' ? EXT[type] : undefined;
      if (!ext || typeof name !== 'string' || typeof hash !== 'string' || !/^[0-9a-f]{12}$/.test(hash) ||
          typeof size !== 'number' || size <= 0 || size > MAX_BYTES) return { error: 'This photo cannot be uploaded.' };
      const base = name.replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 60) || 'photo';
      // The hash comes from the photo itself: different photos never collide, the same photo is never doubled.
      const key = `events/${eventName}/${base}-${hash}.${ext}`;
      if (await exists(key)) return { exists: true };
      return createPresignedPost(s3, {
        Bucket: BUCKET, Key: key, Expires: VALID_FOR,
        Fields: { 'Content-Type': type as string, success_action_status: '201' },
        Conditions: [['content-length-range', 1, MAX_BYTES]],
      });
    }));
    return NextResponse.json({ results });
  } catch (e) {
    console.error('Could not sign upload', e);
    return NextResponse.json({ error: 'The site could not connect to photo storage.' }, { status: 502 });
  }
}
