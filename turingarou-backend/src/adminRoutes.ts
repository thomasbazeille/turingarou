import express from 'express';
import { timingSafeEqual } from 'crypto';
import { LIVE_DEFAULTS, liveSettings, patchLiveSettings } from './game/liveSettings.js';

/** What the routes need from the server: the token, and how a live llmPool spec is checked and put in use. */
export interface AdminDeps<P> {
  token: () => string | undefined;
  poolFor: (spec: string) => { pool: P } | { error: string };
  usePool: (pool: P) => void;
  describePool: () => string;
  log: (line: string) => void;
}

/**
 * GET / POST /admin/settings: the live settings (liveSettings.ts), changed without a redeploy. With no ADMIN_TOKEN the
 * routes answer 404; the token is sent as « Authorization: Bearer <token> ».
 */
export function registerAdminRoutes<P>(app: express.Express, deps: AdminDeps<P>): void {
  const gate = (req: express.Request, res: express.Response): boolean => {
    const want = deps.token()?.trim();
    if (!want) {
      res.status(404).end();
      return false;
    }
    const got = Buffer.from((req.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim());
    const ok = got.length === Buffer.byteLength(want) && timingSafeEqual(got, Buffer.from(want));
    if (!ok) res.status(401).json({ error: 'unauthorized' });
    return ok;
  };
  app.get('/admin/settings', (req, res) => {
    if (!gate(req, res)) return;
    res.json({ settings: liveSettings(), defaults: LIVE_DEFAULTS, pool: deps.describePool() });
  });
  app.post('/admin/settings', (req, res) => {
    if (!gate(req, res)) return;
    const body = req.body as Record<string, unknown> | undefined;
    let pool: P | null = null;
    if (body && typeof body === 'object' && typeof body.llmPool === 'string') {
      const p = deps.poolFor(body.llmPool.trim());
      if ('error' in p) return res.status(400).json({ ok: false, errors: [p.error] });
      pool = p.pool;
    }
    const r = patchLiveSettings(body);
    if (!r.ok) return res.status(400).json(r);
    if (pool !== null && r.changed.includes('llmPool')) deps.usePool(pool);
    if (r.changed.length) {
      deps.log(`[settings] changed ${r.changed.map((k) => `${k}=${JSON.stringify(r.settings[k as keyof typeof r.settings])}`).join(', ')}`);
    }
    res.json({ ...r, pool: deps.describePool() });
  });
}
