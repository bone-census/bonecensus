// Only the Worker's scheduled handler invokes this Durable Object binding. Its
// globally unique instance serializes external I/O; no Sheet facts enter storage.
import { sheetsClient, SCOPE_WRITE } from '../../shared/google.js';
import { applyDecisions, digest } from './decide.js';
import { dispatchBuild, purgeContacts } from './services.js';

// Accept the legacy hourly event while Cloudflare propagates the new schedule;
// only the half-hourly backstop is configured in wrangler.toml.
const BACKSTOP_CRONS = ['7,37 * * * *', '7 * * * *'];

export class DecisionCoordinator {
  constructor(state, env) {
    this.env = env;
    this.queue = Promise.resolve();
  }

  async run(cron) {
    const env = this.env;
    if (BACKSTOP_CRONS.includes(cron)) {
      const built = await dispatchBuild(env, 'half-hourly backstop');
      console.log('backstop build', built);
      return { built };
    }
    const sheet = sheetsClient({ sa: JSON.parse(env.GOOGLE_SA_WRITE), scope: SCOPE_WRITE,
      spreadsheetId: env.SHEET_ID, base: env.SHEETS_BASE || undefined, tokenUrl: env.GOOGLE_TOKEN_URL || undefined });
    if (cron === '0 8 * * *') {
      const d = await digest(sheet, env);
      console.log('digest', JSON.stringify(d), 'purge', await purgeContacts(env));
      return d;
    }
    const r = await applyDecisions(sheet, env);
    console.log('decisions', JSON.stringify({ applied: r.applied.length, blocked: r.blocked.length, sources_added: r.sources_added }));
    if (r.applied.length) console.log('build', await dispatchBuild(env, `${r.applied.length} decision(s)`));
    return r;
  }

  async fetch(req) {
    if (req.method !== 'POST' || new URL(req.url).pathname !== '/run') return new Response('Not found', { status: 404 });
    let cron;
    try { ({ cron } = await req.json()); } catch { return new Response('Bad request', { status: 400 }); }
    if (!['*/10 * * * *', ...BACKSTOP_CRONS, '0 8 * * *'].includes(cron)) return new Response('Bad request', { status: 400 });
    // Do not hold blockConcurrencyWhile across network requests (its 30s limit).
    // A rejected run must release the queue so the next cron can recover.
    const operation = this.queue.then(() => this.run(cron));
    this.queue = operation.catch(() => {});
    try {
      return new Response(JSON.stringify(await operation), { headers: { 'content-type': 'application/json' } });
    } catch (e) {
      console.error('coordinated cron failed:', e.message);
      return new Response('Decision run failed; next cron will recheck the Sheet.', { status: 502 });
    }
  }
}
