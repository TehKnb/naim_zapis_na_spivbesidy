import { timingSafeEqual } from 'node:crypto';
import { after, NextResponse } from 'next/server';
import { ApiFailure } from '@/lib/api-failure';
import { handleAgentResponse, logAgentEvent, syncAcceptedCard } from '@/lib/agent-service';
import { refreshAfterCall } from '@/lib/callback-service';
import { isVoiceAgentPaused } from '@/lib/config';
import { sendDiscord } from '@/lib/discord';
import { errorResponse } from '@/lib/server-route';
import { TZ } from '@/lib/time';
import { DateTime } from 'luxon';

export const dynamic = 'force-dynamic';

/**
 * Відповідь голосового агента після дзвінка кандидату.
 *   POST /api/webhooks/voice-agent
 *   { "card_id": 12345, "confirmed": true, "status_id": 31, "interview_at": "2026-12-04T12:00:00+02:00" }
 * card_id — ID картки KeyCRM; confirmed — чи підходить кандидату час співбесіди; status_id — необов'язково (у журнал);
 * interview_at — необов'язково: час, який агент назвав кандидату (без зміщення — київський).
 * На паузі (VOICE_AGENT_PAUSED, див. lib/config.ts) запит лише записується в журнал: 200 і result = paused.
 * Без авторизації адмінпанелі. Якщо задано VOICE_AGENT_WEBHOOK_TOKEN — потрібен ?token=… в адресі.
 */
const YES = new Set(['true', '1', 'yes', 'так', 'y', 'confirmed']);
const NO = new Set(['false', '0', 'no', 'ні', 'n', 'declined']);

function parseBool(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v === 1 ? true : v === 0 ? false : null;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    return YES.has(s) ? true : NO.has(s) ? false : null;
  }
  return null;
}

/** Час, який агент назвав кандидату. Нерозпізнаний — null (тоді орієнтуємось на картку). */
function parseTold(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  let d = DateTime.fromISO(v.trim(), { zone: TZ });
  if (!d.isValid) d = DateTime.fromSQL(v.trim(), { zone: TZ });
  return d.isValid ? d.toUTC().toISO() : null;
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const type = req.headers.get('content-type') ?? '';
  const text = await req.text();
  if (type.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(text));
  try {
    const b = text ? JSON.parse(text) : {};
    return b && typeof b === 'object' && !Array.isArray(b) ? b : {};
  } catch {
    await logAgentEvent({ cardId: '', confirmed: null, statusId: null, payload: { raw: text.slice(0, 2000) }, result: 'invalid', details: { error: 'INVALID_JSON' } });
    throw new ApiFailure(400, 'INVALID_JSON', 'Тіло запиту має бути JSON: {"card_id": 123, "confirmed": true}');
  }
}

function checkToken(req: Request) {
  const expected = process.env.VOICE_AGENT_WEBHOOK_TOKEN?.trim();
  if (!expected) return;
  const got = new URL(req.url).searchParams.get('token') ?? '';
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new ApiFailure(401, 'INVALID_TOKEN', 'Невірний token у адресі webhook.');
}

export async function POST(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    checkToken(req);
    body = await readBody(req);
    const rawCard = body.card_id ?? body.cardId;
    const cardId = typeof rawCard === 'string' || typeof rawCard === 'number' ? String(rawCard).trim() : '';
    const confirmed = parseBool(body.confirmed);
    const statusNum = Number(body.status_id ?? body.statusId);
    const statusId = Number.isInteger(statusNum) && statusNum > 0 ? statusNum : null;

    const fields: Record<string, string> = {};
    if (!/^\d{1,12}$/.test(cardId)) fields.card_id = 'Потрібен ID картки KeyCRM (число)';
    if (confirmed === null) fields.confirmed = 'Потрібне значення true або false';
    if (Object.keys(fields).length) {
      await logAgentEvent({ cardId, confirmed, statusId, payload: body, result: 'invalid', details: fields });
      throw new ApiFailure(400, 'VALIDATION_ERROR', Object.values(fields).join('; '), { fields });
    }

    // Пауза: нічого не змінюємо ні в базі, ні в KeyCRM. Код 200, щоб агент не повторював запит
    if (isVoiceAgentPaused()) {
      const result = { ok: true, result: 'paused', card_id: cardId, message: 'Обробку відповідей агента тимчасово вимкнено — запит записано в журнал, нічого не змінено.' };
      await logAgentEvent({ cardId, confirmed, statusId, payload: body, result: 'paused', details: result });
      return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
    }

    const rawTold = body.interview_at ?? body.interviewAt;
    const told = parseTold(rawTold);
    if (rawTold && !told) console.error(`[agent] картка ${cardId}: не розпізнано interview_at`);
    const { result, syncCard, refreshCard, alert } = await handleAgentResponse(cardId, confirmed!, told);
    await logAgentEvent({ cardId, confirmed, statusId, payload: body, result: result.result, details: { ...result, ...(rawTold && !told ? { interview_at_ignored: true } : {}) } });

    // Час підтвердженої співбесіди → картка KeyCRM. Після відповіді агенту, бо KeyCRM застосовує зміну
    // із затримкою і запис перевіряється перечитуванням картки
    if (syncCard) {
      after(async () => {
        try {
          const r = await syncAcceptedCard(cardId);
          await logAgentEvent({ cardId, confirmed, statusId, payload: {}, result: 'next_contact', details: r });
        } catch (e) {
          console.error(`[next_contact] картка ${cardId}:`, e instanceof Error ? e.message : e);
          await logAgentEvent({ cardId, confirmed, statusId, payload: {}, result: 'next_contact_error', details: { error: e instanceof Error ? e.message : String(e) } });
        }
      });
    }

    // «Ні» або не додзвонився: дата в картці має лишатись актуальною для повторного дзвінка
    if (refreshCard) after(() => refreshAfterCall(cardId));

    // Потрібне рішення менеджера → Discord
    if (alert) {
      after(async () => {
        const text = alert.filter(Boolean).join('\n');
        try {
          await sendDiscord(alert);
          await logAgentEvent({ cardId, confirmed, statusId, payload: {}, result: 'alert', details: { text } });
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          console.error(`[alert] картка ${cardId}:`, error);
          await logAgentEvent({ cardId, confirmed, statusId, payload: {}, result: 'alert_error', details: { error, text } });
        }
      });
    }
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return errorResponse(e);
  }
}
