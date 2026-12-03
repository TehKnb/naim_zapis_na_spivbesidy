/**
 * Актуальна дата співбесіди для лідів у «Передзвонити» (лише сервер).
 *
 * Агент передзвонить такому ліду пізніше (коли саме — невідомо) і назве дату з картки KeyCRM. За цей час сеанс може
 * заповнитись, закритись або минути, тому картки перевіряються одразу після дзвінка і далі кожні CALLBACK_REFRESH_MINUTES.
 * Дата актуальна, якщо в цій воронці є такий сеанс, він відкритий, має місця і починається не раніше ніж за CALLBACK_MIN_LEAD_MINUTES.
 * Неактуальна або порожня → попередня пропозиція, якщо вона ще годиться, інакше найближчий сеанс.
 * Місця пропозиція не займає (див. agent-service.ts).
 */
import { logAgentEvent } from './agent-service';
import { CALLBACK_MIN_LEAD_MINUTES, CALLBACK_REFRESH_MINUTES, CALLBACK_STATUS_ID, INTERVIEW_FIELD_UUID } from './config';
import { query, transaction } from './db';
import { sendDiscord } from './discord';
import { cardField, cardInterviewIso, cardName, cardPhone, cardPipelineId, clearInterviewTime, fetchCard, fetchStatusCards, sameMinute, sleep, writeInterviewTime, type KeycrmCard } from './keycrm';

interface Window {
  session_id: string;
  start_date: Date;
}

interface Offer extends Window {
  id: number;
  status: string;
  keycrm_sync: string;
  answered_at: Date | null;
}

/** keep — нічого не писати; write — записати start у картку; clear — прибрати застарілу дату; none — дати немає й вільних вікон теж. */
type Plan = { action: 'keep' | 'clear' | 'none' } | { action: 'write'; start: string; offerId?: number };

const iso = (d: Date) => new Date(d).toISOString();
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 1600);

/** Вирішує, яка дата має бути в картці. З apply = false нічого не змінює в базі. */
async function plan(card: KeycrmCard, apply: boolean): Promise<Plan> {
  const cardId = String(card.id);
  const now = cardInterviewIso(card);
  if (cardPipelineId(card) === null) return { action: 'keep' }; // воронка невідома — сеанси не підібрати
  const filled = String(cardField(card, INTERVIEW_FIELD_UUID) ?? '').trim() !== '';
  return transaction(async (tx): Promise<Plan> => {
    await tx.query('SELECT interview_lock_card($1)', [cardId]);
    const [booked] = (
      await tx.query<{ start_date: Date }>(
        `SELECT s.start_date FROM interview_participants p JOIN interview_sessions s USING (session_id)
          WHERE p.keycrm_id = $1 AND p.registration_status <> 'Cancelled' AND s.start_date > now() ORDER BY p.id DESC LIMIT 1`,
        [cardId],
      )
    ).rows;
    if (booked) return filled ? { action: 'keep' } : { action: 'write', start: iso(booked.start_date) };

    const [last] = (await tx.query<Offer>('SELECT * FROM interview_offers WHERE keycrm_id = $1 ORDER BY id DESC LIMIT 1', [cardId])).rows;
    // Щойно погодився, і рішення за менеджером: картку агент ще переводить у свій статус
    if (last?.status === 'NeedsManager' && last.answered_at && Date.now() - new Date(last.answered_at).getTime() < 10 * 60_000) return { action: 'keep' };
    const pending = last?.status === 'Pending' ? last : undefined;

    const windows = (
      await tx.query<Window>(
        `SELECT s.session_id, s.start_date FROM interview_sessions s
          WHERE s.pipeline_id = $1 AND s.status = 'Open' AND s.start_date > now() + make_interval(mins => $2)
            AND (SELECT count(*) FROM interview_participants p WHERE p.session_id = s.session_id AND p.registration_status <> 'Cancelled') < s.max_participants
          ORDER BY s.start_date, s.id`,
        [cardPipelineId(card), CALLBACK_MIN_LEAD_MINUTES],
      )
    ).rows;
    const isOffer = (w: Window, o: Offer) => w.session_id === o.session_id && sameMinute(w.start_date, o.start_date);
    /** Нова пропозиція замість попередньої; replaced — дата, яку агент міг уже назвати кандидату. */
    const replace = async (w: Window, sync: 'Pending' | 'Synced', replaced: string | Date | null) => {
      await tx.query("UPDATE interview_offers SET status = 'Replaced' WHERE keycrm_id = $1 AND status IN ('Pending', 'NeedsManager')", [cardId]);
      return (
        await tx.query<{ id: number }>(
          `INSERT INTO interview_offers (keycrm_id, name, phone, session_id, start_date, keycrm_sync, replaced_start, replaced_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, CASE WHEN $7::timestamptz IS NULL THEN NULL ELSE now() END) RETURNING id`,
          [cardId, cardName(card), cardPhone(card), w.session_id, w.start_date, sync, replaced],
        )
      ).rows[0].id;
    };

    const atCard = now ? windows.filter((w) => sameMinute(w.start_date, now)) : [];
    if (atCard.length) {
      // Дата в картці актуальна. Якщо її поставили не ми — приймаємо як пропозицію
      if (pending && atCard.some((w) => isOffer(w, pending))) {
        if (apply && pending.keycrm_sync !== 'Synced') await tx.query("UPDATE interview_offers SET keycrm_sync = 'Synced', sync_error = '' WHERE id = $1", [pending.id]);
      } else if (apply) {
        await replace(atCard[0], 'Synced', pending && !sameMinute(pending.start_date, atCard[0].start_date) ? pending.start_date : null);
      }
      return { action: 'keep' };
    }

    const previous = pending ?? (last?.status === 'Declined' ? last : undefined);
    const target = (previous && windows.find((w) => isOffer(w, previous))) ?? windows[0];
    if (!target) {
      if (apply && pending) await tx.query("UPDATE interview_offers SET status = 'Replaced', reason = 'no_windows' WHERE id = $1", [pending.id]);
      return { action: filled ? 'clear' : 'none' };
    }
    const start = iso(target.start_date);
    if (!apply) return { action: 'write', start };
    if (pending && isOffer(target, pending)) {
      await tx.query(
        `UPDATE interview_offers SET keycrm_sync = 'Pending', sync_error = '',
                replaced_start = COALESCE($2::timestamptz, replaced_start), replaced_at = CASE WHEN $2::timestamptz IS NULL THEN replaced_at ELSE now() END
          WHERE id = $1`,
        [pending.id, now],
      );
      return { action: 'write', start, offerId: pending.id };
    }
    return { action: 'write', start, offerId: await replace(target, 'Pending', now) };
  });
}

/** Перевіряє одну картку і за потреби оновлює дату. true — для ліда немає жодного вільного вікна. */
async function refreshCard(listed: KeycrmCard): Promise<boolean> {
  const cardId = String(listed.id);
  let p = await plan(listed, false);
  let card = listed;
  if (p.action === 'write' || p.action === 'clear') {
    // Список міг застаріти, поки оброблялися інші картки: перед зміною перечитуємо картку
    const fresh = await fetchCard(cardId);
    if (!fresh || Number(fresh.status_id) !== CALLBACK_STATUS_ID) return false;
    card = fresh;
  }
  p = await plan(card, true);
  if (p.action === 'keep') return false;
  if (p.action === 'none') return true;

  const from = cardInterviewIso(card);
  const to = p.action === 'write' ? p.start : null;
  let error = '';
  try {
    if (p.action === 'write') await writeInterviewTime(cardId, p.start);
    else await clearInterviewTime(cardId);
  } catch (e) {
    error = errText(e);
    console.error(`[callback] картка ${cardId}: ${error}`);
  }
  // Невдалий запис повториться при наступній перевірці: дата в картці не збіжиться з пропозицією
  if (p.action === 'write' && p.offerId) await query("UPDATE interview_offers SET keycrm_sync = $2, sync_error = $3 WHERE id = $1 AND status = 'Pending'", [p.offerId, error ? 'Failed' : 'Synced', error]);
  await logAgentEvent({ cardId, confirmed: null, statusId: CALLBACK_STATUS_ID, payload: {}, result: error ? 'refresh_error' : 'refresh', details: { from, to, ...(error ? { error } : {}) } });
  await sleep(1000); // ліміт запитів KeyCRM
  return p.action === 'clear';
}

/** Сповіщає, коли вільні вікна скінчились, один раз — до появи нових. Стан — останній запис у журналі. */
async function reportWindows(without: number) {
  const [last] = await query<{ result: string }>("SELECT result FROM interview_agent_events WHERE result IN ('no_windows', 'windows_back') ORDER BY id DESC LIMIT 1");
  const was = last?.result === 'no_windows';
  if (was === without > 0) return;
  if (without > 0) {
    try {
      await sendDiscord(['⚠️ **«Передзвонити»: немає вільних вікон для співбесіди**', '**Пояснення:** застарілі дати в картках прибрано. Агент не зможе назвати цим лідам час.',
        '**Що робити:** створіть сеанс в адмінпанелі. Дати в картках з\'являться самі протягом кількох хвилин.']);
    } catch (e) {
      console.error('[callback] Discord:', errText(e));
    }
  }
  await logAgentEvent({ cardId: '', confirmed: null, statusId: CALLBACK_STATUS_ID, payload: {}, result: without > 0 ? 'no_windows' : 'windows_back', details: { without } });
}

const g = globalThis as unknown as { __callbackTimer?: ReturnType<typeof setInterval>; __callbackRunning?: boolean };

/** Перевіряє всіх лідів у «Передзвонити». */
export async function refreshCallbackLeads(): Promise<void> {
  if (g.__callbackRunning) return;
  g.__callbackRunning = true;
  try {
    const { cards } = await fetchStatusCards(CALLBACK_STATUS_ID);
    let without = 0;
    for (const card of cards) {
      try {
        if (await refreshCard(card)) without++;
      } catch (e) {
        console.error(`[callback] картка ${card.id}: ${errText(e)}`);
      }
    }
    await reportWindows(without);
  } catch (e) {
    console.error('[callback]', errText(e));
  } finally {
    g.__callbackRunning = false;
  }
}

/** Після «ні» агент переводить картку в «Передзвонити» за кілька секунд — дочікуємось і перевіряємо дату. */
export async function refreshAfterCall(cardId: string): Promise<void> {
  if (!isCallbackRefreshOn()) return;
  try {
    for (let i = 0; i < 4; i++) {
      await sleep(5000);
      const card = await fetchCard(cardId);
      if (!card) return;
      if (Number(card.status_id) === CALLBACK_STATUS_ID) {
        await refreshCard(card);
        return;
      }
    }
  } catch (e) {
    console.error(`[callback] картка ${cardId}: ${errText(e)}`); // загальна перевірка повторить
  }
}

/** На Railway ввімкнено; локально — ні, бо локальна копія працює з тією самою базою. CALLBACK_REFRESH=true | false змінює це явно. */
function isCallbackRefreshOn(): boolean {
  const v = process.env.CALLBACK_REFRESH?.trim().toLowerCase();
  if (v === 'true' || v === 'false') return v === 'true';
  return !!(process.env.RAILWAY_ENVIRONMENT_ID || process.env.RAILWAY_PROJECT_ID);
}

/** Запускає регулярну перевірку разом із сервером (src/instrumentation.ts). */
export function startCallbackRefresh() {
  if (g.__callbackTimer || !isCallbackRefreshOn()) return;
  const every = Number(process.env.CALLBACK_REFRESH_MS) || CALLBACK_REFRESH_MINUTES * 60_000;
  g.__callbackTimer = setInterval(() => void refreshCallbackLeads(), every);
  setTimeout(() => void refreshCallbackLeads(), Math.min(every, 30_000));
  console.log(`[callback] перевірка дат у «Передзвонити» кожні ${Math.round(every / 1000)} с`);
}
