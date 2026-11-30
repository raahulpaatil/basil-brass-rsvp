export const dynamic = 'force-dynamic';
export async function GET() {
  return Response.json({
    app: 'basil-brass-rsvp',
    commit: process.env.VERCEL_GIT_COMMIT_SHA ?? 'local',
    repo: process.env.VERCEL_GIT_REPO_OWNER && process.env.VERCEL_GIT_REPO_SLUG ? `https://github.com/${process.env.VERCEL_GIT_REPO_OWNER}/${process.env.VERCEL_GIT_REPO_SLUG}` : null,
    email_mode: (process.env.EMAIL_MODE || 'log').toLowerCase(),
    llm: process.env.GEMINI_API_KEY ? 'gemini' : 'rules-only',
    db: process.env.DATABASE_URL ? 'configured' : 'missing',
  });
}
