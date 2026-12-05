import { createRemoteJWKSet, jwtVerify } from 'jose';

const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
export function createAuth(env, keySet) {
  const mode = env.AUTH_MODE || 'access';
  const origin = new URL(env.APP_ORIGIN || 'http://localhost:3080');
  if (mode === 'local') {
    if (origin.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
        || (env.HOST && !['127.0.0.1', '::1', 'localhost'].includes(env.HOST))) {
      throw new Error('AUTH_MODE=local is only allowed on loopback HTTP origins and hosts');
    }
    return { mode, async verify(req) {
      if (!loopback.has(req.socket.remoteAddress) || req.headers.host !== origin.host) throw new Error('Local development access only');
    } };
  }
  if (mode !== 'access') throw new Error('Invalid AUTH_MODE');
  if (!env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD) throw new Error('Cloudflare Access requires CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD');
  const team = new URL(env.CF_ACCESS_TEAM_DOMAIN);
  if (team.protocol !== 'https:' || !/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(team.hostname) || team.port || team.username || team.password || team.pathname !== '/' || team.search || team.hash) {
    throw new Error('CF_ACCESS_TEAM_DOMAIN must be https://YOUR_TEAM.cloudflareaccess.com');
  }
  if (origin.protocol !== 'https:') throw new Error('Cloudflare Access requires an HTTPS APP_ORIGIN');
  const keys = keySet || createRemoteJWKSet(new URL('/cdn-cgi/access/certs', team), { timeoutDuration: 5000 });
  return { mode, async verify(req) {
    const token = req.headers['cf-access-jwt-assertion'];
    if (typeof token !== 'string' || !token) throw new Error('Missing Cloudflare Access token');
    await jwtVerify(token, keys, {
      issuer: team.origin,
      audience: env.CF_ACCESS_AUD,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub'],
    });
  } };
}
