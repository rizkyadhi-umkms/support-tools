import { createHash, timingSafeEqual } from 'node:crypto';
import { next } from '@vercel/functions';

export const config = {
  matcher: '/:path*',
  runtime: 'nodejs',
};

const headers = {
  'Cache-Control': 'private, no-store',
  'Vary': 'Authorization',
};

export default function middleware(request) {
  const username = process.env.TOOLS_USERNAME;
  const password = process.env.TOOLS_PASSWORD;

  if (!username || !password || username.includes(':')) {
    return new Response('Akses belum dikonfigurasi.', { status: 503, headers });
  }

  const match = /^Basic[ \t]+([A-Za-z0-9+/]+={0,2})$/i.exec(request.headers.get('authorization') || '');
  if (match) {
    const supplied = createHash('sha256').update(Buffer.from(match[1], 'base64')).digest();
    const expected = createHash('sha256').update(`${username}:${password}`, 'utf8').digest();
    if (timingSafeEqual(supplied, expected)) return next({ headers });
  }

  return new Response('Autentikasi diperlukan.', {
    status: 401,
    headers: {
      ...headers,
      'WWW-Authenticate': 'Basic realm="Support Tools", charset="UTF-8"',
    },
  });
}
