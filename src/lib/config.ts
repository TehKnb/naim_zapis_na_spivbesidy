/**
 * Налаштування бізнес-логіки (раніше — вузол «Конфіг» у n8n workflow «Адмінпанель: API…»).
 * Довідник воронок тепер у таблиці interview_pipelines.
 */
export const KEYCRM_API = (process.env.KEYCRM_API_URL?.trim() || 'https://openapi.keycrm.app/v1').replace(/\/+$/, '');
/** Статус «Запросили на 1 тур»: з нього беруться ліди для ручного запису. */
export const CANDIDATE_STATUS_ID = 29;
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
/** Статус «Відібрано»: з нього приходить webhook бронювання. */
export const SELECTED_STATUS_ID = 30;
/** Статус «Передзвонити»: агент не додзвонився або кандидату не підійшов час. */
export const CALLBACK_STATUS_ID = 521;
/**
 * Статуси KeyCRM, з яких менеджер може вручну записати ліда на співбесіду (запис одразу підтверджений).
 * ID статусів у KeyCRM свої для кожної воронки; ці — воронки «Менеджер з продажу 1 етап» (ID 1).
 */
export const MANUAL_STATUSES: readonly { id: number; name: string }[] = [
  { id: CANDIDATE_STATUS_ID, name: 'Запросили на 1 тур' },
  { id: SELECTED_STATUS_ID, name: 'Відібрано' },
  { id: CALLBACK_STATUS_ID, name: 'Передзвонити' },
];
export const manualStatus = (statusId: unknown) => MANUAL_STATUSES.find((s) => s.id === Number(statusId)) ?? null;
/**
 * Спільний вимикач усього, що платформа робить без дій менеджера: обробка відповідей голосового агента
 * (записи, картки KeyCRM, сповіщення в Discord) і оновлення дат у «Передзвонити». Тимчасово вимкнено з 03.12.2026,
 * доки не змінимо логіку. Вмикає лише AUTOMATION_ENABLED=true; далі діють VOICE_AGENT_PAUSED і CALLBACK_REFRESH.
 */
export const isAutomationOn = () => process.env.AUTOMATION_ENABLED?.trim().toLowerCase() === 'true';
/**
 * Пауза webhook голосового агента (тимчасово, з 02.12.2026): відповіді агента лише записуються в журнал,
 * записи й картки KeyCRM не змінюються. Щоб увімкнути обробку — AUTOMATION_ENABLED=true і VOICE_AGENT_PAUSED=false у змінних середовища.
 * Читається лише на сервері (у браузері змінної немає).
 */
export const isVoiceAgentPaused = () => !isAutomationOn() || process.env.VOICE_AGENT_PAUSED?.trim().toLowerCase() !== 'false';
/**
 * Запас понад ліміт сеансу для лідів, які погодилися на запропонований час (до відповіді місце за ними не тримається).
 * Нові пропозиції на заповнений сеанс не робляться, ручний запис запасу не використовує.
 */
export const OVERBOOK_SEATS = 2;

/** Ліди в «Передзвонити»: як часто перевіряти дату співбесіди в картках і за скільки до початку сеанс уже не пропонувати. */
export const CALLBACK_REFRESH_MINUTES = 5;
export const CALLBACK_MIN_LEAD_MINUTES = 120;
/** Якщо дату в картці замінено менше ніж за стільки хвилин до «так», невідомо, який час назвав агент → вирішує менеджер. */
export const DATE_CHANGE_GRACE_MINUTES = 15;
