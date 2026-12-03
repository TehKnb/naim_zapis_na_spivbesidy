/**
 * Відповідь голосового агента (лише сервер).
 *
 * Workflow бронювання (n8n) лише пропонує ліду сеанс: пише час у картку KeyCRM і запам'ятовує пропозицію
 * (interview_offers). Місця вона не займає і на платформі не показується.
 * Агент дзвонить і надсилає результат на /api/webhooks/voice-agent:
 *   confirmed = true  → лід з'являється в запропонованому сеансі підтвердженим записом, час пишеться в «Час наступного контакту»
 *                       (після відповіді агенту, syncAcceptedCard). Статус картки переводить агент;
 *   confirmed = false → («ні» або не додзвонився) пропозиція знімається, поле співбесіди в картці очищається.
 *
 * Той самий час можуть почути кілька лідів, тому «так» приймається і понад ліміт сеансу — до OVERBOOK_SEATS зайвих місць.
 * Далі, а також коли сеанс закрили, перенесли чи він почався, рішення за менеджером: сповіщення в Discord.
 */
import { DateTime } from 'luxon';
import { ApiFailure } from './api-failure';
import { OVERBOOK_SEATS } from './config';
import { query, transaction, type Tx } from './db';
import { clearInterviewTime, writeInterviewTime, writeNextContact } from './keycrm';
import { TZ } from './time';

export type AgentResultCode = 'confirmed' | 'already_confirmed' | 'cancelled' | 'already_cancelled' | 'no_booking' | 'kept_confirmed' | 'needs_manager';

export interface AgentResult {
  ok: true;
  result: AgentResultCode;
  card_id: string;
  message: string;
  session?: { id: string; name: string; start_date: string };
  /** Чому потрібен менеджер (result = needs_manager). */
  reason?: string;
  keycrm?: 'Synced' | 'Failed';
  warning?: string;
}

export interface AgentOutcome {
  result: AgentResult;
  /** Після відповіді агенту: записати в картку час підтвердженої співбесіди. */
  syncCard?: boolean;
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

/** Обробляє відповідь агента. Повторний запит з тими самими даними безпечний. */
export async function handleAgentResponse(cardId: string, confirmed: boolean): Promise<AgentOutcome> {
  return confirmed ? accept(cardId) : decline(cardId);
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

async function accept(cardId: string): Promise<AgentOutcome> {
  return transaction(async (tx): Promise<AgentOutcome> => {
    const base = { ok: true as const, card_id: cardId };
    const { rows, active, offer } = await lockCard(tx, cardId);

    if (active.length) {
      // Бронь (Reserved) могла лишитись від попередньої версії — підтверджуємо її
      const reserved = active.filter((r) => r.registration_status === 'Reserved');
      if (reserved.length) await tx.query("UPDATE interview_participants SET registration_status = 'Confirmed', confirmed_at = now() WHERE id = ANY($1::int[])", [reserved.map((r) => r.id)]);
      const main = active[active.length - 1];
      return {
        result: { ...base, result: reserved.length ? 'confirmed' : 'already_confirmed', message: reserved.length ? 'Співбесіду підтверджено.' : 'Співбесіду вже було підтверджено раніше.', session: view(main) },
        syncCard: true,
      };
    }

    if (!offer || offer.status !== 'Pending') {
      if (offer?.status === 'NeedsManager') return needsManager(cardId, offer, offer.reason, false);
      // Погодився, але чинної пропозиції немає: час не вгадуємо, повідомляємо менеджера
      const person = offer ?? rows[rows.length - 1];
      const why = !offer ? 'система не пропонувала цьому ліду часу співбесіди'
        : offer.status === 'Declined' ? `раніше агент передав «ні» або не додзвонився, тож запропонований час (${kyiv(offer.start_date)}) уже знято`
        : offer.status === 'Accepted' ? `лід уже погоджувався на ${kyiv(offer.start_date)}, але того запису вже немає (його прибрали або співбесіда минула)`
        : 'попередню пропозицію замінено, а запису на майбутню співбесіду немає';
      return {
        result: { ...base, result: 'no_booking', message: 'Для цієї картки немає чинної пропозиції часу — нічого не змінено.' },
        alert: ['⚠️ **Лід погодився, але його не записано на співбесіду**', `**Причина:** ${why}.`, `**Що робити:** уточніть час у ліда, потім ${HOW_TO_ADD}.`, ...lead(cardId, person)],
      };
    }

    const [s] = await lockSessions(tx, [offer.session_id]);
    const count = (await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM interview_participants WHERE session_id = $1 AND registration_status <> 'Cancelled'", [s.session_id])).rows[0].n;
    const reason = new Date(s.start_date).getTime() !== new Date(offer.start_date).getTime() ? 'session_moved'
      : new Date(s.start_date).getTime() <= Date.now() ? 'session_past'
      : s.status === 'Closed' ? 'session_closed'
      : count >= s.max_participants + OVERBOOK_SEATS ? 'overflow'
      : '';
    if (reason) {
      await tx.query("UPDATE interview_offers SET status = 'NeedsManager', reason = $2, answered_at = now() WHERE id = $1", [offer.id, reason]);
      return needsManager(cardId, offer, reason, true, s, count);
    }

    await tx.query(
      `INSERT INTO interview_participants (keycrm_id, name, phone, session_id, registration_status, confirmed_at, keycrm_sync, sync_error)
       VALUES ($1, $2, $3, $4, 'Confirmed', now(), $5, '')`,
      [cardId, offer.name, offer.phone, s.session_id, offer.keycrm_sync === 'Synced' ? 'Synced' : 'Pending'],
    );
    await tx.query("UPDATE interview_offers SET status = 'Accepted', answered_at = now() WHERE id = $1", [offer.id]);
    if (s.status === 'Open' && count + 1 >= s.max_participants) await tx.query("UPDATE interview_sessions SET status = 'Full' WHERE session_id = $1", [s.session_id]);
    return { result: { ...base, result: 'confirmed', message: 'Співбесіду підтверджено, кандидата записано.', session: view(s) }, syncCard: true };
  });
}

/** Лід погодився на запропонований час, але записати його туди не можна. На інший час не переносимо. */
function needsManager(cardId: string, offer: OfferRow, reason: string, first: boolean, s?: SessionRow, count = 0): AgentOutcome {
  const text: Record<string, string> = {
    overflow: s ? `на сеансі вже ${count} учасників при ліміті ${s.max_participants} (запас +${OVERBOOK_SEATS} вичерпано)` : 'місць на сеансі вже немає',
    session_closed: 'сеанс закрито',
    session_past: 'сеанс уже почався',
    session_moved: s ? `сеанс перенесено на ${kyiv(s.start_date)}` : 'сеанс перенесено на інший час',
  };
  return {
    result: { ok: true, card_id: cardId, result: 'needs_manager', reason, message: 'Кандидат погодився, але на цей час записати його не можна. Менеджера сповіщено, запис не створено.' },
    alert: first
      ? ['⚠️ **Лід погодився, але його не записано на співбесіду**', `**Час, на який погодився:** ${kyiv(offer.start_date)}`, `**Причина:** ${text[reason] ?? reason}.`,
         `**Що робити:** домовтеся з лідом про час, потім ${HOW_TO_ADD}. Щоб додати на заповнений сеанс, спершу збільште максимум учасників.`, ...lead(cardId, offer)]
      : undefined,
  };
}

// ---------- «Ні» або не додзвонився ----------

async function decline(cardId: string): Promise<AgentOutcome> {
  const base = { ok: true as const, card_id: cardId };
  type Decision = { done: AgentOutcome } | { code: 'cancelled' | 'already_cancelled'; offerId?: number; participantIds: number[]; clear: boolean };
  const d = await transaction(async (tx): Promise<Decision> => {
    const { rows, active, offer } = await lockCard(tx, cardId);

    const confirmed = active.filter((r) => r.registration_status === 'Confirmed');
    if (confirmed.length) {
      // false означає і «ні», і «не додзвонився», тож підтверджений запис сам не знімається
      const main = confirmed[confirmed.length - 1];
      const told = (await tx.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM interview_agent_events WHERE keycrm_id = $1 AND result = 'kept_confirmed' AND created_at > (SELECT created_at FROM interview_participants WHERE id = $2)", [cardId, main.id])).rows[0].n;
      return {
        done: {
          result: { ...base, result: 'kept_confirmed', message: 'Кандидат має підтверджений запис — його не змінено.', session: view(main) },
          alert: told ? undefined : ['⚠️ **Агент передав «ні» щодо записаного ліда**', `**Співбесіда:** ${kyiv(main.start_date)}`, '**Пояснення:** лід відмовився або агент не додзвонився. Запис лишився без змін.',
            '**Що робити:** якщо лід не прийде, приберіть його зі співбесіди в адмінпанелі.', ...lead(cardId, main)],
        },
      };
    }

    if (active.length) {
      // Бронь (Reserved), що лишилась від попередньої версії
      const ids = active.map((r) => r.id);
      const sessions = [...new Set(active.map((r) => r.session_id))];
      await lockSessions(tx, sessions);
      await tx.query("UPDATE interview_participants SET registration_status = 'Cancelled', cancel_reason = 'agent_declined', keycrm_sync = 'Pending', sync_error = '' WHERE id = ANY($1::int[])", [ids]);
      await reopenSessions(tx, sessions);
      return { code: 'cancelled', participantIds: ids, clear: true };
    }

    if (offer && (offer.status === 'Pending' || offer.status === 'NeedsManager')) {
      await tx.query("UPDATE interview_offers SET status = 'Declined', answered_at = now(), keycrm_sync = 'Pending', sync_error = '' WHERE id = $1", [offer.id]);
      return { code: 'cancelled', offerId: offer.id, participantIds: [], clear: true };
    }
    // Повтор: якщо минулого разу картка не очистилась — очищаємо ще раз
    if (offer?.status === 'Declined') return { code: 'already_cancelled', offerId: offer.id, participantIds: [], clear: offer.keycrm_sync !== 'Synced' };
    const last = rows[rows.length - 1];
    if (last?.registration_status === 'Cancelled' && last.cancel_reason === 'agent_declined') return { code: 'already_cancelled', participantIds: [last.id], clear: last.keycrm_sync !== 'Synced' };
    return { done: { result: { ...base, result: 'no_booking', message: 'Для цієї картки немає чинної пропозиції часу — нічого не змінено.' } } };
  });
  if ('done' in d) return d.done;

  let keycrm: 'Synced' | 'Failed' = 'Synced';
  let warning: string | undefined;
  if (d.clear) {
    let error = '';
    try {
      await clearCardTime(cardId);
    } catch (e) {
      if (e instanceof ApiFailure) throw e;
      keycrm = 'Failed';
      error = errText(e);
      warning = `Пропозицію знято, але поле співбесіди в KeyCRM не очищено. ${error}`;
    }
    if (d.offerId) await query('UPDATE interview_offers SET keycrm_sync = $2, sync_error = $3 WHERE id = $1', [d.offerId, keycrm, error]);
    if (d.participantIds.length) await query('UPDATE interview_participants SET keycrm_sync = $2, sync_error = $3 WHERE id = ANY($1::int[])', [d.participantIds, keycrm, error]);
  }
  const message = d.code === 'cancelled' ? 'Запропонований час знято.' : 'Запропонований час уже було знято раніше.';
  return { result: { ...base, result: d.code, message, keycrm, ...(warning ? { warning } : {}) } };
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
