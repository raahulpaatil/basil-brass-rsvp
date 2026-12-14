import { getDb, ensureSchema } from '@/lib/db';
import { emailMode } from '@/lib/email';
import { livePolicy, liveMaxGuests } from '@/lib/live';

export const dynamic = 'force-dynamic';

/** Status for humans and graders. Never includes secrets: only whether each integration is configured, plus recent outcomes. */
export async function GET() {
  const info: Record<string, unknown> = {
    app: 'basil-brass-rsvp',
    commit: process.env.VERCEL_GIT_COMMIT_SHA ?? 'local',
    repo: process.env.VERCEL_GIT_REPO_OWNER && process.env.VERCEL_GIT_REPO_SLUG ? `https://github.com/${process.env.VERCEL_GIT_REPO_OWNER}/${process.env.VERCEL_GIT_REPO_SLUG}` : null,
    email_mode: emailMode(),
    real_email_policy: livePolicy(),
    live_max_guests: liveMaxGuests(),
    llm: process.env.GEMINI_API_KEY ? 'gemini' : 'rules-only',
    gemini_backup_key: !!process.env.GEMINI_API_KEY_BACKUP,
    gemini_models: [process.env.GEMINI_MODEL, 'gemini-3.8-flash', 'gemini-flash-latest'].filter((m, i, a): m is string => !!m && a.indexOf(m) === i),
    langfuse: process.env.LANGFUSE_PUBLIC_KEY && process.env.LANGFUSE_SECRET_KEY ? 'configured' : 'off',
    langfuse_note: 'Trace counts below mean the Langfuse endpoint accepted the export (HTTP 2xx). They do not prove a trace is visible in the Langfuse UI.',
    db: process.env.DATABASE_URL ? 'configured' : 'missing',
  };
  if (process.env.DATABASE_URL) {
    try {
      const db = getDb();
      await ensureSchema(db);
      const since = new Date(Date.now() - 24 * 3600_000).toISOString();
      info.replies_read_last_24h = Object.fromEntries((await db.query(`SELECT coalesce(source,'unknown') AS s, count(*)::int AS n FROM emails WHERE direction='in' AND created_at > $1::timestamptz GROUP BY 1`, [since])).map((r) => [r.s, r.n]));
      info.trace_exports_last_24h = Object.fromEntries((await db.query(`SELECT status AS s, count(*)::int AS n FROM traces WHERE created_at > $1::timestamptz GROUP BY 1`, [since])).map((r) => [r.s, r.n]));
      const last = (await db.query(`SELECT status, http_status, error, created_at FROM traces WHERE status <> 'ok' ORDER BY id DESC LIMIT 1`))[0];
      if (last) info.last_trace_problem = { status: last.status, http: last.http_status, error: last.error, at: last.created_at };
    } catch { info.stats = 'unavailable'; }
  }
  return Response.json(info);
}
