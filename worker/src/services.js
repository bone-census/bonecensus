// Outbound calls from the Worker. Every base URL can be overridden for tests; production uses the defaults.
// Failures return false or throw generic errors without response bodies (no row contents or emails in logs).

export async function turnstileOk(env, token, ip) {
  if (!token) return false;
  const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
  if (ip) form.set('remoteip', ip);
  try {
    const r = await fetch(env.TURNSTILE_VERIFY_URL || 'https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    return r.ok && (await r.json()).success === true;
  } catch { return false; }
}

// Supabase table claim_contacts: the only place a contributor's email is stored (owner decision 1).
const sbHeaders = env => {
  const h = { apikey: env.SUPABASE_SERVICE_KEY, 'content-type': 'application/json' };
  // Legacy service_role keys are JWTs and also go in Authorization; new sb_secret_ keys go in apikey only.
  if (!String(env.SUPABASE_SERVICE_KEY).startsWith('sb_')) h.authorization = `Bearer ${env.SUPABASE_SERVICE_KEY}`;
  return h;
};
export async function saveContact(env, row) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return false;
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/claim_contacts`, { method: 'POST', headers: { ...sbHeaders(env), prefer: 'return=minimal' }, body: JSON.stringify(row) });
  return r.ok;
}
// Retention: delete contact details older than 12 months (privacy page). Called by the daily cron.
export async function purgeContacts(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return false;
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/purge_old_claim_contacts`, { method: 'POST', headers: sbHeaders(env), body: '{}' });
  return r.ok;
}
export async function getContact(env, claimId) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return null;
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/claim_contacts?claim_id=eq.${encodeURIComponent(claimId)}&select=claim_id,email,notified_at`, { headers: sbHeaders(env) });
  if (!r.ok) return null;
  return (await r.json())[0] || null;
}
export async function markNotified(env, claimId) {
  await fetch(`${env.SUPABASE_URL}/rest/v1/claim_contacts?claim_id=eq.${encodeURIComponent(claimId)}`, { method: 'PATCH', headers: { ...sbHeaders(env), prefer: 'return=minimal' }, body: JSON.stringify({ notified_at: new Date().toISOString() }) });
}

export async function sendEmail(env, { to, subject, text }) {
  if (!env.RESEND_API_KEY || !to || !env.MAIL_FROM) return false;
  try {
    const r = await fetch((env.RESEND_BASE || 'https://api.resend.com') + '/emails', {
      method: 'POST', headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, text }),
    });
    return r.ok;
  } catch { return false; }
}

// Starts the GitHub Actions build. The token needs Actions: read and write on the one repository, nothing else.
export async function dispatchBuild(env, reason) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return false;
  try {
    const r = await fetch(`${env.GITHUB_API || 'https://api.github.com'}/repos/${env.GITHUB_REPO}/actions/workflows/${env.GITHUB_WORKFLOW || 'build.yml'}/dispatches`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'bone-census-inbox', 'content-type': 'application/json' },
      body: JSON.stringify({ ref: env.GITHUB_REF || 'main', inputs: { reason: String(reason).slice(0, 60) } }),
    });
    return r.status === 204;
  } catch { return false; }
}
