/** Виконується один раз при старті сервера Next.js. */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startCallbackRefresh } = await import('./lib/callback-service');
    startCallbackRefresh();
  }
}
