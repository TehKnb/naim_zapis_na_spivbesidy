/**
 * Налаштування бізнес-логіки (раніше — вузол «Конфіг» у n8n workflow «Адмінпанель: API…»).
 * Довідник воронок тепер у таблиці interview_pipelines.
 */
export const KEYCRM_API = (process.env.KEYCRM_API_URL?.trim() || 'https://openapi.keycrm.app/v1').replace(/\/+$/, '');
/** Кастомне поле картки KeyCRM з датою й часом співбесіди. */
export const INTERVIEW_FIELD_UUID = 'LD_1027';
/** Тип поля: datetime | date | text (так само, як у workflow бронювання). */
export const INTERVIEW_FIELD_TYPE: 'datetime' | 'date' | 'text' = 'datetime';
/** Скільки сторінок лідів (по 50) максимум читати з KeyCRM. */
export const CANDIDATES_MAX_PAGES = 10;
export const KEYCRM_TIMEOUT_MS = 20_000;
/** KeyCRM застосовує PUT картки із затримкою (відповідь 202): скільки разів і з якою паузою перечитувати картку для перевірки */
export const KEYCRM_APPLY_CHECKS = 6;
export const KEYCRM_APPLY_DELAY_MS = Number(process.env.KEYCRM_APPLY_DELAY_MS) > 0 ? Number(process.env.KEYCRM_APPLY_DELAY_MS) : 1500;
/**
 * Статуси, з яких менеджер може вручну записати ліда на співбесіду (запис одразу підтверджений):
 *   invited    — «Запросили на 1 тур»;
 *   selected   — «Відібрано» (з нього KeyCRM надсилає webhook бронювання);
 *   callback   — «Передзвонити» (агент не додзвонився або не підійшов час; платформа сама ці картки не змінює);
 *   reschedule — «Перенос» (кандидат просить іншу дату);
 *   aiSuccess  — «Успіх ШІ» (агент записав кандидата або менеджер переніс картку сюди вручну).
 */
export type ManualStatusKey = 'invited' | 'selected' | 'callback' | 'reschedule' | 'aiSuccess';
/**
 * Воронки, де працює голосовий агент, і ID цих статусів у кожній із них.
 * У KeyCRM ID статусів свої для кожної воронки (GET /pipelines/{id}/statuses). Нова воронка — новий рядок тут.
 */
export const AGENT_PIPELINES: readonly ({ id: number; name: string } & Record<ManualStatusKey, number>)[] = [
  { id: 1, name: 'Менеджер з продажу 1 етап', invited: 29, selected: 30, callback: 521, reschedule: 531, aiSuccess: 939 },
  { id: 13, name: 'Помічник рекрутера 1 етап', invited: 230, selected: 222, callback: 647, reschedule: 648, aiSuccess: 1005 },
];
const MANUAL_STATUS_NAMES: readonly [ManualStatusKey, string][] = [
  ['invited', 'Запросили на 1 тур'],
  ['selected', 'Відібрано'],
  ['callback', 'Передзвонити'],
  ['reschedule', 'Перенос'],
  ['aiSuccess', 'Успіх ШІ'],
];
/** Ті самі статуси, згруповані за назвою: ids — ID статусу в кожній воронці AGENT_PIPELINES. */
export const MANUAL_STATUSES: readonly { key: ManualStatusKey; name: string; ids: number[] }[] = MANUAL_STATUS_NAMES.map(([key, name]) => ({
  key,
  name,
  ids: AGENT_PIPELINES.map((p) => p[key]),
}));
export const manualStatus = (statusId: unknown) => MANUAL_STATUSES.find((s) => s.ids.includes(Number(statusId))) ?? null;
/** Воронка з голосовим агентом за ID; null — воронки немає в AGENT_PIPELINES (ручний запис з неї недоступний). */
export const agentPipeline = (pipelineId: unknown) =>
  pipelineId === null || pipelineId === undefined ? null : AGENT_PIPELINES.find((p) => p.id === Number(pipelineId)) ?? null;
/** ID статусів MANUAL_STATUSES в одній воронці. */
export const manualStatusIds = (p: (typeof AGENT_PIPELINES)[number]) => MANUAL_STATUSES.map((s) => p[s.key]);
/**
 * Спільний вимикач усього, що платформа робить без дій менеджера: обробка відповідей голосового агента
 * (записи, картки KeyCRM, сповіщення в Discord). Вмикає лише AUTOMATION_ENABLED=true разом із VOICE_AGENT_PAUSED=false.
 */
export const isAutomationOn = () => process.env.AUTOMATION_ENABLED?.trim().toLowerCase() === 'true';
/**
 * Пауза webhook голосового агента: відповіді агента лише записуються в журнал,
 * записи й картки KeyCRM не змінюються. Щоб увімкнути обробку — AUTOMATION_ENABLED=true і VOICE_AGENT_PAUSED=false у змінних середовища.
 * Читається лише на сервері (у браузері змінної немає).
 */
export const isVoiceAgentPaused = () => !isAutomationOn() || process.env.VOICE_AGENT_PAUSED?.trim().toLowerCase() !== 'false';
/**
 * Запас понад ліміт сеансу для лідів, які погодилися на запропонований час (до відповіді місце за ними не тримається).
 * Нові пропозиції на заповнений сеанс не робляться, ручний запис запасу не використовує.
 */
export const OVERBOOK_SEATS = 2;
