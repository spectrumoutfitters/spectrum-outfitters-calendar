import express from 'express';
import { authenticateToken, requireAdmin } from '../middleware/auth.js';
import {
  getGoogleCalendarConfig,
  getGoogleOAuthScopesNormalized,
  getAuthUrl,
  handleOAuthCallback,
  pullChangesFromGoogle,
  disconnectGoogleCalendar,
  listCalendars,
  setCalendarId,
  setSyncCalendarIds,
  googleCalendarPullFailed,
  removeStaleGoogleSourcedScheduleEntries
} from '../utils/googleCalendarService.js';

const router = express.Router();

function firstQueryParam(val) {
  if (val == null) return undefined;
  const v = Array.isArray(val) ? val[0] : val;
  const s = typeof v === 'string' ? v.trim() : '';
  return s ? s : undefined;
}

/** Where the SPA runs (OAuth popup notifies opener on this origin). */
function oauthPostMessageTargetOrigin() {
  const raw = (process.env.FRONTEND_URL || process.env.PUBLIC_FRONTEND_ORIGIN || '').trim();
  if (raw) {
    try {
      const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
      return new URL(withProto).origin;
    } catch {
      /* fall through */
    }
  }
  const port = process.env.FRONTEND_PORT || 5173;
  const useHttpsLocal = process.env.FRONTEND_USE_HTTPS === '1';
  return `${useHttpsLocal ? 'https' : 'http'}://localhost:${port}`;
}

function oauthFallbackRedirectUrl() {
  const raw = (process.env.FRONTEND_URL || '').trim();
  if (/^https?:\/\//i.test(raw)) {
    return raw.replace(/\/+$/, '');
  }
  const port = process.env.FRONTEND_PORT || 5173;
  const useHttpsLocal = process.env.FRONTEND_USE_HTTPS === '1';
  return `${useHttpsLocal ? 'https' : 'http'}://localhost:${port}`;
}

// Callback does NOT require auth (Google redirects here)
router.get('/callback', async (req, res) => {
  const qerr = firstQueryParam(req.query.error);
  const qh = firstQueryParam(req.query.error_description);
  try {
    if (qerr) {
      let desc = '';
      if (qh) {
        try {
          desc = ` — ${decodeURIComponent(qh)}`;
        } catch {
          desc = ` — ${qh}`;
        }
      }
      throw new Error(`Google OAuth: ${qerr}${desc}`);
    }

    const code = firstQueryParam(req.query.code);
    const state = firstQueryParam(req.query.state);
    const scope = firstQueryParam(req.query.scope);
    await handleOAuthCallback({
      code,
      state,
      scopeFromCallbackQuery: scope || undefined
    });

    const openerTargetOrigin = oauthPostMessageTargetOrigin();
    const openerTargetJs = JSON.stringify(openerTargetOrigin);
    const fallbackJs = JSON.stringify(oauthFallbackRedirectUrl());

    const successHtml =
      `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Google Calendar Connected</title>
    <style>
      body{font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;padding:32px;background:#f9fafb;color:#111827}
      .card{max-inline-size:720px;margin:0 auto;background:white;border:1px solid #e5e7eb;border-radius:12px;padding:24px}
      .ok{font-size:18px;font-weight:700}
      .muted{color:#6b7280;margin-block-start:8px}
      code{background:#f3f4f6;padding:2px 6px;border-radius:6px}
    </style>
  </head>
  <body>
    <div class="card">
      <div class="ok">✅ Google Calendar connected successfully</div>
      <div class="muted">You can close this window — the settings page refreshes automatically when opened from the app.</div>
      <div class="muted">If you don’t see it update, use <code>Refresh</code> near Google Calendar, or <code>Sync Now</code> in schedule.</div>
      <div class="muted" id="closeHint"></div>
    </div>
    <script>
      (function () {
        var target = ${openerTargetJs};
        var fallback = ${fallbackJs};
        try {
          if (window.opener && !window.opener.closed) {
            window.opener.postMessage({ type: 'spectrum_google_calendar_connected' }, target);
            window.close();
            setTimeout(function () {
              var el = document.getElementById('closeHint');
              if (el && !document.hidden)
                el.textContent = 'If this tab stayed open, close it manually and return to the app.';
            }, 320);
          } else {
            window.location.href = fallback;
          }
        } catch (e) {
          window.location.href = fallback;
          console.warn(e);
        }
      })();
    </script>
  </body>
</html>`;

    res.status(200).send(successHtml);
  } catch (error) {
    const safe = String(error?.message || error)
      .replace(/</g, '&lt;')
      .replace(/&/g, '&amp;');
    res.status(400).send(
      `<!doctype html><html><body style="font-family:system-ui;padding:24px;">
          <h2>❌ Google Calendar connection failed</h2>
          <pre style="white-space:pre-wrap;word-break:break-word;">${safe}</pre>
          <p style="margin-top:12px;"><a href="javascript:window.close()">Close this tab</a> and click Connect again in the app.</p>
        </body></html>`
    );
  }
});

// Everything else requires admin
router.use(authenticateToken);
router.use(requireAdmin);

router.get('/status', async (req, res) => {
  try {
    const cfg = await getGoogleCalendarConfig();
    let sync_calendar_ids = null;
    if (cfg.sync_calendar_ids && typeof cfg.sync_calendar_ids === 'string') {
      try {
        const parsed = JSON.parse(cfg.sync_calendar_ids);
        if (Array.isArray(parsed)) sync_calendar_ids = parsed;
      } catch (_) {}
    }
    const oauth = await getGoogleOAuthScopesNormalized();

    res.json({
      connected: cfg.is_connected === 1 && !!cfg.refresh_token,
      calendar_id: cfg.calendar_id || 'primary',
      sync_calendar_ids: sync_calendar_ids,
      last_synced_at: cfg.last_synced_at || null,
      oauth_scopes: oauth.raw,
      has_gmail_send: oauth.has_gmail_send,
      has_sender_identity: oauth.has_sender_identity,
      has_booking_mail: oauth.has_booking_mail
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to get Google Calendar status', details: error.message });
  }
});

router.get('/auth-url', async (req, res) => {
  try {
    const { url } = await getAuthUrl({ userId: req.user?.id });
    res.json({ url });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.post('/disconnect', async (req, res) => {
  try {
    await disconnectGoogleCalendar();
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to disconnect', details: error.message });
  }
});

router.post('/sync-now', async (req, res) => {
  // Allow up to 2 minutes for multi-calendar sync (5+ calendars can take a while)
  req.setTimeout(120000);
  try {
    const result = await pullChangesFromGoogle({ fullSync: true });
    res.json({
      ok: true,
      result: {
        processed: result.processed,
        errors: result.errors
      }
    });
  } catch (error) {
    res.status(500).json({ error: 'Sync failed', details: error.message });
  }
});

// Extra (helps pick the shared calendar)
router.get('/calendars', async (req, res) => {
  try {
    const calendars = await listCalendars();
    res.json({ calendars });
  } catch (error) {
    res.status(500).json({ error: 'Failed to list calendars', details: error.message });
  }
});

router.put('/calendar', async (req, res) => {
  try {
    const { calendar_id } = req.body;
    await setCalendarId(calendar_id);
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.put('/sync-calendars', async (req, res) => {
  try {
    const { calendar_ids } = req.body;
    await setSyncCalendarIds(Array.isArray(calendar_ids) ? calendar_ids : []);
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Re-sync from currently selected calendars, then drop Google-linked rows the pull did not refresh.
// Pull first so a failed Google read cannot wipe approved time off that was already on the schedule.
router.post('/clear-and-resync', async (req, res) => {
  req.setTimeout(120000);
  try {
    const syncStartedAt = new Date().toISOString();
    const result = await pullChangesFromGoogle({ fullSync: true });
    if (googleCalendarPullFailed(result)) {
      const details = result?.ran === false
        ? (result.reason || 'not_connected')
        : (result.errors || []).map((e) => e.message).filter(Boolean).join('; ');
      return res.status(result?.ran === false ? 503 : 502).json({
        error: 'Cleanup/sync failed',
        details: details || 'Google Calendar pull did not complete',
        deleted: 0,
        synced: result?.processed ?? 0,
        errors: result?.errors
      });
    }
    const deleted = await removeStaleGoogleSourcedScheduleEntries(syncStartedAt);
    res.json({
      ok: true,
      deleted,
      synced: result.processed,
      errors: result.errors
    });
  } catch (error) {
    res.status(500).json({ error: 'Cleanup/sync failed', details: error.message });
  }
});

export default router;

