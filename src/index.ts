import { validDraftContent, type MediaItem } from '../shared/media.mjs';
import { Hono, type Context } from 'hono';
import openapi from '../openapi.json';
import { ThreadsApi, ThreadsError, validateEncryptionKey, seal, unseal } from './threads';
import { adminSso } from './admin-sso';
import { cloudAvailable, cloudStartUrl, pullCloudConnection, refreshLongLivedToken, type CloudEnv } from './cloud-connect';

export interface Bindings extends CloudEnv {
  DB: D1Database; ASSETS: Fetcher; API_KEY: string; TOKEN_ENCRYPTION_KEY: string;
  PUBLISHER: DurableObjectNamespace; ADMIN_SSO_SECRET?: string; THREADS_APP_ACCESS_TOKEN?: string;
}
type Post = { media_json?: string; media_children_json?: string; id: string; account_id: string; text: string; status: string; scheduled_at: string | null; container_id: string | null; published_id: string | null; parent_id?: string | null; status_check_count?: number; next_attempt_at?: string | null };
export const app = new Hono<{ Bindings: Bindings }>();
const now = () => new Date().toISOString();
const fail = (message: string) => ({ success: false, error: message });
const ok = (data: unknown) => ({ success: true, data });

function errorResponse(error: unknown) {
  console.error(JSON.stringify({ event: 'api_error', code: error instanceof ThreadsError ? error.code : 'internal_error' }));
  if (error instanceof ThreadsError) return Response.json({ ...fail(error.message), code: error.code, kind: error.kind, metaCode: error.metaCode, metaSubcode: error.metaSubcode }, { status: error.status });
  return Response.json(fail('処理に失敗しました。保存状態を確認してください。'), { status: 500 });
}
app.onError(error => errorResponse(error));
type AccountHealth = { queue_paused?: number; status: string; token_expires_at: string | null; data_access_expires_at: string | null; permissions_checked_at?: string | null; last_error_code?: string | null; last_error_kind?: string | null; pending_count?: number; held_count?: number };
const expired = (account: AccountHealth) => [account.token_expires_at, account.data_access_expires_at].some(date => date && Date.parse(date) <= Date.now());
const EXPIRY_WARN_MS = 7 * 86400000;
type HealthStatus = 'ok' | 'warn' | 'fail' | 'unknown' | 'manual';
type NextAction = { kind: 'auto' | 'approve' | 'handoff' | 'human_console' | 'human_auth'; label: string; tool?: string; args?: Record<string, unknown>; docs?: string };
type HealthCheck = { id: string; status: HealthStatus; summary: string; evidence: Record<string, unknown>; nextAction: NextAction };
const reconnectAction = (label: string): NextAction => ({ kind: 'human_console', label, docs: 'アカウント設定 > 接続の更新' });
const recheckAction = (accountId: string): NextAction => ({ kind: 'auto', label: '接続状態を確認する', tool: 'threads_check_connection', args: { accountId } });

/** PLAN.md 1-1 connection-health contract, computed from saved state only. */
function connectionChecks(account: AccountHealth & { id: string }): { checks: HealthCheck[]; overall: 'ok' | 'warn' | 'fail' } {
  const severity = { ok: 0, unknown: 0, manual: 0, warn: 1, fail: 2 } as const;
  const dates = [account.token_expires_at, account.data_access_expires_at].filter(Boolean) as string[];
  const nextExpiry = dates.length ? Math.min(...dates.map(Date.parse)) : null;
  const tokenExpiry: HealthCheck = nextExpiry === null ? {
    id: 'threads.token.expiry', status: 'unknown', summary: 'トークンの有効期限が未確認です。',
    evidence: { tokenExpiresAt: account.token_expires_at, dataAccessExpiresAt: account.data_access_expires_at },
    nextAction: recheckAction(account.id),
  } : nextExpiry <= Date.now() ? {
    id: 'threads.token.expiry', status: 'fail', summary: 'トークンの有効期限が切れています。新しいトークンで再接続してください。',
    evidence: { tokenExpiresAt: account.token_expires_at, dataAccessExpiresAt: account.data_access_expires_at },
    nextAction: reconnectAction('新しいトークンで再接続する'),
  } : nextExpiry <= Date.now() + EXPIRY_WARN_MS ? {
    id: 'threads.token.expiry', status: 'warn', summary: 'トークンの有効期限が7日以内に切れます。期限前に新しいトークンへ更新してください。',
    evidence: { tokenExpiresAt: account.token_expires_at, dataAccessExpiresAt: account.data_access_expires_at, expiresAt: new Date(nextExpiry).toISOString() },
    nextAction: reconnectAction('期限前にトークンを更新する'),
  } : {
    id: 'threads.token.expiry', status: 'ok', summary: 'トークンの有効期限を確認済みです。',
    evidence: { tokenExpiresAt: account.token_expires_at, dataAccessExpiresAt: account.data_access_expires_at },
    nextAction: reconnectAction('接続情報を確認する'),
  };
  const scopes: HealthCheck = account.last_error_code === 'missing_permissions' || account.last_error_kind === 'permission_denied' ? {
    id: 'threads.scopes', status: 'fail', summary: '必要な権限（threads_manage_replies を含む）が足りません。権限を追加してトークンを再発行してください。',
    evidence: { permissionsCheckedAt: account.permissions_checked_at ?? null, lastErrorCode: account.last_error_code ?? null },
    nextAction: reconnectAction('必要な権限でトークンを再発行する'),
  } : !account.permissions_checked_at ? {
    id: 'threads.scopes', status: 'unknown', summary: 'トークンの権限が未確認です。',
    evidence: { permissionsCheckedAt: null },
    nextAction: recheckAction(account.id),
  } : {
    id: 'threads.scopes', status: 'ok', summary: '必要な権限を確認済みです。',
    evidence: { permissionsCheckedAt: account.permissions_checked_at, lastErrorCode: account.last_error_code ?? null },
    nextAction: recheckAction(account.id!),
  };
  const held = account.held_count ?? 0;
  const queuePaused: HealthCheck = account.queue_paused ? {
    id: 'threads.queue.paused', status: 'warn', summary: '予約の公開を一時停止しています。内容を確認してから再開してください。',
    evidence: { queuePaused: true, heldCount: held, pendingCount: account.pending_count ?? null },
    nextAction: { kind: 'approve', label: '予約の再開を承認する', tool: 'threads_resume_queue', args: { accountId: account.id } },
  } : held ? {
    id: 'threads.queue.paused', status: 'warn', summary: `期限超過のため保留中の予約が${held}件あります。内容を確認して再開してください。`,
    evidence: { queuePaused: false, heldCount: held, pendingCount: account.pending_count ?? null },
    nextAction: { kind: 'approve', label: '保留した予約の再開を承認する', tool: 'threads_resume_queue', args: { accountId: account.id } },
  } : {
    id: 'threads.queue.paused', status: 'ok', summary: '予約は通常どおり処理されています。',
    evidence: { queuePaused: false, heldCount: 0, pendingCount: account.pending_count ?? null },
    nextAction: { kind: 'auto', label: '予約状況を確認する' },
  };
  const checks = [tokenExpiry, scopes, queuePaused];
  const worst = Math.max(...checks.map(check => severity[check.status]));
  return { checks, overall: worst >= 2 ? 'fail' : worst === 1 ? 'warn' : 'ok' };
}

async function connectionHealth(env: Bindings, accountId: string) {
  const account = await env.DB.prepare(`SELECT a.id, a.username, a.status, a.queue_paused, a.token_expires_at, a.data_access_expires_at, a.permissions_checked_at, a.last_error_code, a.last_error_kind,
    (SELECT COUNT(*) FROM threads_posts p WHERE p.account_id=a.id AND p.status IN ('queued','creating','processing','publishing')) AS pending_count,
    (SELECT COUNT(*) FROM threads_posts p WHERE p.account_id=a.id AND p.status='queued' AND p.paused_hold=1) AS held_count
    FROM threads_accounts a WHERE a.id=?`).bind(accountId).first<AccountHealth & { id: string }>();
  if (!account) return null;
  const { checks, overall } = connectionChecks(account);
  const checkedAt = now();
  try {
    await env.DB.prepare('INSERT INTO threads_health_checks (account_id, checked_at, overall, checks_json) VALUES (?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET checked_at=excluded.checked_at, overall=excluded.overall, checks_json=excluded.checks_json')
      .bind(accountId, checkedAt, overall, JSON.stringify(checks)).run();
  } catch { /* Snapshot storage is optional; the report itself stays available. */ }
  return { checkedAt, accountId, platform: 'threads', overall, checks };
}

/** Daily token expiry check: reverify saved tokens through Meta and refresh the stored health snapshot. */
export async function runDailyConnectionCheck(env: Bindings) {
  await runTokenRenewal(env);
  const accounts = (await env.DB.prepare("SELECT id, status, last_error_code FROM threads_accounts WHERE status!='disconnected'").all<{ id: string; status: string; last_error_code: string | null }>()).results;
  for (const { id, status, last_error_code } of accounts) {
    // A renewal failure awaits a human reconnect; re-verifying the old token must not clear it.
    const awaitingReconnect = status === 'reauth_required' && /^(cloud_reconnect_required|token_refresh_)/.test(last_error_code ?? '');
    if (!awaitingReconnect) try { await recheckAccount(env, id); }
    catch { // Failures are recorded on the account; keep checking the rest.
    }
    try { await connectionHealth(env, id); }
    catch { /* Keep the remaining accounts observable. */ }
  }
}

type VerifiedProfile = { id: string; username: string; tokenExpiresAt: string | null; dataAccessExpiresAt: string | null };
/** Shared save path for pasted and Cloud-pulled tokens (encrypted; same account id updates in place). */
async function saveAccount(env: Bindings, token: string, profile: VerifiedProfile, source: 'manual' | 'cloud', rotateOnly = false) {
  if (rotateOnly) {
    // Background credential renewal: swap the token only. Queue pauses and local disconnects are never undone here.
    const cipher = await seal(token, env.TOKEN_ENCRYPTION_KEY);
    const updated = await env.DB.prepare("UPDATE threads_accounts SET username=?, token_cipher=?, status='connected', token_expires_at=?, data_access_expires_at=?, permissions_checked_at=?, source=?, token_refreshed_at=?, last_error_code=NULL, last_error_kind=NULL, updated_at=? WHERE id=? AND status!='disconnected'")
      .bind(profile.username, cipher, profile.tokenExpiresAt, profile.dataAccessExpiresAt, now(), source, now(), now(), profile.id).run();
    if (updated.meta.changes) return;
  }
  const priorPaused = await env.DB.prepare('SELECT queue_paused FROM threads_accounts WHERE id=?').bind(profile.id).first<{ queue_paused: number | null }>();
  const cipher = await seal(token, env.TOKEN_ENCRYPTION_KEY);
  await env.DB.prepare("INSERT INTO threads_accounts (id, username, token_cipher, token_expires_at, data_access_expires_at, permissions_checked_at, source, token_refreshed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET username=excluded.username, token_cipher=excluded.token_cipher, status='connected', token_expires_at=excluded.token_expires_at, data_access_expires_at=excluded.data_access_expires_at, permissions_checked_at=excluded.permissions_checked_at, source=excluded.source, token_refreshed_at=excluded.token_refreshed_at, last_error_code=NULL, last_error_kind=NULL, updated_at=excluded.updated_at")
    .bind(profile.id, profile.username, cipher, profile.tokenExpiresAt, profile.dataAccessExpiresAt, now(), source, now(), now(), now()).run();
  // Reconnecting releases the pause safely: future reservations resume now,
  // overdue ones stay held instead of publishing immediately (B-11).
  if (priorPaused?.queue_paused) await safeResumeQueue(env, profile.id);
}
export type CloudSync = { result: 'connected'; id: string; username: string; changed: boolean } | { result: 'not_connected' | 'unauthorized' | 'unavailable' | 'not_configured' | 'disconnected' };
const CLOUD_FLAG = 'cloud_reconnect_required';
/** Pull the Cloud-held token and save it through the normal path. Skips re-verification when the token is unchanged. */
export async function syncFromCloud(env: Bindings, explicit = false, pull = pullCloudConnection): Promise<CloudSync> {
  if (!cloudAvailable(env)) return { result: 'not_configured' };
  validateEncryptionKey(env.TOKEN_ENCRYPTION_KEY ?? '');
  const pulled = await pull(env);
  if (pulled.state !== 'connected') return { result: pulled.state };
  if (pulled.accountId) {
    // Background pulls never revive an account the operator disconnected; an explicit login does.
    if (!explicit && (await env.DB.prepare("SELECT 1 AS x FROM threads_accounts WHERE id=? AND status='disconnected'").bind(pulled.accountId).first())) return { result: 'disconnected' };
    const existing = await env.DB.prepare("SELECT username, token_cipher, source, status, last_error_code FROM threads_accounts WHERE id=?").bind(pulled.accountId).first<{ username: string; token_cipher: string | null; source: string; status: string; last_error_code: string | null }>();
    if (existing?.token_cipher && existing.source === 'cloud' && existing.status === 'connected' && existing.last_error_code !== CLOUD_FLAG) {
      const same = await unseal(existing.token_cipher, env.TOKEN_ENCRYPTION_KEY).then(t => t === pulled.accessToken, () => false);
      if (same) return { result: 'connected', id: pulled.accountId, username: existing.username, changed: false };
    }
  }
  const profile = await verifyConnection(pulled.accessToken, env);
  if (pulled.accountId && profile.id !== pulled.accountId) throw new ThreadsError('token_user_mismatch', 'トークンのユーザー情報が一致しません。', 422);
  if (!explicit && (await env.DB.prepare("SELECT 1 AS x FROM threads_accounts WHERE id=? AND status='disconnected'").bind(profile.id).first())) return { result: 'disconnected' };
  await saveAccount(env, pulled.accessToken, profile, 'cloud', !explicit);
  return { result: 'connected', id: profile.id, username: profile.username, changed: true };
}
async function flagReconnect(env: Bindings, where: string, code: string, ...args: unknown[]) {
  // `where` may include a ciphertext guard so a late failure cannot touch a token replaced meanwhile.
  await env.DB.prepare(`UPDATE threads_accounts SET status='reauth_required', queue_paused=1, last_error_code=?, last_error_kind='token_invalid', updated_at=? WHERE status='connected' AND ${where}`).bind(code, now(), ...args).run();
}
const RENEW_BEFORE_MS = 14 * 86400000;
/** Daily renewal: pull Cloud-managed tokens; refresh pasted long-lived tokens in their last 14 days. Failures need human review (no auto-retry). */
export async function runTokenRenewal(env: Bindings) {
  if (cloudAvailable(env)) {
    try {
      const sync = await syncFromCloud(env);
      if (sync.result === 'not_connected' || sync.result === 'unauthorized') await flagReconnect(env, "source='cloud'", CLOUD_FLAG);
    } catch (error) { console.error(JSON.stringify({ event: 'cloud_sync_failed', code: error instanceof ThreadsError ? error.code : 'internal_error' })); }
  }
  const due = (await env.DB.prepare("SELECT id, token_cipher FROM threads_accounts WHERE status='connected' AND source='manual' AND token_cipher IS NOT NULL AND token_expires_at IS NOT NULL AND token_expires_at>? AND token_expires_at<=?").bind(now(), new Date(Date.now() + RENEW_BEFORE_MS).toISOString()).all<{ id: string; token_cipher: string }>()).results;
  for (const account of due) {
    try {
      const refreshed = await refreshLongLivedToken(await unseal(account.token_cipher, env.TOKEN_ENCRYPTION_KEY));
      if (refreshed.ok) {
        const cipher = await seal(refreshed.accessToken, env.TOKEN_ENCRYPTION_KEY);
        await env.DB.prepare("UPDATE threads_accounts SET token_cipher=?, token_expires_at=?, token_refreshed_at=?, last_error_code=NULL, last_error_kind=NULL, updated_at=? WHERE id=? AND token_cipher=?").bind(cipher, refreshed.expiresAt, now(), now(), account.id, account.token_cipher).run();
      } else {
        await flagReconnect(env, 'id=? AND token_cipher=?', refreshed.definite ? 'token_refresh_failed' : 'token_refresh_unconfirmed', account.id, account.token_cipher);
      }
    } catch (error) {
      console.error(JSON.stringify({ event: 'token_refresh_failed', code: error instanceof ThreadsError ? error.code : 'internal_error' }));
      await flagReconnect(env, 'id=? AND token_cipher=?', 'token_refresh_unconfirmed', account.id, account.token_cipher);
    }
  }
}
async function verifyConnection(token: string, env: Bindings) {
  try {
    const client = new ThreadsApi(token);
    const profile = await client.profile();
    const metadata = await client.inspect(env.THREADS_APP_ACCESS_TOKEN);
    if (profile.id !== metadata.userId) throw new ThreadsError('token_user_mismatch', 'トークンのユーザー情報が一致しません。', 422);
    await client.publishingLimits(profile.id);
    return { ...profile, ...metadata };
  } catch (error) {
    if (error instanceof ThreadsError) throw error;
    throw new ThreadsError('connection_check_failed', 'Threadsの接続確認が完了しませんでした。通信状態を確認して再度お試しください。');
  }
}
async function recordAccountFailure(env: Bindings, id: string, cipher: string, error: unknown) {
  if (!(error instanceof ThreadsError)) return;
  // A late error from the previous token must not invalidate a reconnect.
  const invalid = error.kind === 'token_invalid' || error.code === 'missing_permissions';
  await env.DB.prepare("UPDATE threads_accounts SET last_error_code=?, last_error_kind=?, queue_paused=CASE WHEN ? THEN 1 ELSE queue_paused END, status=CASE WHEN ? THEN 'reauth_required' ELSE status END, updated_at=? WHERE id=? AND token_cipher=?")
    .bind(error.code, error.kind, Number(invalid), Number(invalid), now(), id, cipher).run();
}

async function recheckAccount(env: Bindings, id: string) {
  const account = await env.DB.prepare("SELECT token_cipher FROM threads_accounts WHERE id=? AND status!='disconnected'").bind(id).first<{ token_cipher: string }>();
  if (!account?.token_cipher) throw new ThreadsError('no_saved_connection', '保存済みの接続がありません。トークンを入力してください。', 409);
  try {
    const profile = await verifyConnection(await unseal(account.token_cipher, env.TOKEN_ENCRYPTION_KEY), env);
    if (profile.id !== id) throw new ThreadsError('token_user_mismatch', 'トークンのユーザー情報が一致しません。', 422);
    const saved = await env.DB.prepare("UPDATE threads_accounts SET status='connected', token_expires_at=?, data_access_expires_at=?, permissions_checked_at=?, last_error_code=NULL, last_error_kind=NULL, updated_at=? WHERE id=? AND token_cipher=?")
      .bind(profile.tokenExpiresAt, profile.dataAccessExpiresAt, now(), now(), id, account.token_cipher).run();
    if (!saved.meta.changes) throw new ThreadsError('connection_changed', '接続が変更されました。一覧を更新してください。', 409);
  } catch (error) {
    await recordAccountFailure(env, id, account.token_cipher, error);
    throw error;
  }
}

/** Safe resume after a reconnect: future reservations resume, while overdue
 * reservations (scheduled_at in the past) stay held per post and publish only
 * after an explicitly confirmed resume. */
async function safeResumeQueue(env: Bindings, id: string) {
  await env.DB.prepare("UPDATE threads_posts SET paused_hold=1, updated_at=? WHERE account_id=? AND status='queued' AND paused_hold=0 AND (scheduled_at IS NULL OR scheduled_at<=?)").bind(now(), id, now()).run();
  await env.DB.prepare("UPDATE threads_accounts SET queue_paused=0, updated_at=? WHERE id=? AND status='connected'").bind(now(), id).run();
  const publisher = env.PUBLISHER.get(env.PUBLISHER.idFromName(`account:${id}`));
  const armed = await publisher.fetch('https://publisher/arm', { method: 'POST' });
  if (!armed.ok) throw new ThreadsError('resume_arm_failed', '予約スケジューラの再開を確認できませんでした。再接続をやり直してください。', 503);
  // Pre-0005 reservations stay on the legacy scheduler. Wake it after the DB
  // has been unpaused so its idle shutdown cannot lose this wake-up.
  if (await env.DB.prepare("SELECT id FROM threads_posts WHERE account_id=? AND scheduler_key='tenant' AND status IN ('queued','processing') LIMIT 1").bind(id).first()) {
    const legacy = env.PUBLISHER.get(env.PUBLISHER.idFromName('tenant'));
    const legacyArmed = await legacy.fetch('https://publisher/arm', { method: 'POST' });
    if (!legacyArmed.ok) throw new ThreadsError('resume_arm_failed', '旧予約スケジューラの再開を確認できませんでした。再開を再試行してください。', 503);
  }
}
app.get('/health', c => c.json({ status: 'ok', product: 'threads', version: '0.2.1' }));
app.get('/openapi.json', c => { c.header('Cache-Control', 'public, max-age=3600'); return c.json(openapi); });
app.route('/', adminSso);
app.use('/api/*', async (c, next) => {
  if (!c.env.API_KEY) return c.json(fail('Service not configured'), 503);
  const token = c.req.header('Authorization')?.replace(/^Bearer /, '') ?? '';
  const hash = async (v: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)));
  const [a, b] = await Promise.all([hash(token), hash(c.env.API_KEY)]);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  if (difference) return c.json(fail('Unauthorized'), 401);
  c.header('Cache-Control', 'no-store');
  return next();
});
app.get('/api/health', async c => {
  let encryptionKey = true;
  try { validateEncryptionKey(c.env.TOKEN_ENCRYPTION_KEY ?? ''); } catch { encryptionKey = false; }
  let migrations = false, accounts: number | null = null;
  try {
    const columns = (await c.env.DB.prepare('PRAGMA table_info(threads_accounts)').all<{ name: string }>()).results;
    const posts = (await c.env.DB.prepare('PRAGMA table_info(threads_posts)').all<{ name: string }>()).results;
    migrations = ['token_expires_at', 'data_access_expires_at', 'permissions_checked_at', 'last_error_code', 'queue_paused', 'last_error_kind', 'source', 'token_refreshed_at'].every(name => columns.some(column => column.name === name)) && ['scheduler_key', 'error_kind', 'next_attempt_at', 'status_check_count', 'shares', 'media_json', 'media_children_json', 'paused_hold'].every(name => posts.some(column => column.name === name));
    const sso = await c.env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='admin_sso_jti'").first();
    const healthChecks = await c.env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='threads_health_checks'").first();
    migrations = migrations && Boolean(sso) && Boolean(healthChecks);
    accounts = (await c.env.DB.prepare('SELECT COUNT(*) AS count FROM threads_accounts').first<{ count: number }>())?.count ?? null;
  } catch { /* expose readiness only, never schema errors or credentials */ }
  return c.json(ok({ ready: encryptionKey && migrations, apiKey: Boolean(c.env.API_KEY), encryptionKey, sso: (c.env.ADMIN_SSO_SECRET?.length ?? 0) >= 32, migrations, accounts }));
});
app.get('/api/accounts', async c => {
  const rows = (await c.env.DB.prepare("SELECT id, username, status, source, token_refreshed_at, queue_paused, token_expires_at, data_access_expires_at, permissions_checked_at, last_error_code, last_error_kind, created_at, updated_at, (SELECT COUNT(*) FROM threads_posts p WHERE p.account_id=threads_accounts.id AND p.status IN ('queued','creating','processing','publishing')) AS pending_count, (SELECT COUNT(*) FROM threads_posts p WHERE p.account_id=threads_accounts.id AND p.status='queued' AND p.paused_hold=1) AS held_count FROM threads_accounts ORDER BY created_at DESC").all<AccountHealth>()).results;
  return c.json(ok(rows.map(row => ({ ...row, status: row.status === 'connected' && expired(row) ? 'expired' : row.status }))));
});
app.post('/api/accounts', async c => {
  validateEncryptionKey(c.env.TOKEN_ENCRYPTION_KEY ?? '');
  const body = await c.req.json().catch(() => null);
  const accessToken = body?.accessToken;
  if (typeof accessToken !== 'string' || !accessToken.trim() || accessToken.length > 4096) return c.json(fail('Threadsアクセストークンを入力してください'), 400);
  const token = accessToken.trim();
  const profile = await verifyConnection(token, c.env);
  await saveAccount(c.env, token, profile, 'manual');
  return c.json(ok({ id: profile.id, username: profile.username }), 201);
});
app.get('/api/cloud-connect/status', c => {
  const available = cloudAvailable(c.env);
  const url = new URL(c.req.url);
  const requested = c.req.query('return');
  const startUrl = available ? cloudStartUrl(c.env, requested || `${url.origin}/`) : null;
  const sameOrigin = (() => { try { return !requested || new URL(requested).origin === url.origin; } catch { return false; } })();
  return c.json(ok({ available, startUrl: sameOrigin ? startUrl : null }));
});
app.post('/api/cloud-connect/sync', async c => {
  const body = await c.req.json().catch(() => null) as { explicit?: unknown } | null;
  const sync = await syncFromCloud(c.env, body?.explicit === true);
  return c.json(ok(sync.result === 'connected' ? { result: 'connected', id: sync.id, username: sync.username, changed: sync.changed } : { result: sync.result }));
});
app.post('/api/accounts/:id/check', async c => {
  validateEncryptionKey(c.env.TOKEN_ENCRYPTION_KEY ?? '');
  await recheckAccount(c.env, c.req.param('id'));
  return c.json(ok({ checked: true }));
});
app.get('/api/accounts/:id/limits', async c => {
  const account = await c.env.DB.prepare("SELECT token_cipher FROM threads_accounts WHERE id=? AND status='connected'").bind(c.req.param('id')).first<{ token_cipher: string }>();
  if (!account?.token_cipher) return c.json(fail('接続済みアカウントが必要です'), 409);
  return c.json(ok(await new ThreadsApi(await unseal(account.token_cipher, c.env.TOKEN_ENCRYPTION_KEY)).publishingLimits(c.req.param('id'), c.req.query('replies') === '1')));
});
app.post('/api/accounts/:id/resume', async c => {
  if ((await c.req.json().catch(() => null))?.confirmed !== true) return c.json(fail('残っている予約内容を確認してから再開してください。'), 400);
  const id = c.req.param('id');
  const publisher = c.env.PUBLISHER.get(c.env.PUBLISHER.idFromName(`account:${id}`));
  const response = await publisher.fetch('https://publisher/resume', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId: id }) });
  if (!response.ok) return response;
  // Pre-0005 reservations stay on the legacy scheduler. Wake it after the DB
  // has been unpaused so its idle shutdown cannot lose this wake-up.
  if (await c.env.DB.prepare("SELECT id FROM threads_posts WHERE account_id=? AND scheduler_key='tenant' AND status IN ('queued','processing') LIMIT 1").bind(id).first()) {
    const legacy = c.env.PUBLISHER.get(c.env.PUBLISHER.idFromName('tenant'));
    const armed = await legacy.fetch('https://publisher/arm', { method: 'POST' });
    if (!armed.ok) return c.json(fail('旧予約の再起動を確認できません。再開を再試行してください。'), 503);
  }
  return response;
});
app.get('/api/connection-health', async c => {
  const accountId = c.req.query('account_id') ?? c.req.query('accountId');
  if (!accountId) return c.json(fail('account_id required'), 400);
  const health = await connectionHealth(c.env, accountId);
  if (!health) return c.json(fail('アカウントがありません'), 404);
  return c.json(ok(health));
});
app.post('/api/accounts/:id/disconnect', async c => {
  await c.env.DB.prepare("UPDATE threads_accounts SET status = 'disconnected', queue_paused=1, token_cipher = NULL, updated_at = ? WHERE id = ?").bind(now(), c.req.param('id')).run();
  return c.json(ok({ disconnected: true }));
});
app.get('/api/posts', async c => {
  const account = c.req.query('accountId');
  if (!account) return c.json(fail('accountId required'), 400);
  const rawLimit = c.req.query('limit') ?? '200', limit = Number(rawLimit);
  if (!/^\d+$/.test(rawLimit) || !Number.isInteger(limit) || limit < 1 || limit > 200) return c.json(fail('limitは1〜200です'), 400);
  const status = c.req.query('status');
  if (status && !['draft','queued','creating','processing','publishing','published','failed','needs_review'].includes(status)) return c.json(fail('statusが不正です'), 400);
  const cursor = c.req.query('cursor');
  let boundary: { createdAt: string; id: string } | undefined;
  if (cursor) {
    try {
      if (cursor.length > 512) throw new Error();
      const parsed = JSON.parse(atob(cursor.replace(/-/g, '+').replace(/_/g, '/')));
      if (typeof parsed.createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(parsed.createdAt) || parsed.createdAt.length > 40 || typeof parsed.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(parsed.id)) throw new Error();
      boundary = parsed;
    } catch { return c.json(fail('cursorが不正です'), 400); }
  }
  const bindings: (string | number)[] = [account];
  let where = "account_id=? AND status!='archived'";
  if (status) { where += ' AND status=?'; bindings.push(status); }
  if (boundary) { where += ' AND (created_at<? OR (created_at=? AND id<?))'; bindings.push(boundary.createdAt, boundary.createdAt, boundary.id); }
  const rows = (await c.env.DB.prepare(`SELECT * FROM threads_posts WHERE ${where} ORDER BY created_at DESC,id DESC LIMIT ?`).bind(...bindings, limit + 1).all<Post & { created_at: string }>()).results;
  const data = rows.slice(0, limit), last = data[data.length - 1];
  const nextCursor = rows.length > limit && last ? btoa(JSON.stringify({ createdAt: last.created_at, id: last.id })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : null;
  return c.json({ ...ok(data), pagination: { limit, nextCursor, hasMore: Boolean(nextCursor) } });
});
app.get('/api/posts/:id', async c => {
  const accountId = c.req.query('accountId');
  if (!accountId) return c.json(fail('accountId required'), 400);
  const post = await c.env.DB.prepare('SELECT * FROM threads_posts WHERE id=? AND account_id=?').bind(c.req.param('id'), accountId).first();
  if (!post) return c.json(fail('このアカウントの原稿がありません'), 404);
  return c.json(ok(post));
});
/** A wrong-target guard, not an authorization scope: the key still administers the workspace. */
async function expectPostAccount(c: Context<{ Bindings: Bindings }>) {
  let input: Record<string, unknown>;
  if (c.req.raw.body === null || c.req.header('content-length') === '0') input = {};
  else {
    try { input = await c.req.json(); }
    catch { throw new ThreadsError('invalid_request', '有効なJSONオブジェクトを指定してください。', 400); }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ThreadsError('invalid_request', '有効なJSONオブジェクトを指定してください。', 400);
  }
  const expected = input.accountId;
  if (expected === undefined) return; // Compatibility with existing REST clients.
  if (typeof expected !== 'string' || !expected) throw new ThreadsError('invalid_account_id', 'accountIdを指定してください。', 400);
  const post = await c.env.DB.prepare('SELECT account_id FROM threads_posts WHERE id=?').bind(c.req.param('id')).first<{ account_id: string }>();
  if (!post || post.account_id !== expected) throw new ThreadsError('account_mismatch', '投稿先のアカウントが一致しません。原稿を確認してください。', 409);
}
app.get('/api/overview', async c => {
  const accountId = c.req.query('accountId');
  if (!accountId) return c.json(fail('accountId required'), 400);
  if (!await c.env.DB.prepare('SELECT id FROM threads_accounts WHERE id=?').bind(accountId).first()) return c.json(fail('アカウントがありません'), 404);
  const result = await c.env.DB.prepare(`SELECT COUNT(*) AS total,
    COALESCE(SUM(status='draft'),0) AS drafts,
    COALESCE(SUM(status IN ('queued','creating','processing','publishing')),0) AS queued,
    COALESCE(SUM(status='published'),0) AS published,
    COALESCE(SUM(status IN ('creating','processing','publishing')),0) AS processing,
    MIN(CASE WHEN status='queued' THEN scheduled_at END) AS nextScheduledAt,
    MAX(CASE WHEN status='published' THEN updated_at END) AS lastPublishedAt,
    COALESCE(SUM(status IN ('needs_review','failed')),0) AS needsReview,
    COUNT(CASE WHEN status='published' THEN views END) AS measured,
    SUM(CASE WHEN status='published' THEN views END) AS views,
    SUM(CASE WHEN status='published' THEN likes END) AS likes,
    SUM(CASE WHEN status='published' THEN replies END) AS replies,
    SUM(CASE WHEN status='published' THEN reposts END) AS reposts,
    SUM(CASE WHEN status='published' THEN quotes END) AS quotes,
    SUM(CASE WHEN status='published' THEN shares END) AS shares,
    MAX(CASE WHEN status='published' THEN insights_updated_at END) AS insightsUpdatedAt
    FROM threads_posts WHERE account_id=? AND status!='archived'`).bind(accountId).first();
  return c.json(ok(result));
});
app.post('/api/posts', async c => {
  const { text = '', accountId, media = [] } = await c.req.json();
  if (!validDraftContent(text, media) || typeof accountId !== 'string') return c.json(fail('本文は500換算以内、メディアは公開HTTPS URLで最大20件、アカウントの選択が必要です'), 400);
  const account = await c.env.DB.prepare("SELECT id FROM threads_accounts WHERE id = ? AND status = 'connected'").bind(accountId).first();
  if (!account) return c.json(fail('接続済みのアカウントが必要です'), 400);
  const id = crypto.randomUUID();
  await c.env.DB.prepare('INSERT INTO threads_posts (id, account_id, text, media_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(id, accountId, text, JSON.stringify(media), now(), now()).run();
  return c.json(ok({ id }), 201);
});
// The VPS workflow produced a three-part hook/body/conclusion chain. Keep each
// part durable so a failure after publishing part one never replays that part.
app.post('/api/chains', async c => {
  const { accountId, parts: inputParts } = await c.req.json();
  const parts = Array.isArray(inputParts) ? inputParts.map(p => typeof p === 'string' ? { text: p, media: [] } : p) : inputParts;
  if (typeof accountId !== 'string' || !Array.isArray(parts) || parts.length < 2 || parts.length > 10 || !parts.every(p => p && validDraftContent(p.text ?? '', p.media ?? []))) return c.json(fail('連投は2〜10件、各本文は500換算以内（素材なしの場合は必須）です'), 400);
  if (!await c.env.DB.prepare("SELECT id FROM threads_accounts WHERE id=? AND status='connected'").bind(accountId).first()) return c.json(fail('接続済みのアカウントが必要です'), 400);
  const chainId = crypto.randomUUID();
  const ids = parts.map(() => crypto.randomUUID());
  await c.env.DB.batch(parts.map((part, index) => c.env.DB.prepare('INSERT INTO threads_posts (id,account_id,text,media_json,chain_id,part_index,parent_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').bind(ids[index], accountId, part.text ?? '', JSON.stringify(part.media ?? []), chainId, index, index ? ids[index - 1] : null, now(), now())));
  return c.json(ok({ chainId, ids }), 201);
});
app.post('/api/posts/:id/insights', async c => {
  await expectPostAccount(c);
  const post = await c.env.DB.prepare("SELECT p.published_id, a.id AS account_id, a.token_cipher FROM threads_posts p JOIN threads_accounts a ON p.account_id=a.id WHERE p.id=? AND p.published_id IS NOT NULL AND a.status='connected'").bind(c.req.param('id')).first<{ published_id: string; account_id: string; token_cipher: string }>();
  if (!post) return c.json(fail('接続中のアカウントの公開済み記事が必要です'), 409);
  let metrics: Record<string, number | null>;
  try { metrics = await new ThreadsApi(await unseal(post.token_cipher, c.env.TOKEN_ENCRYPTION_KEY)).insights(post.published_id); }
  catch (error) { await recordAccountFailure(c.env, post.account_id, post.token_cipher, error); throw error; }
  await c.env.DB.prepare('UPDATE threads_posts SET views=?, likes=?, replies=?, reposts=?, quotes=?, shares=?, insights_updated_at=? WHERE id=?').bind(metrics.views, metrics.likes, metrics.replies, metrics.reposts, metrics.quotes, metrics.shares, now(), c.req.param('id')).run();
  return c.json(ok(metrics));
});
app.get('/api/insights', async c => {
  const accountId = c.req.query('accountId');
  if (!accountId) return c.json(fail('accountId required'), 400);
  // Views remain nullable: unavailable metrics are not silently treated as zero.
  const data = await c.env.DB.prepare("SELECT COUNT(*) AS published, COUNT(views) AS measured, SUM(views) AS views, COUNT(shares) AS shares_measured, SUM(shares) AS shares, MAX(views) AS best_views, MAX(insights_updated_at) AS updated_at FROM threads_posts WHERE account_id=? AND published_id IS NOT NULL").bind(accountId).first();
  return c.json(ok(data));
});
app.patch('/api/posts/:id', async c => {
  await expectPostAccount(c);
  const input = await c.req.json();
  const current = await c.env.DB.prepare("SELECT text,media_json FROM threads_posts WHERE id=? AND status='draft'").bind(c.req.param('id')).first<{ text: string; media_json: string }>();
  if (!current) return c.json(fail('編集できる下書きがありません'), 409);
  const text = input.text ?? current.text, media = input.media ?? JSON.parse(current.media_json);
  if (!validDraftContent(text, media)) return c.json(fail('本文は500換算以内、メディアは公開HTTPS URLで最大20件です'), 400);
  const result = await c.env.DB.prepare("UPDATE threads_posts SET text=?, media_json=?, updated_at=? WHERE id=? AND status='draft'").bind(text, JSON.stringify(media), now(), c.req.param('id')).run();
  if (!result.meta.changes) return c.json(fail('編集できる下書きがありません'), 409);
  return c.json(ok({ updated: true }));
});
app.post('/api/posts/:id/archive', async c => {
  await expectPostAccount(c);
  const target = await chainTarget(c.env.DB, c.req.param('id'));
  if (!target) return c.json(fail('連投の先頭から操作してください'), 409);
  const result = await c.env.DB.prepare(`UPDATE threads_posts SET status='archived', updated_at=? WHERE ${target.where} AND NOT EXISTS (SELECT 1 FROM threads_posts WHERE ${target.where} AND status NOT IN ('draft','published'))`).bind(now(), target.id, target.id).run();
  if (!result.meta.changes) return c.json(fail('処理中の原稿は非表示にできません'), 409);
  return c.json(ok({ archived: true }));
});
app.post('/api/posts/:id/queue', async c => {
  await expectPostAccount(c);
  const { scheduledAt } = await c.req.json();
  if (scheduledAt !== undefined && (typeof scheduledAt !== 'string' || !Number.isFinite(Date.parse(scheduledAt)))) return c.json(fail('予約日時が不正です'), 400);
  const scheduled = scheduledAt === undefined ? now() : new Date(scheduledAt).toISOString();
  if (scheduledAt !== undefined && Date.parse(scheduled) < Date.now()) return c.json(fail('予約日時は未来を指定してください'), 400);
  const target = await chainTarget(c.env.DB, c.req.param('id'));
  if (!target) return c.json(fail('連投の先頭から操作してください'), 409);
  const account = await c.env.DB.prepare('SELECT a.id, a.status, a.queue_paused, a.token_expires_at, a.data_access_expires_at FROM threads_accounts a JOIN threads_posts p ON p.account_id=a.id WHERE p.id=?').bind(c.req.param('id')).first<AccountHealth & { id: string }>();
  if (!account || account.status !== 'connected' || account.queue_paused || [account.token_expires_at, account.data_access_expires_at].some(date => date && Date.parse(date) <= Date.parse(scheduled))) return c.json(fail('接続状態・予約日時までの有効期限と一時停止を確認し、必要なら再接続して予約を再開してください。'), 409);
  // Queue writes and idle shutdown share the DO's concurrency gate, so an
  // alarm cannot stop between arming the scheduler and committing the job.
  const publisher = c.env.PUBLISHER.get(c.env.PUBLISHER.idFromName(`account:${account.id}`));
  return publisher.fetch('https://publisher/queue', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: c.req.param('id'), scheduledAt: scheduled }) });
});
app.post('/api/posts/:id/cancel', async c => {
  await expectPostAccount(c);
  const target = await chainTarget(c.env.DB, c.req.param('id'));
  if (!target) return c.json(fail('連投の先頭から操作してください'), 409);
  const result = await c.env.DB.prepare(`UPDATE threads_posts SET status='draft', scheduled_at=NULL, next_attempt_at=NULL, error_code=NULL, error_kind=NULL, container_id=NULL, media_children_json='[]', status_check_count=0, paused_hold=0, updated_at=? WHERE ${target.where} AND NOT EXISTS (SELECT 1 FROM threads_posts WHERE ${target.where} AND status != 'queued')`).bind(now(), target.id, target.id).run();
  if (!result.meta.changes) return c.json(fail('処理開始後は取り消せません'), 409);
  return c.json(ok({ cancelled: true }));
});
app.get('/api/usage', async c => c.json(ok(await c.env.DB.prepare("SELECT (SELECT COUNT(*) FROM threads_accounts WHERE status='connected') AS accounts, COUNT(*) AS posts, SUM(status='published') AS published FROM threads_posts").first())));
app.notFound(c => c.req.path.startsWith('/api/') ? c.json(fail('Not found'), 404) : c.env.ASSETS.fetch(c.req.raw));

async function chainTarget(db: D1Database, id: string) {
  const post = await db.prepare('SELECT id,chain_id,part_index FROM threads_posts WHERE id=?').bind(id).first<{id: string; chain_id: string | null; part_index: number | null}>();
  if (!post || (post.chain_id && post.part_index !== 0)) return null;
  return { where: post.chain_id ? 'chain_id=?' : 'id=?', id: post.chain_id || post.id };
}

/** One scheduler per account; legacy queued work retains its tenant scheduler.
 * A claimed mutation is never automatically retried after an uncertain outcome.
 */
export class ThreadsPublisher {
  constructor(private state: DurableObjectState, private env: Bindings) {}
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (!['/arm', '/queue', '/resume'].includes(path) || request.method !== 'POST') return new Response('Not found', { status: 404 });
    const payload = path !== '/arm' ? await request.json() as { id: string; scheduledAt: string; accountId: string } : null;
    return this.state.blockConcurrencyWhile(async () => {
      try {
      const arm = async () => {
        const alarm = await this.state.storage.getAlarm();
        if (!alarm || alarm > Date.now() + 1000) await this.state.storage.setAlarm(Date.now() + 1000);
      };
      if (path === '/resume' && payload) {
        const account = await this.env.DB.prepare('SELECT status,token_expires_at,data_access_expires_at FROM threads_accounts WHERE id=?').bind(payload.accountId).first<AccountHealth>();
        if (!account || account.status !== 'connected' || expired(account)) return Response.json(fail('有効なトークンで再接続してください。'), { status: 409 });
        const scope = `account:${payload.accountId}`;
        const priorScope = await this.state.storage.get<string>('scheduler_key');
        if (priorScope && priorScope !== scope) return Response.json(fail('対象アカウントが一致しません'), { status: 409 });
        await this.state.storage.put('scheduler_key', scope);
        await arm();
        await this.env.DB.prepare("UPDATE threads_accounts SET queue_paused=0, updated_at=? WHERE id=? AND status='connected'").bind(now(), payload.accountId).run();
        // An approved resume covers held overdue reservations too.
        await this.env.DB.prepare("UPDATE threads_posts SET paused_hold=0, updated_at=? WHERE account_id=? AND paused_hold=1").bind(now(), payload.accountId).run();
        return Response.json(ok({ resumed: true }));
      }
      if (payload) {
        const owner = await this.env.DB.prepare('SELECT account_id FROM threads_posts WHERE id=?').bind(payload.id).first<{ account_id: string }>();
        if (!owner) return Response.json(fail('下書きがありません'), { status: 404 });
        const scope = `account:${owner.account_id}`;
        const priorScope = await this.state.storage.get<string>('scheduler_key');
        if (priorScope && priorScope !== scope) return Response.json(fail('対象アカウントが一致しません'), { status: 409 });
        await this.state.storage.put('scheduler_key', scope);
        const target = await chainTarget(this.env.DB, payload.id);
        if (!target) return Response.json(fail('連投の先頭から操作してください'), { status: 409 });
        const drafts = (await this.env.DB.prepare(`SELECT parent_id, status, text, media_json FROM threads_posts WHERE ${target.where}`).bind(target.id).all<{ parent_id: string | null; status: string; text: string; media_json: string }>()).results;
        if (!drafts.length || drafts.some(p => p.status !== 'draft')) return Response.json(fail('すでに公開処理中、または下書きがありません'), { status: 409 });
        if (drafts.some(p => !validDraftContent(p.text, JSON.parse(p.media_json)))) return Response.json(fail('絵文字をUTF-8換算した本文を500以内に修正してください。'), { status: 400 });
        const account = await this.env.DB.prepare('SELECT status,queue_paused,token_cipher,token_expires_at,data_access_expires_at FROM threads_accounts WHERE id=?').bind(owner.account_id).first<AccountHealth & { token_cipher: string }>();
        if (!account || account.status !== 'connected' || account.queue_paused || expired(account)) return Response.json(fail('接続状態と一時停止を確認してください。'), { status: 409 });
        const replies = drafts.filter(p => p.parent_id).length;
        let limits;
        try { limits = await new ThreadsApi(await unseal(account.token_cipher, this.env.TOKEN_ENCRYPTION_KEY)).publishingLimits(owner.account_id, replies > 0); }
        catch (error) { await recordAccountFailure(this.env, owner.account_id, account.token_cipher, error); throw error; }
        const reserved = await this.env.DB.prepare("SELECT SUM(parent_id IS NULL) AS posts, SUM(parent_id IS NOT NULL) AS replies FROM threads_posts WHERE account_id=? AND status IN ('queued','creating','processing','publishing') AND scheduled_at<=?").bind(owner.account_id, new Date(Date.now() + Math.max(limits.posts.duration, limits.replies?.duration ?? 0) * 1000).toISOString()).first<{ posts: number | null; replies: number | null }>();
        const future = Date.parse(payload.scheduledAt) > Date.now() + 60000;
        const insufficient = limits.posts.remaining < drafts.length - replies + (reserved?.posts ?? 0) || (replies > 0 && (limits.replies?.remaining ?? 0) < replies + (reserved?.replies ?? 0));
        if (!future && insufficient) return Response.json({ ...fail('現在の公開枠が不足しています。予約済みの原稿と投稿・返信の残枠を確認してください。'), code: 'quota_exhausted', kind: 'rate_limited', limits }, { status: 409 });
        await arm();
        const result = await this.env.DB.prepare(`UPDATE threads_posts SET status='queued', scheduled_at=?, next_attempt_at=NULL, error_code=NULL, error_kind=NULL, status_check_count=0, paused_hold=0, updated_at=?, scheduler_key=? WHERE ${target.where} AND NOT EXISTS (SELECT 1 FROM threads_posts WHERE ${target.where} AND status != 'draft')`).bind(payload.scheduledAt, now(), scope, target.id, target.id).run();
        if (!result.meta.changes) return Response.json(fail('すでに公開処理中、または下書きがありません'), { status: 409 });
        return Response.json(ok({ queued: true, scheduledAt: payload.scheduledAt, limits, warning: future ? '予約時刻の枠は保証されません。公開直前にも残枠を確認し、不足時は待機します。' : null }));
      }
      await arm();
      return new Response('ok');
      } catch (error) { return errorResponse(error); }
    });
  }
  async alarm() {
    // Keep recovery armed on failure, but do not hold the gate over Meta calls.
    await this.state.blockConcurrencyWhile(() => this.state.storage.setAlarm(Date.now() + 60000));
    const scope = await this.state.storage.get<string>('scheduler_key') ?? 'tenant';
    const cutoff = new Date(Date.now() - 120000).toISOString();
    const stale = await this.env.DB.prepare("SELECT id FROM threads_posts WHERE scheduler_key=? AND status IN ('creating','publishing') AND updated_at < ? LIMIT 1").bind(scope, cutoff).first();
    if (stale) await this.env.DB.prepare("UPDATE threads_posts SET status='needs_review', error_code='interrupted', updated_at=? WHERE scheduler_key=? AND status IN ('creating','publishing') AND updated_at < ?")
      .bind(now(), scope, cutoff).run();
    const blocked = await this.env.DB.prepare("SELECT id FROM threads_posts WHERE scheduler_key=? AND account_id IN (SELECT id FROM threads_accounts WHERE status='connected' AND queue_paused=0) AND status='queued' AND chain_id IN (SELECT chain_id FROM threads_posts WHERE status IN ('needs_review','failed') AND chain_id IS NOT NULL) LIMIT 1").bind(scope).first();
    if (blocked) await this.env.DB.prepare("UPDATE threads_posts SET status='needs_review', error_code='chain_parent_unconfirmed', updated_at=? WHERE scheduler_key=? AND account_id IN (SELECT id FROM threads_accounts WHERE status='connected' AND queue_paused=0) AND status='queued' AND chain_id IN (SELECT chain_id FROM threads_posts WHERE status IN ('needs_review','failed') AND chain_id IS NOT NULL)").bind(now(), scope).run();
    const due = await this.env.DB.prepare("SELECT p.* FROM threads_posts p LEFT JOIN threads_posts parent ON parent.id=p.parent_id WHERE p.scheduler_key=? AND p.account_id IN (SELECT id FROM threads_accounts WHERE status='connected' AND queue_paused=0) AND p.paused_hold=0 AND (p.next_attempt_at IS NULL OR p.next_attempt_at<=?) AND ((p.status='queued' AND p.scheduled_at <= ?) OR p.status='processing') AND (p.parent_id IS NULL OR parent.published_id IS NOT NULL) ORDER BY p.scheduled_at, p.part_index LIMIT 5").bind(scope, now(), now()).all<Post>();
    for (const post of due.results) await processPost(this.env, post);
    await this.state.blockConcurrencyWhile(async () => {
      // Include future reservations and interrupted mutations, not just due rows.
      const pending = await this.env.DB.prepare("SELECT MIN(CASE WHEN status IN ('creating','publishing') THEN ? WHEN status='queued' THEN MAX(scheduled_at, COALESCE(next_attempt_at,'')) ELSE COALESCE(next_attempt_at,?) END) AS next_at, COUNT(*) AS count FROM threads_posts WHERE scheduler_key=? AND paused_hold=0 AND (status IN ('creating','publishing') OR (status IN ('queued','processing') AND account_id IN (SELECT id FROM threads_accounts WHERE status='connected' AND queue_paused=0)))")
        .bind(new Date(Date.now() + 60000).toISOString(), new Date(Date.now() + 60000).toISOString(), scope).first<{ next_at: string | null; count: number }>();
      if (!pending?.count) await this.state.storage.deleteAlarm();
      else await this.state.storage.setAlarm(Math.max(Date.now() + 1000, Date.parse(pending.next_at ?? now())));
    });
  }
}

async function waitForContainer(env: Bindings, post: Post, reason: string) {
  const count = await env.DB.prepare("UPDATE threads_posts SET status_check_count=status_check_count+1 WHERE id=? AND status='publishing' RETURNING status_check_count").bind(post.id).first<{ status_check_count: number }>();
  if (!count || count.status_check_count >= (JSON.parse(post.media_json ?? '[]').length ? 15 : 5)) throw new ThreadsError('container_status_timeout', '状態確認の上限に達しました。公開可否を確認してください。', 409);
  await env.DB.prepare("UPDATE threads_posts SET status='processing', error_code=?, error_kind='container_error', next_attempt_at=?, updated_at=? WHERE id=? AND status='publishing'")
    .bind(reason, new Date(Date.now() + 60000).toISOString(), now(), post.id).run();
}

export async function processPost(env: Bindings, post: Post, clientFactory = (token: string) => new ThreadsApi(token)) {
  if (!['queued', 'processing'].includes(post.status)) return;
  const account = await env.DB.prepare('SELECT token_cipher,status,queue_paused,token_expires_at,data_access_expires_at FROM threads_accounts WHERE id=?').bind(post.account_id).first<AccountHealth & { token_cipher: string }>();
  // Do not claim or consume jobs for disconnected/invalid accounts.
  if (!account || account.status !== 'connected' || account.queue_paused) return;
  if (expired(account)) { await recordAccountFailure(env, post.account_id, account.token_cipher, new ThreadsError('token_expired', 'トークンまたはデータアクセスの期限が切れています。', 409)); return; }
  let replyToId: string | undefined;
  if (post.parent_id) {
    const parent = await env.DB.prepare('SELECT published_id FROM threads_posts WHERE id=? AND account_id=?').bind(post.parent_id, post.account_id).first<{ published_id: string | null }>();
    if (!parent?.published_id) return;
    replyToId = parent.published_id;
  }
  const media: MediaItem[] = JSON.parse(post.media_json ?? '[]');
  const carouselPreparing = media.length > 1 && !post.container_id;
  const next = post.status === 'queued' || carouselPreparing ? 'creating' : 'publishing';
  let claimed = false, publishAttempted = false;
  try {
    const client = clientFactory(await unseal(account.token_cipher, env.TOKEN_ENCRYPTION_KEY));
    // Quota is read again at execution time; booking cannot reserve capacity in
    // another app or predict a future rolling window.
    const limits = await client.publishingLimits(post.account_id, Boolean(post.parent_id));
    if ((post.parent_id ? limits.replies?.remaining ?? 0 : limits.posts.remaining) < 1) throw new ThreadsError('quota_exhausted', '現在の公開枠が不足しています。', 409);
    if (!validDraftContent(post.text, media)) throw new ThreadsError('text_too_long', '絵文字をUTF-8換算した本文を500以内に修正してください。', 400);
    const result = await env.DB.prepare('UPDATE threads_posts SET status=?, updated_at=? WHERE id=? AND status=?').bind(next, now(), post.id, post.status).run();
    if (!result.meta.changes) return;
    claimed = true;
    if (next === 'creating') {
      let container: string;
      if (carouselPreparing) {
        const children: { id: string; ready: boolean; checks: number }[] = JSON.parse(post.media_children_json ?? '[]');
        if (children.length > media.length) throw new ThreadsError('container_children_invalid', 'メディアの保存状態を確認してください。', 409);
        const saveChildren = async () => {
          await env.DB.prepare("UPDATE threads_posts SET media_children_json=?,updated_at=? WHERE id=? AND status='creating'").bind(JSON.stringify(children), now(), post.id).run();
        };
        const deferChildren = async (delay = 1000) => {
          await env.DB.prepare("UPDATE threads_posts SET status='processing',next_attempt_at=?,updated_at=? WHERE id=? AND status='creating'").bind(new Date(Date.now() + delay).toISOString(), now(), post.id).run();
        };
        // Bound each alarm's work. Persist each returned ID before moving on;
        // an uncertain create is quarantined, never replayed automatically.
        let budget = 3;
        while (children.length < media.length && budget-- > 0) {
          const id = await client.createMediaChild(post.account_id, media[children.length]);
          children.push({ id, ready: false, checks: 0 });
          await saveChildren();
        }
        if (children.length < media.length || budget < 3) { await deferChildren(); return; }
        let pending = false;
        for (const child of children.filter(c => !c.ready).slice(0, 3)) {
          let state;
          try { state = await client.status(child.id); }
          catch (error) {
            if (!(error instanceof ThreadsError) || error.upstreamStatus !== 404 || ['token_invalid','permission_denied'].includes(error.kind)) throw error;
            state = { status: 'IN_PROGRESS', error_message: null };
          }
          if (state.status === 'FINISHED') child.ready = true;
          else if (state.status === 'IN_PROGRESS') {
            child.checks++; pending = true;
            if (child.checks >= 15) throw new ThreadsError('container_child_timeout', 'カルーセル素材の処理が時間内に完了しませんでした。', 409);
          } else {
            const code = state.status === 'EXPIRED' ? 'container_expired' : state.status === 'ERROR'
              ? `container_error_child${state.error_message ? '_' + state.error_message.toLowerCase() : ''}`
              : state.status === 'PUBLISHED' ? 'container_already_published' : 'container_unknown_state';
            throw new ThreadsError(code, 'カルーセル素材の状態を確認してください。', 409);
          }
          await saveChildren();
        }
        if (children.some(c => !c.ready)) { await deferChildren(pending ? 60000 : 1000); return; }
        container = await client.createCarousel(post.account_id, post.text, children.map(c => c.id), replyToId);
      } else container = await client.create(post.account_id, post.text, replyToId, media[0]);
      await env.DB.prepare("UPDATE threads_posts SET status='processing', container_id=?, error_code=NULL, error_kind=NULL, next_attempt_at=?, updated_at=? WHERE id=? AND status='creating'")
        .bind(container, new Date(Date.now() + 60000).toISOString(), now(), post.id).run();
    } else {
      if (!post.container_id) throw new ThreadsError('container_missing', '保存されたコンテナIDがありません。', 409);
      let state;
      try { state = await client.status(post.container_id); }
      catch (error) {
        if (error instanceof ThreadsError && error.upstreamStatus === 404 && error.kind !== 'token_invalid' && error.kind !== 'permission_denied') { await waitForContainer(env, post, 'container_not_visible'); return; }
        throw error;
      }
      if (state.status === 'IN_PROGRESS') { await waitForContainer(env, post, 'container_processing'); return; }
      if (state.status === 'ERROR') throw new ThreadsError(`container_error${state.error_message ? '_' + state.error_message.toLowerCase() : ''}`, 'Metaのコンテナ処理が失敗しました。', 409);
      if (state.status === 'EXPIRED') throw new ThreadsError('container_expired', '未公開コンテナが期限切れになりました。', 409);
      if (state.status === 'PUBLISHED') throw new ThreadsError('container_already_published', '公開済みの可能性があります。Threads側の結果を照合してください。', 409);
      if (state.status !== 'FINISHED') throw new ThreadsError('container_unknown_state', 'コンテナ状態が不明です。', 409);
      publishAttempted = true;
      const id = await client.publish(post.account_id, post.container_id);
      await env.DB.prepare("UPDATE threads_posts SET status='published', published_id=?, error_code=NULL, error_kind=NULL, next_attempt_at=NULL, updated_at=? WHERE id=? AND status='publishing'").bind(id, now(), post.id).run();
    }
  } catch (error) {
    const code = error instanceof ThreadsError ? error.code : 'publication_unconfirmed';
    const kind = error instanceof ThreadsError ? error.kind : 'unknown';
    await recordAccountFailure(env, post.account_id, account.token_cipher, error);
    if (!publishAttempted && error instanceof ThreadsError && error.kind === 'token_invalid') {
      // Reads and an explicitly rejected create cannot publish. Retain this job
      // and every later job; resume is a separate explicit action after reconnect.
      await env.DB.prepare("UPDATE threads_posts SET status=?, error_code=?, error_kind=?, updated_at=? WHERE id=? AND status=?")
        .bind(post.status, code, kind, now(), post.id, claimed ? next : post.status).run();
      return;
    }
    if (!claimed) {
      if (code === 'text_too_long') await env.DB.prepare("UPDATE threads_posts SET status='failed',error_code=?,error_kind=?,updated_at=? WHERE id=? AND status=?").bind(code, kind, now(), post.id, post.status).run();
      else await env.DB.prepare('UPDATE threads_posts SET error_code=?,error_kind=?,next_attempt_at=?,updated_at=? WHERE id=? AND status=?').bind(code, kind, new Date(Date.now() + 300000).toISOString(), now(), post.id, post.status).run();
      return;
    }
    const definitelyNotPublished = !publishAttempted && error instanceof ThreadsError && (code === 'container_expired' || code.startsWith('container_error') || (next === 'creating' && error.upstreamStatus !== undefined && [400, 401, 403, 404, 422, 429].includes(error.upstreamStatus)));
    console.error(JSON.stringify({ event: 'publication_stopped', code, kind, phase: next }));
    await env.DB.prepare("UPDATE threads_posts SET status=?, error_code=?, error_kind=?, updated_at=? WHERE id=? AND status IN ('creating','publishing')").bind(definitelyNotPublished ? 'failed' : 'needs_review', code, kind, now(), post.id).run();
  }
}
/** Daily token expiry/scope check for every saved connection (wrangler cron trigger). */
export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Bindings) {
    await runDailyConnectionCheck(env);
  },
};
