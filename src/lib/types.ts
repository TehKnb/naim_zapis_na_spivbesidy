import type { ManualStatusKey } from './config';

export type SessionStatus = 'Open' | 'Full' | 'Closed';

/** Співбесіда, як її повертає API (маршрути /api/sessions, дані — PostgreSQL). */
export interface Session {
  id: string;
  name: string;
  /** ISO 8601 у UTC. Показувати завжди через helpers з lib/time.ts (Europe/Kyiv). */
  startDate: string;
  status: SessionStatus;
  maxParticipants: number;
  /** Активні реєстрації (без Cancelled). Може бути більше за maxParticipants: запас OVERBOOK_SEATS для тих, хто погодився на цей час. */
  currentCount: number;
  /** Підтверджені (кандидат підтвердив час агенту або записаний вручну). */
  confirmedCount?: number;
  /** Броні, що лишились від попередньої версії (нові не створюються). */
  reservedCount?: number;
  availableSeats: number;
  isPast: boolean;
  /** Воронка KeyCRM, для якої ця співбесіда. null — ще не прив'язано (стара сесія). */
  pipelineId: number | null;
  pipelineName: string;
  /** ID відповідальних співробітників (таблиця interview_responsibles). */
  responsibleIds?: number[];
  /** Ті самі відповідальні з іменами. missing — співробітника вже немає в довіднику. */
  responsibles?: SessionResponsible[];
  createdAt?: string | null;
  updatedAt?: string | null;
}

/** Confirmed — підтверджено, Cancelled — знято, Reserved — бронь із попередньої версії (нові не створюються). */
export type RegistrationStatus = 'Reserved' | 'Confirmed' | 'Cancelled';
export type KeycrmSync = 'Pending' | 'Synced' | 'Failed';

export interface Participant {
  id: number;
  name: string;
  phone: string;
  keycrmId: string;
  registrationStatus: RegistrationStatus | string;
  keycrmSync: KeycrmSync | string;
  /** Причина скасування: agent_declined — відмова агенту, rebooked_manually — перезаписано вручну, removed_manually — прибрано вручну. */
  cancelReason?: string;
  confirmedAt?: string | null;
  createdAt?: string | null;
}

export interface SessionDetails {
  session: Session;
  participants: Participant[];
}

/** Воронка з довідника (таблиця interview_pipelines). */
export interface Pipeline {
  id: number;
  name: string;
}

/** Співробітник, якого можна призначити відповідальним (таблиця interview_responsibles). */
export interface Responsible {
  id: number;
  name: string;
  /** Чи заданий Discord ID (для тегу в щоденному повідомленні). */
  discordLinked: boolean;
}

export interface SessionResponsible extends Responsible {
  missing?: boolean;
}

/** Дані форми: дата й час — локальні, Europe/Kyiv. */
export interface SessionInput {
  date: string; // YYYY-MM-DD
  time: string; // HH:mm
  maxParticipants: number;
  pipelineId: number;
  responsibleIds: number[];
}

/** Лід KeyCRM в одному зі статусів MANUAL_STATUSES — кандидат для ручного запису на співбесіду. */
export interface Candidate {
  cardId: string;
  name: string;
  phone: string;
  /** Статус картки KeyCRM (ID свій у кожній воронці). */
  statusId: number;
  /** Той самий статус незалежно від воронки (MANUAL_STATUSES, lib/config.ts). */
  statusKey: ManualStatusKey;
  statusName: string;
  pipelineId: number | null;
  pipelineName: string;
  /** Поточний час співбесіди з поля KeyCRM (ISO UTC); null — не заповнено або не розпізнано. */
  interviewAt: string | null;
  interviewRaw: string;
  /** Уже записаний на цю співбесіду. */
  inThisSession: boolean;
  /** Записаний сюди, але поле в KeyCRM не оновилось (Failed) — можна повторити. */
  retryHere?: boolean;
  /** Активні записи на інші співбесіди (будуть скасовані при перенесенні). */
  currentSessions: { sessionId: string; name: string; startDate: string | null }[];
}

/** Відповідь GET /api/sessions/{id}/candidates. supported = false — ручний запис для воронки цієї співбесіди недоступний. */
export interface CandidatesResult {
  candidates: Candidate[];
  truncated: boolean;
  supported: boolean;
}

export interface AddParticipantResult {
  participant: Participant;
  session: Session;
  keycrmSync: 'Synced' | 'Failed';
  previousCancelled: number;
  warning?: string;
}

export interface RemoveParticipantResult {
  participant: Participant;
  session: Session;
  /** Failed — запис скасовано, але поле співбесіди в KeyCRM не очистилось (можна повторити). */
  keycrmSync: 'Synced' | 'Failed';
  warning?: string;
}

export interface ApiErrorBody {
  error: { code: string; message: string; [key: string]: unknown };
}
