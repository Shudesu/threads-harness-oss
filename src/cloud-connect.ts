// "Log in with Threads" via Cloud (contract: Cloud holds the OAuth app and renews tokens; this Worker only pulls).
// Never log tokens, URLs, or upstream bodies.
export interface CloudEnv { CLOUD_CONNECT_URL?: string; CLOUD_CONNECT_TENANT_ID?: string; PROVIDER_CONNECT_SECRET?: string; THREADS_OAUTH_START_URL?: string }
export type CloudPull =
  | { state: 'connected'; accountId: string | null; accountLabel: string | null; accessToken: string; expiresAt: string | null }
  | { state: 'not_connected'; reason: 'refresh_failed' | 'revoked' | null }
  | { state: 'unauthorized' }
  | { state: 'unavailable' };

const baseUrl = (env: CloudEnv) => {
  try { const url = new URL(env.CLOUD_CONNECT_URL ?? ''); return url.protocol === 'https:' ? url.origin : null; } catch { return null; }
};
export const cloudAvailable = (env: CloudEnv) => Boolean(baseUrl(env) && env.CLOUD_CONNECT_TENANT_ID && (env.PROVIDER_CONNECT_SECRET?.length ?? 0) > 0);

/** Browser top-level navigation target. `returnUrl` must be an absolute https admin URL. */
export function cloudStartUrl(env: CloudEnv, returnUrl: string): string | null {
  if (!cloudAvailable(env)) return null;
  let target: URL;
  try { target = new URL(returnUrl); } catch { return null; }
  if (target.protocol !== 'https:') return null;
  const start = new URL(`${baseUrl(env)}/api/my/connect/threads/go`);
  start.searchParams.set('tenant', env.CLOUD_CONNECT_TENANT_ID!);
  start.searchParams.set('return', target.origin + target.pathname);
  return start.toString();
}

export async function pullCloudConnection(env: CloudEnv, request: typeof fetch = (input, init) => fetch(input, init)): Promise<CloudPull> {
  if (!cloudAvailable(env)) return { state: 'unavailable' };
  let response: Response;
  try {
    response = await request(`${baseUrl(env)}/api/tenant/connect/threads`, {
      headers: { 'X-Tenant-Id': env.CLOUD_CONNECT_TENANT_ID!, Authorization: `Bearer ${env.PROVIDER_CONNECT_SECRET}` },
      signal: AbortSignal.timeout(15000),
    });
  } catch { return { state: 'unavailable' }; }
  if (response.status === 401) return { state: 'unauthorized' };
  if (!response.ok) return { state: 'unavailable' };
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') return { state: 'unavailable' };
  if (body.connected === false) return { state: 'not_connected', reason: body.status === 'refresh_failed' || body.status === 'revoked' ? body.status : null };
  if (body.connected !== true || typeof body.accessToken !== 'string' || !body.accessToken || body.accessToken.length > 4096) return { state: 'unavailable' };
  const exp = typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt) && body.expiresAt > 0 ? new Date(body.expiresAt).toISOString() : null;
  return {
    state: 'connected', accessToken: body.accessToken, expiresAt: exp,
    accountId: typeof body.accountId === 'string' && /^\d+$/.test(body.accountId) ? body.accountId : null,
    accountLabel: typeof body.accountLabel === 'string' ? body.accountLabel.slice(0, 200) : null,
  };
}

/** Long-lived token renewal for pasted tokens (valid only for tokens >=24h old and not yet expired). */
export type RefreshResult = { ok: true; accessToken: string; expiresAt: string } | { ok: false; definite: boolean };
export async function refreshLongLivedToken(token: string, request: typeof fetch = (input, init) => fetch(input, init)): Promise<RefreshResult> {
  let response: Response;
  try {
    response = await request(`https://graph.threads.com/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(token)}`, { signal: AbortSignal.timeout(20000) });
  } catch { return { ok: false, definite: false }; }
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) return { ok: false, definite: response.status >= 400 && response.status < 500 };
  if (!body || typeof body.access_token !== 'string' || !body.access_token || typeof body.expires_in !== 'number' || !(body.expires_in > 0)) return { ok: false, definite: false };
  return { ok: true, accessToken: body.access_token, expiresAt: new Date(Date.now() + body.expires_in * 1000).toISOString() };
}
