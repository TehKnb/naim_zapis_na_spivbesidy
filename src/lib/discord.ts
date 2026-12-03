/**
 * Сповіщення менеджерам у Discord (лише сервер). Адреса — DISCORD_WEBHOOK_URL (секрет).
 * Без змінної сповіщення не надсилаються; подія все одно є в журналі interview_agent_events.
 */
export const isDiscordConfigured = () => !!process.env.DISCORD_WEBHOOK_URL?.trim();

export async function sendDiscord(lines: string[]): Promise<void> {
  const url = process.env.DISCORD_WEBHOOK_URL?.trim();
  if (!url) throw new Error('Не задано DISCORD_WEBHOOK_URL');
  const body = JSON.stringify({ allowed_mentions: { parse: [] }, content: lines.filter(Boolean).join('\n').slice(0, 1990) });
  let error = '';
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise((r) => setTimeout(r, 3000));
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, cache: 'no-store', signal: AbortSignal.timeout(20_000) });
      if (res.ok) return;
      error = `Discord: HTTP ${res.status}`;
      if (res.status !== 429 && res.status < 500) break;
    } catch (e) {
      // Текст помилки fetch може містити адресу webhook, тому назовні не віддаємо
      error = e instanceof Error && e.name === 'TimeoutError' ? 'Discord не відповів вчасно' : "Немає з'єднання з Discord";
    }
  }
  throw new Error(error);
}
