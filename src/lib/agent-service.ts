/**
 * Відповідь голосового агента (лише сервер).
 *
 * Workflow бронювання (n8n) лише пропонує ліду сеанс: пише час у картку KeyCRM і запам'ятовує пропозицію
 * (interview_offers). Місця вона не займає і на платформі не показується.
 * Агент дзвонить і надсилає результат на /api/webhooks/voice-agent:
 *   confirmed = true  → лід з'являється в сеансі підтвердженим записом, час пишеться в «Час наступного контакту»
 *                       (після відповіді агенту, syncAcceptedCard). Статус картки переводить агент;
 *   confirmed = false → («ні» або не додзвонився) дата в картці лишається для повторного дзвінка,
 *                       її актуальність підтримує callback-service.ts.
 *
 * На який час погодився лід: interview_at із запиту агента, якщо є; інакше дата в картці; інакше остання пропозиція.
 * Той самий час можуть почути кілька лідів, тому «так» приймається і понад ліміт сеансу — до OVERBOOK_SEATS зайвих місць.
 * Далі, а також коли сеанс закрили, перенесли чи він почався, рішення за менеджером: сповіщення в Discord.
 */
import { DateTime } from 'luxon';
import { ApiFailure } from './api-failure';
import { DATE_CHANGE_GRACE_MINUTES, OVERBOOK_SEATS } from './config';
import { query, transaction, type Tx } from './db';
import { cardInterviewIso, cardName, cardPhone, cardPipelineId, clearInterviewTime, fetchCard, sameMinute, writeInterviewTime, writeNextContact, type KeycrmCard } from './keycrm';
import { TZ } from './time';

export type AgentResultCode = 'confirmed' | 'already_confirmed' | 'declined' | 'kept_confirmed' | 'needs_manager' | 'no_booking';

export interface AgentResult {
  ok: true;
  result: AgentResultCode;
  card_id: string;
  message: string;
  session?: { id: string; name: string; start_date: string };
  /** Чому потрібен менеджер (result = needs_manager). */
  reason?: string;
}

export interface AgentOutcome {
  result: AgentResult;
  /** Після відповіді агенту: записати в картку час підтвердженої співбесіди. */
  syncCard?: boolean;
  /** Після відповіді агенту: перевірити дату в картці для повторного дзвінка. */
  refreshCard?: boolean;
  /** Після відповіді агенту: сповістити менеджерів у Discord. */
  alert?: string[];
}

interface Row {
  id: number;
  name: string;
  phone: string;
  session_id: string;
  registration_status: string;
  keycrm_sync: string;
  cancel_reason: string;
  session_name: string;
  start_date: Date;
}

interface OfferRow {
  id: number;
  name: string;
  phone: string;
  session_id: string;
  start_date: Date;
  status: 'Pending' | 'Accepted' | 'Declined' | 'Replaced' | 'NeedsManager';
  reason: string;
  keycrm_sync: 'Pending' | 'Synced' | 'Failed';
  replaced_start: Date | null;
  replaced_at: Date | null;
}

interface SessionRow {
  session_id: string;
  session_name: string;
  start_date: Date;
  max_participants: number;
  status: string;
}

const iso = (d: Date) => new Date(d).toISOString();
const kyiv = (d: Date) => DateTime.fromJSDate(new Date(d)).setZone(TZ).toFormat('dd.LL.yyyy HH:mm');
const errText = (e: unknown) => `${new Date().toISOString()} KeyCRM: ${e instanceof Error ? e.message : String(e)}`.slice(0, 1600);
const view = (r: { session_id: string; session_name: string; start_date: Date }) => ({ id: r.session_id, name: r.session_name, start_date: iso(r.start_date) });

const lead = (cardId: string, p?: { name: string; phone: string }) => [
  p ? `**Лід:** ${[p.name, p.phone].filter(Boolean).join(' · ') || '—'}` : '',
  `**Картка KeyCRM:** ${cardId}`,
];
const HOW_TO_ADD = 'переведіть картку у «Запросили на 1 тур» і додайте ліда на сеанс в адмінпанелі';

/**
 * Обробляє відповідь агента. Повторний запит з тими самими даними безпечний.
 * told — час, який агент назвав кандидату (interview_at), якщо він його передає.
 */
export async function handleAgentResponse(cardId: string, confirmed: boolean, told: string | null = null): Promise<AgentOutcome> {
  if (!confirmed) return decline(cardId);
  let card: KeycrmCard | null = null;
  try {
    card = await fetchCard(cardId);
  } catch (e) {
    // Без картки спираємось на interview_at і запам'ятовану пропозицію
    console.error(`[agent] картка ${cardId}:`, e instanceof Error ? e.message : e);
  }
  return accept(cardId, told, card);
}

/** Записи й остання пропозиція картки під блокуванням (спершу картка, потім сеанси — той самий порядок, що й у ручному записі). */
async function lockCard(tx: Tx, cardId: string) {
  await tx.query('SELECT interview_lock_card($1)', [cardId]);
  const rows = (
    await tx.query<Row>(
      `SELECT p.id, p.name, p.phone, p.session_id, p.registration_status, p.keycrm_sync, p.cancel_reason, s.session_name, s.start_date
         FROM interview_participants p JOIN interview_sessions s USING (session_id)
        WHERE p.keycrm_id = $1 ORDER BY p.id`,
      [cardId],
    )
  ).rows;
  // Записи на сеанси, що вже почались, — завершені: агент стосується лише майбутньої співбесіди
  const active = rows.filter((r) => r.registration_status !== 'Cancelled' && new Date(r.start_date).getTime() > Date.now());
  const offer = (await tx.query<OfferRow>('SELECT * FROM interview_offers WHERE keycrm_id = $1 ORDER BY id DESC LIMIT 1', [cardId])).rows[0];
  return { rows, active, offer };
}

const lockSessions = async (tx: Tx, ids: string[]) =>
  (await tx.query<SessionRow>('SELECT session_id, session_name, start_date, max_participants, status FROM interview_sessions WHERE session_id = ANY($1::text[]) ORDER BY id FOR UPDATE', [ids])).rows;

/** Заповнені сеанси, де учасників стало менше за ліміт, знову відкриті (із запасом учасників може лишитись не менше ліміту). */
export const reopenSessions = (tx: Tx, ids: string[]) =>
  tx.query(
    `UPDATE interview_sessions s SET status = 'Open'
      WHERE s.session_id = ANY($1::text[]) AND s.status = 'Full'
        AND (SELECT count(*) FROM interview_participants p WHERE p.session_id = s.session_id AND p.registration_status <> 'Cancelled') < s.max_participants`,
    [ids],
  );

// ---------- «Так» ----------

async function accept(cardId: string, told: string | null, card: KeycrmCard | null): Promise<AgentOutcome> {
  return transaction(async (tx): Promise<AgentOutcome> => {
    const base = { ok: true as const, card_id: cardId };
    const { rows, active, offer } = await lockCard(tx, cardId);
    if (active.length) return { result: { ...base, result: 'already_confirmed', message: 'Співбесіду вже було підтверджено раніше.', session: view(active[active.length - 1]) }, syncCard: true };
    if (offer?.status === 'NeedsManager') return needsManager(cardId, offer.start_date, offer.reason);

    const pending = offer?.status === 'Pending' ? offer : undefined;
    const person = card ? { name: cardName(card), phone: cardPhone(card) } : offer ?? rows[rows.length - 1];
    /** Рішення за менеджером: пропозиція більше не діє, повторне «так» другого сповіщення не дасть. */
    const toManager = async (reason: string, at: Date, s?: SessionRow, count?: number) => {
      if (pending) await tx.query("UPDATE interview_offers SET status = 'NeedsManager', reason = $2, answered_at = now() WHERE id = $1", [pending.id, reason]);
      return needsManager(cardId, at, reason, { person, s, count, pending });
    };

    if (!told && pending?.replaced_at && pending.replaced_start && Date.now() - new Date(pending.replaced_at).getTime() < DATE_CHANGE_GRACE_MINUTES * 60_000) {
      return toManager('date_changed', pending.start_date);
    }

    const cardIso = card ? cardInterviewIso(card) : null;
    const want = told ?? cardIso ?? (pending ? iso(pending.start_date) : null);
    if (!want) {
      return {
        result: { ...base, result: 'no_booking', message: 'Невідомо, на який час погодився кандидат: дати немає ні в запиті, ні в картці. Нічого не змінено, менеджера сповіщено.' },
        alert: ['⚠️ **Лід погодився, але його не записано на співбесіду**', '**Причина:** невідомо, на який час: у картці немає дати співбесіди, і система її не пропонувала.', `**Що робити:** уточніть час у ліда, потім ${HOW_TO_ADD}.`, ...lead(cardId, person)],
      };
    }

    let sessionId = pending && sameMinute(want, pending.start_date) ? pending.session_id : undefined;
    if (!sessionId) {
      // Час не з нашої пропозиції (поставив менеджер чи інша автоматизація): шукаємо сеанс цієї воронки на цей час
      const pipelineId = card ? cardPipelineId(card) : null;
      const [found] = (
        await tx.query<{ session_id: string }>(
          `SELECT s.session_id FROM interview_sessions s
            WHERE date_trunc('minute', s.start_date) = date_trunc('minute', $1::timestamptz)
              AND s.pipeline_id = COALESCE($2::int, (SELECT pipeline_id FROM interview_sessions WHERE session_id = $3))
            ORDER BY (s.status = 'Closed'), (SELECT count(*) FROM interview_participants p WHERE p.session_id = s.session_id AND p.registration_status <> 'Cancelled') - s.max_participants, s.id LIMIT 1`,
          [want, pipelineId, pending?.session_id ?? null],
        )
      ).rows;
      if (!found) return toManager('no_session', new Date(want));
      sessionId = found.session_id;
    }

    const [s] = await lockSessions(tx, [sessionId]);
    const count = (await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM interview_participants WHERE session_id = $1 AND registration_status <> 'Cancelled'", [s.session_id])).rows[0].n;
    const reason = !sameMinute(s.start_date, want) ? 'session_moved'
      : new Date(s.start_date).getTime() <= Date.now() ? 'session_past'
      : s.status === 'Closed' ? 'session_closed'
      : count >= s.max_participants + OVERBOOK_SEATS ? 'overflow'
      : '';
    if (reason) return toManager(reason, new Date(want), s, count);

    const synced = card ? !!cardIso && sameMinute(cardIso, s.start_date) : pending?.keycrm_sync === 'Synced' && pending.session_id === s.session_id;
    await tx.query(
      `INSERT INTO interview_participants (keycrm_id, name, phone, session_id, registration_status, confirmed_at, keycrm_sync, sync_error)
       VALUES ($1, $2, $3, $4, 'Confirmed', now(), $5, '')`,
      [cardId, person?.name ?? '', person?.phone ?? '', s.session_id, synced ? 'Synced' : 'Pending'],
    );
    if (pending) await tx.query('UPDATE interview_offers SET status = $2, answered_at = now() WHERE id = $1', [pending.id, pending.session_id === s.session_id ? 'Accepted' : 'Replaced']);
    if (s.status === 'Open' && count + 1 >= s.max_participants) await tx.query("UPDATE interview_sessions SET status = 'Full' WHERE session_id = $1", [s.session_id]);
    return { result: { ...base, result: 'confirmed', message: 'Співбесіду підтверджено, кандидата записано.', session: view(s) }, syncCard: true };
  });
}

/** Лід погодився, але записати його на цей час не можна. На інший час не переносимо. Без info — повторне «так», сповіщення вже було. */
function needsManager(cardId: string, at: Date, reason: string, info?: { person?: { name: string; phone: string }; s?: SessionRow; count?: number; pending?: OfferRow }): AgentOutcome {
  const { person, s, count, pending } = info ?? {};
  const text: Record<string, string> = {
    overflow: s ? `на сеансі вже ${count} учасників при ліміті ${s.max_participants} (запас +${OVERBOOK_SEATS} вичерпано)` : '',
    session_closed: 'сеанс закрито',
    session_past: 'сеанс уже почався',
    session_moved: s ? `сеанс перенесено на ${kyiv(s.start_date)}` : '',
    no_session: 'у цій воронці немає сеансу на цей час',
    date_changed: pending?.replaced_start ? `дату в картці щойно змінено з ${kyiv(pending.replaced_start)} на ${kyiv(pending.start_date)}, тож невідомо, який час назвав агент` : '',
  };
  return {
    result: { ok: true, card_id: cardId, result: 'needs_manager', reason, message: 'Кандидат погодився, але записати його автоматично не можна. Менеджера сповіщено, запис не створено.' },
    alert: info && ['⚠️ **Лід погодився, але його не записано на співбесіду**', reason === 'date_changed' ? '' : `**Час, на який погодився:** ${kyiv(at)}`, `**Причина:** ${text[reason]}.`,
      `**Що робити:** домовтеся з лідом про час, потім ${HOW_TO_ADD}.${reason === 'overflow' ? ' Щоб додати на заповнений сеанс, спершу збільште максимум учасників.' : ''}`, ...lead(cardId, person)],
  };
}

// ---------- «Ні» або не додзвонився ----------

async function decline(cardId: string): Promise<AgentOutcome> {
  return transaction(async (tx): Promise<AgentOutcome> => {
    const base = { ok: true as const, card_id: cardId };
    const { active, offer } = await lockCard(tx, cardId);
    if (active.length) {
      // false означає і «ні», і «не додзвонився», тож підтверджений запис сам не знімається
      const main = active[active.length - 1];
      const told = (await tx.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM interview_agent_events WHERE keycrm_id = $1 AND result = 'kept_confirmed' AND created_at > (SELECT created_at FROM interview_participants WHERE id = $2)", [cardId, main.id])).rows[0].n;
      return {
        result: { ...base, result: 'kept_confirmed', message: 'Кандидат має підтверджений запис — його не змінено.', session: view(main) },
        alert: told ? undefined : ['⚠️ **Агент передав «ні» щодо записаного ліда**', `**Співбесіда:** ${kyiv(main.start_date)}`, '**Пояснення:** лід відмовився або агент не додзвонився. Запис лишився без змін.',
          '**Що робити:** якщо лід не прийде, приберіть його зі співбесіди в адмінпанелі.', ...lead(cardId, main)],
      };
    }
    if (offer?.status === 'Pending') await tx.query('UPDATE interview_offers SET answered_at = now() WHERE id = $1', [offer.id]);
    return { result: { ...base, result: 'declined', message: 'Відповідь записано. Дату для повторного дзвінка система підтримує в картці сама.' }, refreshCard: true };
  });
}

// ---------- Картка KeyCRM ----------

/** Який час зараз має бути в картці: запис на майбутню співбесіду або пропозиція, що чекає відповіді. */
async function currentCardTime(cardId: string): Promise<string | null> {
  const [row] = await query<{ start_date: Date }>(
    `SELECT start_date FROM (
       SELECT 0 AS pri, p.id, s.start_date FROM interview_participants p JOIN interview_sessions s USING (session_id)
        WHERE p.keycrm_id = $1 AND p.registration_status <> 'Cancelled' AND s.start_date > now()
       UNION ALL
       SELECT 1, o.id, o.start_date FROM interview_offers o WHERE o.keycrm_id = $1 AND o.status = 'Pending' AND o.start_date > now()) t
      ORDER BY pri, id DESC LIMIT 1`,
    [cardId],
  );
  return row ? iso(row.start_date) : null;
}

/** Очищає поле співбесіди, якщо лід ніде не записаний і новий час йому не запропоновано. */
export async function clearCardTime(cardId: string): Promise<void> {
  if (await currentCardTime(cardId)) return;
  await clearInterviewTime(cardId);
  // Очищення триває кілька секунд: якщо за цей час з'явився новий запис чи пропозиція — повертаємо час
  const now = await currentCardTime(cardId);
  if (now) await writeInterviewTime(cardId, now);
}

/**
 * Після «так»: час співбесіди → «Час наступного контакту» (і поле співбесіди, якщо раніше воно не записалося).
 * Запис перевіряється ще раз, бо за час очікування його могли змінити.
 */
export async function syncAcceptedCard(cardId: string): Promise<{ written: string } | { skipped: string }> {
  const [row] = await query<{ id: number; start_date: Date; keycrm_sync: string }>(
    `SELECT p.id, p.keycrm_sync, s.start_date FROM interview_participants p JOIN interview_sessions s USING (session_id)
      WHERE p.keycrm_id = $1 AND p.registration_status = 'Confirmed' AND s.start_date > now()
      ORDER BY p.id DESC LIMIT 1`,
    [cardId],
  );
  if (!row) return { skipped: 'Підтвердженого запису вже немає' };
  if (row.keycrm_sync !== 'Synced') {
    try {
      await writeInterviewTime(cardId, iso(row.start_date));
      await query("UPDATE interview_participants SET keycrm_sync = 'Synced', sync_error = '' WHERE id = $1 AND registration_status <> 'Cancelled'", [row.id]);
    } catch (e) {
      await query("UPDATE interview_participants SET keycrm_sync = 'Failed', sync_error = $2 WHERE id = $1 AND registration_status <> 'Cancelled'", [row.id, errText(e)]);
      throw e;
    }
  }
  return { written: await writeNextContact(cardId, iso(row.start_date)) };
}

/** Запис у журнал запитів агента. Помилка журналу не ламає обробку. */
export async function logAgentEvent(e: { cardId: string; confirmed: boolean | null; statusId: number | null; payload: unknown; result: string; details?: unknown }) {
  try {
    await query(
      'INSERT INTO interview_agent_events (keycrm_id, confirmed, status_id, payload, result, details) VALUES ($1, $2, $3, $4, $5, $6)',
      [e.cardId, e.confirmed, e.statusId, JSON.stringify(e.payload ?? {}), e.result, JSON.stringify(e.details ?? {})],
    );
  } catch (err) {
    console.error('[agent] не вдалося записати журнал:', err instanceof Error ? err.message : err);
  }
}
