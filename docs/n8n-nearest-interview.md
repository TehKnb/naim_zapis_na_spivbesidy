# Дата співбесіди для «Передзвонити»: як брати її з бази

Інструкція для розробника голосового агента (n8n: WF5, Sub[Worker] Wf1.1, WF2).

## Навіщо

Досі дату співбесіди записували в картку KeyCRM заздалегідь. Агент веде до 10 дзвінків одночасно, тож частина кандидатів отримувала 12:00, частина 13:00. На 12:00 погоджувалися не всі, місця лишалися вільними, а 13:00 уже заповнювалося.

**Нова схема:** у статусі «Передзвонити» (521) дату в картку не пишемо і з картки не беремо. Перед кожним дзвінком workflow запитує в базі найближчу співбесіду з вільними місцями й передає її агенту. Наступний час пропонуємо лише тоді, коли попередній заповнено.

1. WF5 перевіряє вільні місця й не запускає одночасно більше дзвінків, ніж їх є.
2. Worker безпосередньо перед дзвінком бере з бази дату й час.
3. Після дзвінка WF2 повідомляє панелі результат **і час, який назвав агент**. Після «так» панель записує кандидата, і вільних місць стає на одне менше.

## База

PostgreSQL, credential у n8n: **Postgres account 2**.

| Таблиця | Що в ній | Потрібні колонки |
|---|---|---|
| `interview_sessions` | співбесіди | `session_id`, `start_date` (зберігається в UTC), `max_participants`, `status` (`Open` / `Full` / `Closed`), `pipeline_id` (ID воронки KeyCRM) |
| `interview_participants` | записані кандидати | `keycrm_id` (ID картки), `session_id`, `registration_status` (`Cancelled` місця не займає) |

Вільні місця = `max_participants` мінус кількість записів, крім `Cancelled`.

**Базу лише читаємо (`SELECT`).** Credential дозволяє й запис, але `INSERT`, `UPDATE` і `DELETE` тут не робимо: запис кандидата має йти через webhook панелі, бо вона перевіряє ліміт і оновлює KeyCRM.

## Модуль Postgres

Скопіюйте вміст [06-nearest-interview-node.json](../n8n/06-nearest-interview-node.json), вставте на полотно n8n (Cmd/Ctrl + V) і виберіть credential **Postgres account 2**.

Або створіть вузол вручну: **Postgres → Execute a SQL query**, назва `БД: найближча співбесіда`.

**Query:**

```sql
-- Найближча співбесіда воронки, де ще є місця. Завжди повертає рівно один рядок.
-- Параметри: 1) ID воронки KeyCRM; 2) за скільки хвилин до початку вже не пропонувати
SELECT
  n.session_id IS NOT NULL AS found,
  COALESCE(n.free_seats, 0) AS free_seats,
  COALESCE(to_char(n.kyiv, 'YYYY-MM-DD"T"HH24:MI'), '') AS interview_datetime,
  COALESCE(
    (ARRAY['неділя','понеділок','вівторок','середа','четвер','п''ятниця','субота'])[extract(dow FROM n.kyiv)::int + 1]
    || ', ' || extract(day FROM n.kyiv)::int || ' '
    || (ARRAY['січня','лютого','березня','квітня','травня','червня','липня','серпня','вересня','жовтня','листопада','грудня'])[extract(month FROM n.kyiv)::int]
    || ', ' || to_char(n.kyiv, 'HH24:MI'), '') AS interview_datetime_label,
  COALESCE(n.session_id, '') AS session_id,
  COALESCE(n.session_name, '') AS session_name
FROM (SELECT 1) AS one
LEFT JOIN (
  SELECT w.* FROM (
    SELECT s.id, s.session_id, s.session_name, s.start_date,
           s.start_date AT TIME ZONE 'Europe/Kyiv' AS kyiv,
           s.max_participants - (SELECT count(*)::int FROM interview_participants p
                                  WHERE p.session_id = s.session_id AND p.registration_status <> 'Cancelled') AS free_seats
      FROM interview_sessions s
     WHERE s.pipeline_id = $1::int
       AND s.status = 'Open'
       AND s.start_date > now() + make_interval(mins => $2::int)
  ) w
  WHERE w.free_seats > 0
  ORDER BY w.start_date, w.id
  LIMIT 1
) n ON true
```

**Options → Query Parameters** (режим Expression):

```
{{ [Number($json.pipeline_id) || 0, 120] }}
```

`120` означає, що співбесіду, до якої лишилося менше 2 годин, уже не пропонуємо. Це число можна змінити.

### Що повертає

Завжди один рядок:

| Поле | Приклад | Якщо співбесіди немає |
|---|---|---|
| `found` | `true` | `false` |
| `free_seats` | `8` | `0` |
| `interview_datetime` | `2026-12-04T12:00` (час київський) | порожньо |
| `interview_datetime_label` | `п'ятниця, 4 грудня, 12:00` | порожньо |
| `session_id`, `session_name` | ID і назва співбесіди | порожньо |

`interview_datetime` і `interview_datetime_label` мають той самий формат, що й змінні, які Worker уже передає в ElevenLabs. Промпт агента через це міняти не треба.

## Що змінити у workflow

### 1. Sub[Worker] Wf1.1: дата з бази

1. Вставте модуль між **Normalize & Build Call Vars** і **Get Pipeline Config**. У налаштуваннях модуля виберіть **On Error → Continue (using error output)** і з'єднайте вихід помилки з наявним **Release Slot (pre-call error)**.
2. Після модуля додайте **IF** «Є що пропонувати?» з умовою (Boolean, is true):

   ```
   {{ $json.found || String(($('KeyCRM Get Card').first().json.data || $('KeyCRM Get Card').first().json).status_id) !== '521' }}
   ```

   - **true** → **Get Pipeline Config**;
   - **false** → копія вузла **Release Slot** (без неї слот лишиться зайнятим). Дзвінка не буде, картка лишиться в «Передзвонити».
3. У **Get Pipeline Config** змініть значення фільтра `pipeline_id`, бо тепер на вході дані з бази:

   ```
   {{ Number($('Normalize & Build Call Vars').first().json.pipeline_id) }}
   ```
4. У **Build Call Payload** одразу після рядка `const out = Object.assign({}, nz);` додайте:

   ```js
     // --- «Передзвонити»: дата співбесіди з бази, а не з картки ---
     const cardJson = $('KeyCRM Get Card').first().json;
     if (String((cardJson.data || cardJson).status_id) === "521") {
       const win = $('БД: найближча співбесіда').first().json;
       out.interview_datetime = win.interview_datetime || "";
       out.interview_datetime_label = win.interview_datetime_label || "";
     }
   ```

Картки в інших статусах (перший дзвінок, 938) працюють як раніше, з датою з картки.

### 2. WF2: передати час, який назвав агент

Без цього кроку панель не знатиме, на який час погодився кандидат.

У вузлі **Webhook: Voice Agent Result** замініть JSON Body (режим Expression):

```
{{ (() => { const src = $json || {}; const post = $('ElevenLabs Post-Call').first().json; const root = post.body || post; const dv = ((root.data || root).conversation_initiation_client_data || {}).dynamic_variables || {}; const at = String(dv.interview_datetime || ''); const card = String(src.crm_card_id ?? '').trim(); const num = Number(card); const st = Number(src.stage_id); return { cardId: Number.isFinite(num) && num > 0 ? num : card, confirmed: src.bucket === 'success', statusId: Number.isFinite(st) ? st : null, ...(at.includes('T') ? { interview_at: at } : {}) }; })() }}
```

Нове тут лише поле `interview_at`: час із `interview_datetime`, з яким запускали дзвінок. Також збільште Timeout з 15000 до **30000**, бо відповідь на «так» може тривати кілька секунд.

Повний опис webhook: [voice-agent-webhook.md](voice-agent-webhook.md).

### 3. WF5: не дзвонити більше, ніж є місць

Самої дати з бази замало. Якщо вільно 4 місця, а одночасно йде 10 дзвінків, усі 10 кандидатів почують той самий час: місце займається лише після «так».

Правило: **новий дзвінок запускаємо, коли активних дзвінків менше, ніж `free_seats`.** Інакше чекаємо, доки якийсь дзвінок завершиться, і перевіряємо знову.

1. Вставте вузли з [07-wf5-call-limit.json](../n8n/07-wf5-call-limit.json) і виберіть credential **Postgres account 2**.
2. З'єднайте:
   - **Loop Over Items** (вихід loop) → **БД: найближча співбесіда**;
   - **Є місце для дзвінка?** (true) → **Trigger WF1 Webhook**.
   - Вихід false у **Є співбесіда?** лишіть порожнім: немає вікон — обхід завершується.
3. У **Trigger WF1 Webhook** замініть `$json` у тілі, бо тепер на вході інші дані:

   ```
   {{ {
     "context": {
       "id": $('Loop Over Items').item.json.context.id,
       "pipeline_id": $('Loop Over Items').item.json.context.pipeline_id,
       "status_id": $('Loop Over Items').item.json.context.status_id
     },
     "callback": { "attempt": $('Loop Over Items').item.json.callback.attempt }
   } }}
   ```

Кількість активних дзвінків береться з вашої таблиці `WF0 — Call Dispatcher` (`active_calls`). Якщо лічильник не змінювався понад 15 хвилин, він вважається завислим, як і у WF0.

Коли вільних місць мало, дзвінки йдуть майже по одному, тож обхід може тривати довше й перетнутися з наступним запуском (10:00, 13:00, 16:00). Щоб один кандидат не отримав два дзвінки, перед дзвінком варто перевіряти, що картка досі у 521 і їй не дзвонили за останні 2,5 години.

Невеликий запас є: якщо кілька кандидатів погодилися одночасно, панель прийме до 2 понад ліміт. `free_seats` цього запасу не враховує.

## Як перевірити

1. В адмінпанелі має бути відкрита співбесіда потрібної воронки, до якої понад 2 години. Інакше `found = false`, і це правильна відповідь.
2. Запустіть модуль окремо (Execute step) з `pipeline_id = 1` і порівняйте час і вільні місця з панеллю.
3. Поставте тестову картку в «Передзвонити» й запустіть дзвінок на свій номер. У вхідних даних **ElevenLabs Outbound Call** має бути дата з бази, а не з картки.
4. Погодьтеся на час. У відповіді вузла **Webhook: Voice Agent Result** очікуйте `result: "confirmed"`, а в панелі має з'явитися кандидат. `free_seats` зменшиться на 1.
5. Відповідь `result: "paused"` означає, що обробку відповідей у панелі ще вимкнено.

## Порядок запуску

1. Змінити Worker, WF2 і WF5.
2. Увімкнути обробку відповідей агента в панелі (`AUTOMATION_ENABLED=true` у Railway, робить власник панелі). **Поки її вимкнено, після «так» ніхто не записується, і `free_seats` не зменшується.**
3. Перевірити на тестовій картці, потім запускати на всіх.

`CALLBACK_REFRESH` вмикати не треба: це стара схема, яка записувала дати в картки «Передзвонити».
