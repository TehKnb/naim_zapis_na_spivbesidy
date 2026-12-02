import { NextResponse } from 'next/server';
import { ApiFailure } from '@/lib/api-failure';
import { guarded, sessionIdParam } from '@/lib/server-route';
import { removeParticipant } from '@/lib/sessions-service';

export const dynamic = 'force-dynamic';

/** Прибрати кандидата зі співбесіди: запис стає Cancelled, поле співбесіди в KeyCRM очищається. */
export function DELETE(_req: Request, { params }: { params: Promise<{ id: string; participantId: string }> }) {
  return guarded(async () => {
    const p = await params;
    const id = sessionIdParam(p.id);
    if (!/^[1-9]\d{0,8}$/.test(p.participantId)) throw new ApiFailure(404, 'PARTICIPANT_NOT_FOUND', 'Запис кандидата не знайдено');
    return NextResponse.json(await removeParticipant(id, Number(p.participantId)));
  });
}
