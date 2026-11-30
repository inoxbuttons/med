import { Frame, FrameEntities } from '../nlu/frame';
import { normalize } from '../catalog/text';

/** Кого/что записывать — у каждой цели своё. */
const SUBJECT_KEYS = ['doctorName', 'speciality', 'serviceQuery', 'symptom'] as const;
/** День — общий для всех целей реплики («к терапевту и гастроэнтерологу завтра»). */
const DAY_KEYS = ['date', 'dayOfWeek', 'relativeDay', 'nextWeek', 'now'] as const;
/**
 * Общие условия, которые переносятся в следующие цели, если у них нет своих. Точное время не
 * переносится: к двум врачам в 10:00 не успеть.
 */
const SHARED_GROUPS: ReadonlyArray<readonly (keyof FrameEntities)[]> = [DAY_KEYS, ['timeOfDay'], ['clinic'], ['child']];

/**
 * Реплика с несколькими целями (frame.next): модель часто повторяет врача/услугу следующей цели в
 * первой и не повторяет общий день. Убрать дубли из первой цели, перенести общие условия в остальные.
 */
export function normalizeGoals(frame: Frame): void {
  const root = (frame.entities ??= {});
  const next = frame.next ?? [];
  for (const n of next) {
    const e = (n.entities ??= {});
    for (const k of SUBJECT_KEYS) {
      if (root[k] && e[k] && normalize(root[k]!) === normalize(e[k]!)) delete root[k];
    }
    if (!n.goal && SUBJECT_KEYS.some((k) => e[k])) n.goal = frame.goal ?? 'book';
    for (const group of SHARED_GROUPS) {
      if (group.some((k) => e[k] !== undefined)) continue;
      for (const k of group) if (root[k] !== undefined) (e as Record<string, unknown>)[k] = root[k];
    }
  }
}

/** «узи щитовидки» → «УЗИ щитовидки»: аббревиатуры исследований заглавными. */
export function prettyQuery(q: string): string {
  return q.replace(/(?<![а-яё])(узи|мрт|кт|экг|ээг|фгдс|лфк|оак|оам)(?![а-яё])/gi, (m) => m.toUpperCase());
}

/** Короткое название цели для «Запишу по очереди: …» / «Теперь — …». */
export function goalTitle(e: FrameEntities): string {
  if (e.doctorName && e.serviceQuery) return `${prettyQuery(e.serviceQuery)} — ${e.doctorName}`;
  if (e.doctorName) return e.doctorName;
  if (e.speciality) return e.speciality;
  if (e.serviceQuery) return prettyQuery(e.serviceQuery);
  if (e.symptom) return `приём по жалобе «${e.symptom}»`;
  return 'следующая запись';
}
