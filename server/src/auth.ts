import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 64)).toString('hex')}`;
}
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':').map((h) => Buffer.from(h, 'hex'));
  return timingSafeEqual(await scrypt(password, salt, 64), hash);
}
/** Checked when the email is unknown, so both kinds of failure take the same time. */
export const DUMMY_HASH = `${'00'.repeat(16)}:${'00'.repeat(64)}`;

/** The token holds only the user id. The role is read from the database on every request. */
export const signToken = (userId: string, secret: string) => jwt.sign({}, secret, { subject: userId, expiresIn: '7d', algorithm: 'HS256' });
export function readToken(header: string | undefined, secret: string): string | null {
  const m = /^Bearer (.+)$/i.exec(header ?? '');
  if (!m) return null;
  try {
    return (jwt.verify(m[1], secret, { algorithms: ['HS256'] }) as jwt.JwtPayload).sub ?? null;
  } catch { return null; }
}
