import { timingSafeEqual } from 'node:crypto';
import { handleCors } from '../../_lib/passkeyServer.js';
import { handleProcessFeedbackQueue } from './processFeedbackQueueHandler.js';
import { handleProcessFollowupReminders } from './followupRemindersHandler.js';

export function isAuthorizedCron(req) {
  const secret = (process.env.WHATSAPP_CRON_SECRET || process.env.CRON_SECRET || '').trim();
  if (!secret) return false;

  const authHeader = String(req.headers?.authorization || '');
  if (!authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice(7).trim();
  if (!provided || provided.length !== secret.length) return false;

  return timingSafeEqual(Buffer.from(provided), Buffer.from(secret));
}

function createCaptureRes() {
  const captured = { statusCode: 200, headers: {}, body: null };
  return {
    captured,
    setHeader(k, v) {
      captured.headers[k] = v;
    },
    status(code) {
      captured.statusCode = code;
      return this;
    },
    json(payload) {
      captured.body = payload;
      return this;
    },
    send(payload) {
      captured.body = payload;
      return this;
    },
    end() {
      return this;
    }
  };
}

/**
 * Dedicated cron worker endpoint for WhatsApp automation:
 *   POST|GET /api/whatsapp/cron?job=feedback|followup|both
 *   (or JSON body `{ "job": "feedback" | "followup" | "both" }`)
 *
 * Strictly requires `Authorization: Bearer <WHATSAPP_CRON_SECRET|CRON_SECRET>`.
 * Defaults to `job=feedback` for compatibility.
 */
export async function handleWhatsAppCron(req, res, deps = {}) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!isAuthorizedCron(req)) {
    return res.status(401).json({ error: 'Unauthorized cron request.' });
  }

  const job = String(req.body?.job || req.query?.job || 'feedback').trim().toLowerCase();
  if (job !== 'feedback' && job !== 'followup' && job !== 'both') {
    return res.status(400).json({ error: `Invalid cron job: "${job}". Expected feedback, followup, or both.` });
  }

  if (job === 'followup') {
    return handleProcessFollowupReminders(req, res, deps);
  }

  if (job === 'feedback') {
    const feedbackReq = {
      ...req,
      body: { ...(req.body && typeof req.body === 'object' ? req.body : {}), job: 'feedback' },
      query: { ...(req.query && typeof req.query === 'object' ? req.query : {}), job: 'feedback' }
    };
    return handleProcessFeedbackQueue(feedbackReq, res, deps);
  }

  // job === 'both': run feedback queue then follow-up reminders and return combined summary
  const feedbackCapture = createCaptureRes();
  const feedbackReq = {
    ...req,
    body: { ...(req.body && typeof req.body === 'object' ? req.body : {}), job: 'feedback' },
    query: { ...(req.query && typeof req.query === 'object' ? req.query : {}), job: 'feedback' }
  };
  await handleProcessFeedbackQueue(feedbackReq, feedbackCapture, deps);

  const followupCapture = createCaptureRes();
  await handleProcessFollowupReminders(req, followupCapture, deps);

  const feedbackOk = feedbackCapture.captured.statusCode >= 200 && feedbackCapture.captured.statusCode < 300;
  const followupOk = followupCapture.captured.statusCode >= 200 && followupCapture.captured.statusCode < 300;
  const overallStatus = feedbackOk && followupOk ? 200 : 207;

  return res.status(overallStatus).json({
    ok: feedbackOk && followupOk,
    job: 'both',
    feedback: {
      status: feedbackCapture.captured.statusCode,
      ...(feedbackCapture.captured.body && typeof feedbackCapture.captured.body === 'object'
        ? feedbackCapture.captured.body
        : { result: feedbackCapture.captured.body })
    },
    followup: {
      status: followupCapture.captured.statusCode,
      ...(followupCapture.captured.body && typeof followupCapture.captured.body === 'object'
        ? followupCapture.captured.body
        : { result: followupCapture.captured.body })
    }
  });
}
