import { NextResponse } from 'next/server';
import { isVoiceAgentPaused } from '@/lib/config';
import { guarded, sessionIdParam } from '@/lib/server-route';
import { listCandidates } from '@/lib/sessions-service';

export const dynamic = 'force-dynamic';

/** Ліди KeyCRM у статусах MANUAL_STATUSES (lib/config.ts) для ручного запису на цю співбесіду. */
export function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  return guarded(async () => {
    const { candidates, truncated } = await listCandidates(sessionIdParam((await params).id));
    return NextResponse.json({ candidates, truncated, agentPaused: isVoiceAgentPaused() });
  });
}
