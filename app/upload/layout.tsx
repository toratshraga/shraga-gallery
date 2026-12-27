import type { Metadata, Viewport } from 'next';

export const metadata: Metadata = {
  title: 'Upload photos | Yeshivat Torat Shraga',
  description: 'Add event photos to the Torat Shraga gallery',
  manifest: '/upload.webmanifest',
  robots: { index: false },
};
export const viewport: Viewport = { themeColor: '#003366' };

export default function UploadLayout({ children }: { children: React.ReactNode }) {
  return children;
}
