import { NextResponse } from 'next/server';
import { guarded, sessionIdParam } from '@/lib/server-route';
import { listCandidates } from '@/lib/sessions-service';

export const dynamic = 'force-dynamic';

/** Ліди KeyCRM у статусах MANUAL_STATUSES (lib/config.ts) для ручного запису на цю співбесіду. */
export function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  return guarded(async () => {
    return NextResponse.json(await listCandidates(sessionIdParam((await params).id)));
  });
}
