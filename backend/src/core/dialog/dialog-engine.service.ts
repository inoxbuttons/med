import { Injectable, Logger } from '@nestjs/common';
import { Appointment, Clinic, Doctor, PatientData, PatientIdentity, Slot, VisitService } from '../domain';
import { BookingPort, CatalogSourcePort, MisKind } from '../ports';
import { Frame, FrameEntities, PATIENT_KEYS } from '../nlu/frame';
import { NluResult } from '../nlu/nlu.service';
import { Expectation, yesNo } from '../nlu/rule-parser';
import { ClinicProfile } from '../profile/clinic-profile';
import { LlmUsage } from '../../llm/llm.types';
import { parseFlexibleDate, toDateStr } from '../../integrations/shared/date-utils';
import { normalizeRuPhone } from '../../integrations/shared/phone-utils';
import { AnswerResult } from './answer.service';
import { byTime, filterSlots, slotWindow } from './dates';
import { DialogSession, DialogState, emptyState, invalidate, Option, summarize, Target } from './dialog-state';
import { EMERGENCY_REPLY, isEmergencyMessage, isPromptInjection } from './guards';
import {
  appointmentLabel, choiceButtons, numbered, QuickReply, Reply, shortName, slotLabel, targetLabel, Templates, visitLabel, YES_NO,
} from './render';
import { CatalogLookup, resolveTarget } from './target-resolver';
import { goalTitle, normalizeGoals, prettyQuery } from './dialog-goals';
import { normalize, sameStem, words } from '../catalog/text';
import { relevantHits, SearchHit } from '../catalog/catalog-search.service';

/** Зависимости движка — интерфейсы, чтобы сценарии тестировались без БД и модели. */
export interface EngineDeps {
  nlu: { parse(text: string, ctx: any): Promise<NluResult> };
  answers: {
    answer(q: string, facts: string, ctx: any): Promise<AnswerResult>;
    symptoms(complaint: string, speciality: string, ctx: any): Promise<AnswerResult>;
    agent(q: string, catalog: CatalogSourcePort, ctx: any): Promise<AnswerResult>;
  };
  search: CatalogLookup;
  adapters(clinicNetId: number, opts: { townId?: number }): Promise<{ mis: MisKind; booking: BookingPort; catalog: CatalogSourcePort }>;
  profile(clinicNetId: number): ClinicProfile;
  onUsage?(session: DialogSession, task: string, usage: LlmUsage, promptHash?: string): void;
  now?(): Date;
}

/** Данные одного хода. */
interface Turn {
  session: DialogSession;
  state: DialogState;
  text: string;
  frame: Frame;
  profile: ClinicProfile;
  T: Templates;
  mis: MisKind;
  booking: BookingPort;
  catalog: CatalogSourcePort;
  /** Тексты, накопленные за ход (симптомы, «нет в этот день» и т. п.). */
  prefix: string[];
  /** Нажатая кнопка, если была. */
  payload?: string;
  /** Поля запроса, изменённые этим ходом (в т. ч. отменённые). */
  changed?: string[];
  /** Реплика модели (frame.say) уже использована или ответ пишет модель сама. */
  sayUsed?: boolean;
  /** Клиники сети (загружаются один раз за ход). */
  clinics?: Clinic[];
}

const MAX_DOCTORS_FOR_SLOTS = 10;
const MAX_DOCTORS_AT_CLINIC = 40;
const MAX_DOCTORS_PRICE = 6;
const MAX_SLOT_OPTIONS = 8;
/** Сколько недель вперёд искать, если на желаемое время всё занято. */
const WEEKS_AHEAD = 3;

/**
 * Движок диалога (docs/architecture/04-dialog-model.md): реплика → фрейм → требования цели
 * закрываются по порядку; модель вызывается только для разбора реплики и свободных ответов.
 */
@Injectable()
export class DialogEngine {
  private readonly logger = new Logger(DialogEngine.name);

  constructor(private readonly deps: EngineDeps) {}

  async handle(session: DialogSession, input: { text: string; payload?: string }): Promise<Reply> {
    const text = (input.text ?? '').trim();
    const state = session.state;
    const profile = this.deps.profile(session.clinicNetId);
    const T = new Templates(profile);

    if (text && isPromptInjection(text)) return this.say(session, T.t('fallback'));
    if (text && isEmergencyMessage(text)) {
      session.state = emptyState();
      return this.say(session, EMERGENCY_REPLY);
    }

    const { mis, booking, catalog } = await this.deps.adapters(session.clinicNetId, { townId: session.townId });
    const frame = payloadFrame(input.payload) ?? (await this.understand(session, text, mis, catalog));
    session.messages.push({ role: 'user', content: text || input.payload || '' });

    const turn: Turn = { session, state, text, frame, profile, T, mis, booking, catalog, prefix: [], payload: input.payload };
    let reply: Reply;
    try {
      reply = await this.process(turn);
      // Модель ответила на замечание/вопрос, а код своего пояснения не дал — её фраза перед ответом шаблона.
      const said = turn.sayUsed || turn.prefix.length ? undefined : safeSay(turn.frame.say, false);
      if (said) turn.prefix.push(said);
    } catch (err) {
      this.logger.error(`Сессия ${session.id}: ${String((err as Error)?.stack ?? err)}`);
      session.state = emptyState();
      reply = { text: 'Извините, не получилось обработать запрос. Попробуйте, пожалуйста, ещё раз или позвоните в клинику.' };
    }
    if (turn.prefix.length) reply = { ...reply, text: [...turn.prefix, reply.text].filter(Boolean).join('\n\n') };
    return this.say(session, reply.text, reply.quickReplies);
  }

  // ── Понимание ─────────────────────────────────────────────────────────────

  private async understand(session: DialogSession, text: string, mis: MisKind, catalog: CatalogSourcePort): Promise<Frame> {
    const lastAssistant = [...session.messages].reverse().find((m) => m.role === 'assistant')?.content;
    const recentUser = session.messages.filter((m) => m.role === 'user').slice(-2).map((m) => m.content);
    const res = await this.deps.nlu.parse(text, {
      clinicNetId: session.clinicNetId,
      mis,
      provider: session.provider,
      model: session.model,
      expectation: session.state.expectation,
      stateSummary: summarize(session.state),
      entities: session.state.entities,
      loadClinics: async () => (await catalog.clinics()).map((c) => c.name),
      lastAssistant,
      recentUser,
      now: this.now(),
    });
    if (res.usage) this.deps.onUsage?.(session, 'nlu', res.usage, res.promptHash);
    this.logger.log(`NLU ${session.id} [${res.source}]: ${JSON.stringify(withoutPatientFields(res.frame))}`);
    return res.frame;
  }

  // ── Ход ───────────────────────────────────────────────────────────────────

  private async process(turn: Turn): Promise<Reply> {
    const { frame, state, T } = turn;
    // Несколько целей: у каждой свой врач/услуга, общие день/клиника — во всех.
    if (frame.next?.length) normalizeGoals(frame);
    if (frame.entities) frame.entities = await this.withoutRestatedSubject(turn, frame.entities);
    const exp = state.expectation;
    const shown = state.options;
    state.expectation = { kind: 'none' };
    state.options = [];

    // «да» при показанном списке — не выбор варианта (модель иногда возвращает choice: 1).
    if (frame.choice && exp.kind === 'choice' && /^\s*(да|ага|ок|окей|хорошо|давайте)[\s!.,]*$/i.test(turn.text)) frame.choice = undefined;

    // Данные пациента вместо выбора из списка — сохранить и попросить сначала выбрать.
    if (exp.kind === 'choice' && !frame.choice && !frame.goal && onlyPatientData(frame)) {
      this.mergeEntities(turn, frame.entities ?? {});
      state.expectation = exp;
      state.options = shown;
      return { text: `Спасибо, данные сохранила. Сначала выберите, пожалуйста, вариант:\n${numbered(shown)}`, quickReplies: choiceButtons(shown) };
    }

    // «нет» на список вариантов — не повторять список молча.
    if (frame.reply === 'no' && exp.kind === 'choice' && !frame.goal && !frame.choice && !hasConstraints(frame)) {
      state.expectation = exp;
      state.options = shown;
      return { text: 'Хорошо. Напишите, пожалуйста, что именно нужно, — или выберите вариант из списка выше.', quickReplies: choiceButtons(shown) };
    }

    // Выбор из списка, показанного на прошлом ходу
    if (frame.choice && shown[frame.choice - 1]) {
      const r = await this.applyOption(turn, shown[frame.choice - 1]);
      if (r) return r;
    }

    // «да»/«нет» без активного сценария (например, после завершённой записи) — не к агенту.
    if (!frame.goal && !state.goal && frame.reply && !hasConstraints(frame)) {
      return { text: frame.reply === 'no' ? turn.T.t('thanks') : 'Чем ещё могу помочь?' };
    }

    // Новая цель
    const goal = frame.goal ?? (state.goal ? undefined : inferGoal(frame));
    if (goal === 'smalltalk') {
      state.expectation = exp; // разговор не сбивает текущий шаг
      state.options = shown;
      return { text: /спасиб|благодар/i.test(turn.text) ? T.t('thanks') : T.t('greeting') };
    }
    // Вопрос не по сценарию посреди записи («а врач хороший?») — ответ модели и тот же шаг, а не сброс в «вопрос».
    const offScript = !!state.goal && exp.kind !== 'none' && goal === 'info' && (!frame.question || frame.question === 'other') && !hasSubject(frame) && !!safeSay(frame.say);
    if (goal === 'other' || offScript) {
      // Посреди сценария непонятная реплика — не к агенту, а ответ модели (или «не поняла») и текущий вопрос.
      if (state.goal && exp.kind !== 'none') {
        this.mergeEntities(turn, frame.entities ?? {}, undefined, frame.unset);
        turn.prefix.push(safeSay(frame.say) ?? 'Извините, не совсем поняла.');
        turn.sayUsed = true;
        return this.advance(turn, exp);
      }
      state.expectation = exp;
      state.options = shown;
      return this.freeAnswer(turn);
    }
    if (goal && goal !== state.goal) {
      // Запись ↔ вопрос по тому же врачу/услуге («на четверг есть места?») — контекст не терять.
      const keep = (state.goal === 'info' && goal === 'book') || (state.goal === 'book' && goal === 'info');
      const fresh = emptyState();
      fresh.goal = goal;
      if (keep) {
        fresh.entities = state.entities;
        fresh.target = state.target;
        fresh.slot = state.slot;
      }
      turn.state = turn.session.state = fresh;
    }
    const s = turn.state;
    if (frame.next?.length) {
      s.queue.push(...frame.next);
      // Очерёдность объявляет код; фраза модели при нескольких целях не нужна.
      turn.sayUsed = true;
      if (s.goal === 'book' && frame.next.every((n) => n.goal === 'book')) {
        const first = goalTitle(frame.entities ?? {});
        const list = [first, ...frame.next.map((n) => goalTitle(n.entities ?? {}))];
        turn.prefix.push(T.t('goalsQueue', { list: list.join(', '), first }));
      }
    }

    this.mergeEntities(turn, frame.entities ?? {}, frame.edit, frame.unset);

    // Подтверждение записи/отмены/переноса — только явное «да» (кнопка или слово), не догадка модели.
    if (frame.reply === 'yes' && exp.kind === 'confirm' && turn.payload !== 'yes' && yesNo(turn.text) !== 'yes') {
      frame.reply = undefined;
    }

    // Ответ да/нет на ожидаемый вопрос
    if (frame.reply && (exp.kind === 'confirm' || exp.kind === 'yes_no')) {
      const r = await this.onReply(turn, exp, frame.reply);
      if (r) return r;
    }

    return this.advance(turn, exp);
  }

  /** Продвинуть текущую цель; по завершении — следующую из очереди. */
  private async advance(turn: Turn, exp: Expectation): Promise<Reply> {
    const s = turn.state;
    switch (s.goal) {
      case 'book':
        return this.book(turn);
      case 'info':
        return this.info(turn);
      case 'my_appointments':
        return this.myAppointments(turn);
      case 'cancel':
      case 'reschedule':
        return this.changeAppointment(turn);
      default:
        if (exp.kind !== 'none') s.expectation = exp;
        return this.freeAnswer(turn);
    }
  }

  /** Цель выполнена: следующая из очереди или пустое состояние. */
  private async finish(turn: Turn, reply: Reply): Promise<Reply> {
    const next = turn.state.queue.shift();
    const queue = turn.state.queue;
    turn.state = turn.session.state = emptyState();
    if (!next) return reply;
    turn.state.queue = queue;
    turn.state.goal = next.goal ?? null;
    this.mergeEntities(turn, next.entities ?? {});
    turn.prefix.push(reply.text);
    if (next.goal === 'book') turn.prefix.push(turn.T.t('nextGoal', { what: goalTitle(next.entities ?? {}) }));
    return this.advance(turn, { kind: 'none' });
  }

  /**
   * Модель часто повторяет из контекста уже выбранное («консультация флеболога» при выбранной
   * «Консультации врача-флеболога повторной», «узи щитовидки» при выбранном УЗИ щитовидной железы) —
   * это не новая цель, выбор не сбрасывать. Сначала сравнение слов, иначе — гибридный поиск:
   * если текущий выбор среди релевантной выдачи по названному, пациент говорит о том же.
   */
  private async withoutRestatedSubject(turn: Turn, e: FrameEntities): Promise<FrameEntities> {
    const s = turn.state;
    if (!s.target) return e;
    const known = chosenWords(s);
    const out = { ...e };
    for (const k of SUBJECT_KEYS) {
      const v = out[k];
      if (typeof v !== 'string' || !v.trim()) continue;
      if (restatesByWords(v, known)) { delete out[k]; continue; }
      try {
        const hits = await this.deps.search.search(turn.session.clinicNetId, v, { kinds: SUBJECT_KINDS[k], limit: 10 });
        if (relevantHits(hits).some((h) => hitIsChosen(h, s))) delete out[k];
      } catch (err) {
        this.logger.warn(`restated check: ${String(err)}`);
      }
    }
    return out;
  }

  private mergeEntities(turn: Turn, e: FrameEntities, edit?: string[], unset?: string[]): void {
    const s = turn.state;
    // Пациент отменил ограничение («в любое время», «в любой клинике»).
    const removed = (unset ?? []).filter((k) => !(k in e) && (s.entities as Record<string, unknown>)[k] !== undefined);
    for (const k of removed) delete (s.entities as Record<string, unknown>)[k];
    const changed = Object.entries(e)
      .filter(([k, v]) => v !== undefined && (s.entities as Record<string, unknown>)[k] !== v)
      .map(([k]) => k);
    // Новый день отменяет старый способ задать день.
    if (changed.some((k) => ['date', 'dayOfWeek', 'relativeDay', 'now'].includes(k))) {
      for (const k of ['date', 'dayOfWeek', 'relativeDay', 'now', 'nextWeek'] as const) if (!(k in e)) delete s.entities[k];
    }
    if (changed.some((k) => ['doctorName', 'speciality', 'serviceQuery', 'symptom'].includes(k))) {
      for (const k of ['doctorName', 'speciality', 'serviceQuery', 'symptom'] as const) if (!(k in e)) delete s.entities[k];
    }
    invalidate(s, [...changed, ...removed, ...(edit ?? [])]);
    Object.assign(s.entities, e);
    turn.changed = [...(turn.changed ?? []), ...changed, ...removed];

    // Данные пациента — в сессию (переживают смену цели).
    const p = turn.session.patient ?? ({} as Partial<PatientData>);
    const pd: Partial<PatientData> = {
      ...p,
      ...(e.lastName ? { lastName: e.lastName } : {}),
      ...(e.firstName ? { firstName: e.firstName } : {}),
      ...(e.secondName ? { secondName: e.secondName } : {}),
      // Модель может вернуть «8 999 000-00-00» или «01.01.1990» — к единому формату.
      ...(e.phone ? { phone: normalizeRuPhone(e.phone) ?? e.phone } : {}),
      ...(e.birthday ? { birthday: parseFlexibleDate(e.birthday) ?? e.birthday } : {}),
    };
    if (Object.keys(pd).length) turn.session.patient = pd as PatientData;
  }

  private async applyOption(turn: Turn, o: Option): Promise<Reply | null> {
    const s = turn.state;
    switch (o.kind) {
      case 'target':
        s.target = o.target;
        return null;
      case 'area':
        if (o.targets.length === 1) {
          s.target = o.targets[0];
          return null;
        }
        return this.offer(turn, turn.T.t('chooseTarget'), await this.targetOptions(turn, o.targets.slice(0, MAX_SLOT_OPTIONS)));
      case 'slot':
        s.slot = o.slot;
        if (!s.goal || s.goal === 'info') s.goal = 'book';
        if (!s.target && o.slot.doctorId) s.target = { kind: 'doctor', doctorId: o.slot.doctorId, name: o.slot.doctorName ?? '' };
        return null;
      case 'appointment':
        s.appointment = o.appointment;
        return null;
      case 'visit':
        s.visit = o.visit;
        return null;
      case 'clinic':
        s.entities.clinic = o.clinic.name;
        s.slot = undefined;
        return null;
      case 'action':
        if (o.action === 'any_clinic') {
          s.anyClinic = true;
          return null;
        }
        if (o.action === 'drop_service' || o.action === 'drop_doctor') {
          delete s.entities[o.action === 'drop_service' ? 'serviceQuery' : 'doctorName'];
          s.target = undefined;
          s.visit = undefined;
          if (!s.goal) s.goal = 'book';
          return null;
        }
        if (o.action === 'replace' && s.conflictRef) return this.replaceConflicting(turn);
        s.slot = undefined; // other_time
        s.conflictRef = undefined;
        return null;
    }
  }

  private async onReply(turn: Turn, exp: Expectation, reply: 'yes' | 'no'): Promise<Reply | null> {
    const s = turn.state;
    if (exp.kind === 'confirm') {
      if (reply === 'no') {
        if (s.goal === 'book') {
          s.slot = undefined;
          // В отказе уже есть новое пожелание по времени — сразу показать варианты.
          const e = turn.frame.entities ?? {};
          if (e.date || e.dayOfWeek || e.relativeDay || e.time || e.timeOfDay || e.nextWeek || e.clinic || turn.frame.unset?.length) return null;
          // Впереди ещё цели — не спрашивать «другое время?», а перейти к следующей.
          if (s.queue.length) return this.finish(turn, { text: turn.T.t('declinedInQueue') });
          s.expectation = { kind: 'yes_no', field: 'proceed' };
          return { text: 'Хорошо, не записываю. Подобрать другое время?', quickReplies: YES_NO };
        }
        return this.finish(turn, { text: 'Хорошо, ничего не меняю.' });
      }
      if (s.goal === 'book') return this.doBook(turn);
      if (s.goal === 'cancel') return this.doCancel(turn);
      if (s.goal === 'reschedule') return this.doReschedule(turn);
      return null;
    }
    if (exp.kind === 'yes_no' && exp.field === 'hasReferral') {
      s.hasReferral = reply === 'yes';
      return null;
    }
    if (exp.kind === 'yes_no' && exp.field === 'proceed') {
      if (reply === 'no') return this.finish(turn, { text: s.queue.length ? turn.T.t('declinedInQueue') : turn.T.t('thanks') });
      s.goal = 'book';
      return null;
    }
    return null;
  }

  // ── Запись ────────────────────────────────────────────────────────────────

  private async book(turn: Turn): Promise<Reply> {
    const s = turn.state;
    const { T, profile, booking } = turn;

    // 1. Кого/что
    if (!s.target && s.entities.doctorName && s.entities.serviceQuery) {
      const r = await this.serviceAtDoctor(turn);
      if (r) return r;
    }
    if (!s.target) {
      const r = await resolveTarget(s.entities, { clinicNetId: turn.session.clinicNetId, search: this.deps.search, profile });
      if (r.kind === 'missing') return { text: T.t('askTarget') };
      if (r.kind === 'none') return { text: T.t('notFound', { query: r.query }) };
      if (r.kind === 'choice') return this.offer(turn, T.t('chooseTarget'), await this.targetOptions(turn, r.targets));
      if (r.kind === 'areas') return this.offer(turn, T.t('chooseArea'), r.areas.map((a) => ({ kind: 'area', targets: a.targets, aliases: a.aliases, label: a.label })));
      s.target = r.target;
      if (s.entities.symptom && !s.entities.speciality && r.target.kind === 'speciality') {
        const a = await this.deps.answers.symptoms(s.entities.symptom, r.target.title, this.answerCtx(turn));
        this.usage(turn, a);
        if (a.text) turn.prefix.push(a.text);
      }
    }

    // 2. Услуга: на приёме врача / по направлению
    if (s.target.kind === 'service') {
      const svc = s.target;
      if (svc.atDoctorVisit && svc.direction) {
        // Сама услуга — приём/консультация: пояснение «выполняется на приёме» лишнее.
        if (!/^(консультац|при[её]м|осмотр)/i.test(svc.name.trim())) turn.prefix.push(T.t('atDoctorVisit', { service: svc.name }));
        const r = await resolveTarget({ speciality: svc.direction, child: s.entities.child }, { clinicNetId: turn.session.clinicNetId, search: this.deps.search, profile });
        if (r.kind === 'single') s.target = r.target;
      } else if (!svc.selfBooking) {
        return this.referral(turn, svc);
      }
    }

    // 3. Время
    if (!s.slot) {
      const r = await this.pickSlot(turn);
      if (r) return r;
    }
    const slot = s.slot!;

    // 4. Тип приёма (первичный/повторный)
    const toDoctor = s.target!.kind !== 'service';
    if (toDoctor && s.visit === undefined && profile.features.visitTypeQuestion && booking.capabilities().visitServices && slot.doctorId) {
      const visits = await booking.visitServices(slot.doctorId, slot.clinicId);
      const primary = visits.find((v) => /первич/i.test(v.name));
      const repeat = visits.find((v) => /повтор/i.test(v.name));
      if (s.entities.visitType) s.visit = (s.entities.visitType === 'primary' ? primary : repeat) ?? null;
      else if (primary && repeat) {
        const showPrice = profile.features.showPrices === 'always';
        s.expectation = { kind: 'visit_type' };
        const options: Option[] = [primary, repeat].map((v) => ({ kind: 'visit', visit: v, label: visitLabel(v, showPrice) }));
        return this.offer(turn, T.t('askVisitType'), options, { kind: 'visit_type' });
      } else s.visit = primary ?? repeat ?? null;
    }

    // 5. Данные пациента
    const need = this.missingPatientFields(turn);
    if (need.length) {
      if (!booking.capabilities().guestBooking) return { text: T.t('needLogin') };
      s.expectation = { kind: 'patient_data', fields: need };
      return { text: this.askPatientData(turn, need) };
    }

    // 6. Подтверждение
    s.expectation = { kind: 'confirm' };
    return { text: T.t('confirmBooking', { summary: this.summary(turn) }), quickReplies: [{ label: 'Подтверждаю', payload: 'yes' }, { label: 'Нет', payload: 'no' }] };
  }

  private async pickSlot(turn: Turn): Promise<Reply | null> {
    const s = turn.state;
    const { T } = turn;
    const now = this.now();
    const win: { mode: 'nearest' | 'day' | 'week'; date?: string } = slotWindow(s.entities, now);

    // Клиника, названная пациентом: искать только там. Не нашли такую — сказать, а не молча показать все.
    let wanted: Clinic[] = [];
    if (s.entities.clinic) {
      const all = await turn.catalog.clinics().catch(() => [] as Clinic[]);
      wanted = matchClinics(s.entities.clinic, all);
      if (!wanted.length) {
        turn.prefix.push(T.t('clinicNotFound', { clinic: s.entities.clinic, list: all.map((c) => c.name).join('; ') }));
        delete s.entities.clinic;
      }
    }
    // Цель есть в нескольких клиниках сети, а клинику не назвали — сначала спросить где.
    if (!wanted.length && s.goal === 'book' && !s.anyClinic) {
      const r = await this.askClinic(turn);
      if (r) return r;
    }
    const ids = new Set(wanted.map((c) => c.id));
    const clinicName = wanted.length === 1 ? wanted[0].name : '';
    const multiNet = (await this.netClinics(turn)).length > 1;
    const clinicId = wanted.length === 1 ? wanted[0].id : undefined;
    const atClinic = (sl: Slot[]) => (ids.size ? sl.filter((x) => ids.has(x.clinicId)) : sl);
    // Прошедшее время сегодня не предлагать, даже если МИС его отдала.
    const todayStr = toDateStr(now);
    const nowHHMM = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const notPast = (x: Slot) => x.date > todayStr || (x.date === todayStr && x.time >= nowHHMM);
    const prepare = (sl: Slot[], e: FrameEntities) =>
      this.forAge(atClinic(filterSlots(sl, e, now)), s.entities.child).filter((x) => notPast(x) && !this.overlapsBooked(turn, x));
    const load = async (mode: 'nearest' | 'day' | 'week', date?: string, cid = clinicId) => this.loadSlots(turn, mode, date, cid);

    // Перенос «на другой день»: ближайшие дни после даты переносимой записи.
    if (s.excludeDate && win.mode === 'nearest') {
      win.mode = 'week';
      win.date = nextDay(s.excludeDate);
    }
    const notExcluded = (sl: Slot[]) => (s.excludeDate ? sl.filter((x) => x.date !== s.excludeDate) : sl);
    const { time, timeOfDay } = s.entities;
    // «Ближайшее» в МИС — первый свободный день и до 5 слотов: с пожеланием по времени смотреть по неделям.
    let slots = win.mode === 'nearest' && (time || timeOfDay)
      ? await this.searchAhead(toDateStr(now), (from) => load('week', from), (sl) => notExcluded(prepare(sl, s.entities)))
      : notExcluded(prepare(await load(win.mode, win.date), s.entities));

    if (time && slots.length) {
      const exact = slots.find((x) => x.time === time);
      if (exact && (win.mode !== 'day' || exact.date === win.date)) {
        // Пациент спросил про другую клинику — ответить на вопрос, а не только показать подтверждение.
        if (clinicName && turn.changed?.includes('clinic')) turn.prefix.push(T.t('clinicHasTime', { clinic: clinicName }));
        s.slot = exact;
        return null;
      }
      const near = byTime(slots.filter((x) => x.date === slots[0].date), time).near;
      // «В 7:00 приёма нет» (вне часов / перерыв) ≠ «в 12:00 занято»; МИС без часов — нейтрально.
      const hours = await this.timeVsHours(turn, time, slots[0].date, clinicId);
      const key = { closed: 'timeClosed', busy: 'timeTaken', unknown: 'timeNoFree' }[hours];
      const nearClinics = new Set(near.map((x) => x.clinicId)).size > 1;
      const where = clinicName || (multiNet && !nearClinics ? near[0]?.clinicName ?? '' : '');
      const title = where ? T.t(`${key}At`, { time, clinic: where }) : T.t(key, { time });
      return this.offer(turn, title, near.map((sl) => ({ kind: 'slot', slot: sl, label: slotLabel(sl, s.target?.kind === 'speciality', nearClinics) })));
    }

    // На желаемое (день, время суток, время) всё занято — сказать и показать ближайшее: сначала с тем же
    // временем суток, потом любое.
    let nearestTitle = false;
    if (slots.length === 0) {
      // Порядок: после желаемого дня → с сегодняшнего (раньше желаемого) — сначала с тем же временем суток, потом любое.
      const today = toDateStr(now);
      const from = win.date && win.date > today ? win.date : today;
      const starts = from > today ? [from, today] : [from];
      const withTod = { ...s.entities, now: undefined };
      const tries: Array<[string, FrameEntities, boolean]> = [
        ...starts.map((d): [string, FrameEntities, boolean] => [d, withTod, false]),
        ...(timeOfDay ? starts.map((d): [string, FrameEntities, boolean] => [d, { ...withTod, timeOfDay: undefined }, true]) : []),
      ];
      let ahead: Slot[] = [];
      let anyTime = false;
      for (const [d, e, relaxed] of tries) {
        ahead = await this.searchAhead(d, (x) => load('week', x), (sl) => notExcluded(prepare(sl, e)));
        if (ahead.length) {
          anyTime = relaxed;
          break;
        }
      }
      if (ahead.length) {
        const busy = busyText(s.entities, win, clinicName);
        // «вечером» без дня и вечера нет вообще — одной фразы «Вечером … мест нет» достаточно.
        if (busy && !(anyTime && win.mode === 'nearest')) turn.prefix.push(busy);
        if (anyTime) turn.prefix.push(T.t('noTimeOfDayAhead', { tod: capitalize(TOD_WORD[timeOfDay!]) }));
        slots = ahead;
        nearestTitle = !!busy || anyTime;
      }
    }
    if (slots.length === 0 && ids.size) {
      // В названной клинике нет — показать, где есть, и не держаться за эту клинику.
      const relaxed = { ...s.entities, now: undefined, timeOfDay: undefined };
      const elsewhere = await this.searchAhead(win.date ?? toDateStr(now), (d) => load('week', d, null), (sl) => notExcluded(this.forAge(filterSlots(sl, relaxed, now), s.entities.child)));
      if (elsewhere.length) {
        turn.prefix.push(T.t('noSlotsAt', { clinic: clinicName || s.entities.clinic! }));
        delete s.entities.clinic;
        slots = elsewhere;
        nearestTitle = true;
      }
    }
    if (slots.length === 0) {
      if (s.target?.kind === 'service') {
        // Нет расписания — заявка администратору.
        return this.operatorRequest(turn, s.target.name, 'Нет свободного времени в расписании');
      }
      return this.finish(turn, { text: T.t('noSlots') });
    }

    const perDoctor = s.target?.kind === 'speciality';
    // Хотели конкретное время: сначала оно же в ближайшие дни, иначе ближайшее к нему в первый свободный день.
    const byWish = time ? closestToTime(slots, time) : perDoctor ? firstPerDoctor(slots) : slots;
    const options = byWish.slice(0, MAX_SLOT_OPTIONS);
    const manyClinics = new Set(options.map((o) => o.clinicId)).size > 1;
    const who = s.target && s.target.kind !== 'speciality' ? targetLabel(s.target) : '';
    // В сети несколько клиник — всегда сказать где: в заголовке (все слоты в одной) или у каждого слота.
    const at = multiNet && !manyClinics ? options[0].clinicName : '';
    const title = nearestTitle
      ? at ? T.t('chooseNearestAt', { clinic: at }) : T.t('chooseNearest')
      : who ? T.t('chooseSlotFor', { who: at ? `${who}, ${at}` : who })
      : at ? T.t('chooseSlotAt', { clinic: at }) : T.t('chooseSlot');
    return this.offer(turn, title, options.map((sl) => ({ kind: 'slot', slot: sl, label: slotLabel(sl, perDoctor || !!time, manyClinics) })));
  }

  /** Названное время относительно часов приёма цели на дату: вне часов / в часах (значит, занято) / неизвестно. */
  private async timeVsHours(turn: Turn, time: string, date: string, clinicId?: number): Promise<'closed' | 'busy' | 'unknown'> {
    const t = turn.state.target;
    if (!t || !turn.booking.workingHours) return 'unknown';
    const q = t.kind === 'service' ? { serviceId: t.serviceId } : { doctorIds: t.kind === 'doctor' ? [t.doctorId] : t.doctorIds.slice(0, MAX_DOCTORS_AT_CLINIC) };
    const hours = await turn.booking.workingHours({ ...q, clinicId, date }).catch(() => null);
    if (!hours?.length) return 'unknown';
    return hours.some((h) => time >= h.start && time < h.end) ? 'busy' : 'closed';
  }

  /** Неделя за неделей (до 3) от даты: первая неделя, где после фильтра есть слоты. */
  private async searchAhead(from: string, loadWeek: (date: string) => Promise<Slot[]>, keep: (sl: Slot[]) => Slot[]): Promise<Slot[]> {
    for (let w = 0; w < WEEKS_AHEAD; w++) {
      const found = keep(await loadWeek(addDaysStr(from, 7 * w)));
      if (found.length) return found.sort((a, b) => a.start.localeCompare(b.start));
    }
    return [];
  }

  /** clinicId: только эта клиника (null — явно во всех). */
  private async loadSlots(turn: Turn, mode: 'nearest' | 'day' | 'week', date?: string, clinicId?: number | null): Promise<Slot[]> {
    const t = turn.state.target!;
    const cid = clinicId ?? undefined;
    if (t.kind === 'doctor') return turn.booking.findSlots({ doctorId: t.doctorId, mode, date, clinicId: cid });
    if (t.kind === 'service') return turn.booking.findSlots({ serviceId: t.serviceId, mode, date, clinicId: cid });
    // В названной клинике врачей может не оказаться среди первых — смотреть шире (запрос всё равно по клинике).
    const limit = cid ? MAX_DOCTORS_AT_CLINIC : MAX_DOCTORS_FOR_SLOTS;
    const lists = await Promise.all(
      t.doctorIds.slice(0, limit).map((doctorId) => turn.booking.findSlots({ doctorId, mode, date, clinicId: cid }).catch(() => [] as Slot[])),
    );
    return lists.flat().sort((a, b) => a.start.localeCompare(b.start));
  }

  /** Взрослому не предлагать детскую клинику (и наоборот), если есть другие варианты. */
  private forAge(slots: Slot[], child?: boolean): Slot[] {
    const kids = (s: Slot) => /детск/i.test(s.clinicName);
    const f = slots.filter((s) => (child ? kids(s) : !kids(s)));
    return f.length ? f : slots;
  }

  private async referral(turn: Turn, svc: Extract<Target, { kind: 'service' }>): Promise<Reply> {
    const s = turn.state;
    const { T, profile } = turn;
    if (s.hasReferral === undefined && s.entities.hasReferral !== undefined) s.hasReferral = s.entities.hasReferral;
    if (s.hasReferral === undefined) {
      s.expectation = { kind: 'yes_no', field: 'hasReferral' };
      return { text: T.t('askReferral', { service: svc.name }), quickReplies: YES_NO };
    }
    const flow = profile.features.referralFlow;
    if (s.hasReferral && flow === 'operator') return this.operatorRequest(turn, svc.name, 'Есть направление');
    if (s.hasReferral && flow === 'off') return this.finish(turn, { text: T.t('referralByPhone', { service: svc.name }) });
    // Нет направления (или flow=doctor) — предложить врача направления.
    const direction = svc.direction ?? 'терапевт';
    const r = await resolveTarget({ speciality: direction, child: s.entities.child }, { clinicNetId: turn.session.clinicNetId, search: this.deps.search, profile });
    if (r.kind !== 'single') return this.finish(turn, { text: T.t('referralByPhone', { service: svc.name }) });
    s.target = r.target;
    s.hasReferral = undefined;
    s.expectation = { kind: 'yes_no', field: 'proceed' };
    return { text: T.t('noReferral', { service: svc.name, direction: targetLabel(r.target) }), quickReplies: YES_NO };
  }

  private async operatorRequest(turn: Turn, serviceName: string, notes: string): Promise<Reply> {
    const s = turn.state;
    const need = this.missingPatientFields(turn);
    if (need.length) {
      s.expectation = { kind: 'patient_data', fields: need };
      return { text: turn.T.t('askPatientData') };
    }
    const t = s.target;
    await turn.booking.createOperatorRequest({
      serviceId: t?.kind === 'service' ? t.serviceId : undefined,
      doctorId: t?.kind === 'doctor' ? t.doctorId : undefined,
      patient: this.patient(turn),
      notes: `${notes}. ${serviceName}`,
      sessionId: turn.session.id,
    });
    return this.finish(turn, { text: turn.T.t('operatorRequest', { service: serviceName }) });
  }

  private async doBook(turn: Turn): Promise<Reply> {
    const s = turn.state;
    const slot = s.slot;
    if (!slot || !s.target) return this.book(turn);
    const res = await turn.booking.book({
      slot,
      doctorId: s.target.kind === 'service' ? undefined : slot.doctorId,
      serviceId: s.target.kind === 'service' ? s.target.serviceId : undefined,
      visitServiceId: s.visit?.id,
      patient: this.patient(turn),
    });
    if (res.status === 'booked') {
      this.rememberBooked(turn, res.appointmentRef);
      return this.finish(turn, { text: turn.T.t('booked', { summary: this.summary(turn) }) });
    }
    if (res.status === 'conflict') {
      s.conflictRef = res.existingRef;
      const options: Option[] = [
        ...(res.existingRef ? [{ kind: 'action' as const, action: 'replace' as const, label: 'Заменить старую запись' }] : []),
        { kind: 'action', action: 'other_time', label: 'Выбрать другое время' },
      ];
      return this.offer(turn, turn.T.t('conflict', { description: res.description ?? 'запись на это время' }), options);
    }
    if (res.reason === 'patient_data_required') {
      s.expectation = { kind: 'patient_data', fields: ['fullName', 'phone', 'birthday'] };
      return { text: turn.T.t('askPatientData') };
    }
    if (res.reason === 'slot_taken' || res.reason === 'past_time') {
      s.slot = undefined;
      turn.prefix.push(res.message);
      return this.book(turn);
    }
    return this.finish(turn, { text: turn.T.t('bookFailed', { reason: res.message }) });
  }

  private async replaceConflicting(turn: Turn): Promise<Reply> {
    const s = turn.state;
    const ref = s.conflictRef!;
    const cancelled = await turn.booking.cancel(ref, this.patient(turn));
    s.conflictRef = undefined;
    if (cancelled.success) this.forgetBooked(turn, ref);
    if (!cancelled.success) return this.finish(turn, { text: turn.T.t('cancelFailed', { reason: cancelled.message }) });
    return this.doBook(turn);
  }

  // ── Вопросы ───────────────────────────────────────────────────────────────

  private async info(turn: Turn): Promise<Reply> {
    const s = turn.state;
    const { T, profile } = turn;
    const q = turn.frame.question ?? (s.entities.serviceQuery ? 'has_service' : s.entities.doctorName ? 'schedule' : 'other');
    // «Болит голова, к кому идти?» — подобрать специалиста и показать время, а не отвечать общими словами.
    if ((q === 'other' || turn.frame.subject === 'symptom') && s.entities.symptom && !['price', 'address', 'hours'].includes(q)) {
      s.goal = 'book';
      return this.book(turn);
    }
    const enabled = profile.features.questions as string[];
    if (!enabled.includes(q)) return this.freeAnswer(turn);

    if (q === 'address') {
      const clinics = await turn.catalog.clinics();
      return this.finish(turn, { text: `${T.t('addresses')}\n${clinics.map((c) => `- ${c.name}${c.address ? ` — ${c.address}` : ''}${c.phone ? `, ${c.phone}` : ''}`).join('\n')}` });
    }
    if (q === 'hours') {
      if (profile.info.hours) return this.finish(turn, { text: profile.info.hours });
      const phones = (await turn.catalog.clinics()).filter((c) => c.phone).map((c) => `- ${c.name}: ${c.phone}`);
      return this.finish(turn, { text: [T.t('hoursUnknown'), ...phones].join('\n') });
    }
    if (q === 'preparation') {
      // Памяток по подготовке в каталоге нет — не просить модель сочинять, дать телефоны и предложить запись.
      const phones = (await turn.catalog.clinics()).filter((c) => c.phone).map((c) => `- ${c.name}: ${c.phone}`);
      const r0 = await resolveTarget(s.entities, { clinicNetId: turn.session.clinicNetId, search: this.deps.search, profile });
      const what = r0.kind === 'single' ? `«${targetLabel(r0.target)}»` : 'исследованию';
      if (r0.kind === 'single') s.target = r0.target;
      s.goal = 'book';
      s.expectation = { kind: 'yes_no', field: 'proceed' };
      return { text: [T.t('preparationUnknown', { what }), ...phones, '', T.t('offerBooking')].join('\n'), quickReplies: YES_NO };
    }
    if (q === 'walk_in') {
      const key = { yes: 'walkInYes', no: 'walkInNo', unknown: 'walkInUnknown' }[profile.features.walkIn];
      turn.prefix.push(T.t(key));
      if (s.entities.symptom || s.entities.speciality || s.entities.doctorName || s.entities.serviceQuery) {
        s.goal = 'book';
        s.entities.now = true;
        return this.book(turn);
      }
      return this.finish(turn, { text: '' });
    }

    // Цель уже выбрана (кнопкой или раньше в диалоге) — вопрос о ней, а не новый поиск.
    const r: Awaited<ReturnType<typeof resolveTarget>> = s.target
      ? { kind: 'single', target: s.target }
      : await resolveTarget(s.entities, { clinicNetId: turn.session.clinicNetId, search: this.deps.search, profile });
    if (r.kind === 'missing') return this.freeAnswer(turn);
    if (r.kind === 'none') return this.finish(turn, { text: T.t('notFound', { query: r.query }) });
    if (r.kind === 'choice' || r.kind === 'areas') {
      s.goal = 'book';
      if (r.kind === 'areas') return this.offer(turn, T.t('chooseArea'), r.areas.map((a) => ({ kind: 'area', targets: a.targets, aliases: a.aliases, label: a.label })));
      return this.offer(turn, T.t('chooseTarget'), await this.targetOptions(turn, r.targets));
    }
    s.target = r.target;

    if (q === 'has_service' && r.target.kind === 'service') {
      s.expectation = { kind: 'yes_no', field: 'proceed' };
      return { text: `Да, «${r.target.name}» есть. ${T.t('offerBooking')}`, quickReplies: YES_NO };
    }
    if (q === 'price') return this.price(turn, r.target);
    if (q === 'schedule') {
      s.goal = 'book';
      const asked = slotWindow(s.entities, this.now()).date;
      const r2 = await this.pickSlot(turn);
      if (r2 && asked && s.options.some((o) => o.kind === 'slot' && o.slot.date === asked) && !turn.prefix.length) {
        const who = r2.text.split('\n')[0];
        return { ...r2, text: r2.text.replace(who, `Да, ${targetLabel(r.target)} принимает в этот день. Свободное время:`) };
      }
      if (r2) return r2;
      return this.book(turn);
    }
    return this.freeAnswer(turn);
  }

  private async price(turn: Turn, t: Target): Promise<Reply> {
    const s = turn.state;
    const lines: string[] = [];
    if (t.kind === 'service') {
      const prices = t.clinics.filter((c) => c.price).map((c) => `- ${c.name}: ${t.priceFrom ? 'от ' : ''}${c.price} ₽`);
      lines.push(prices.length ? `«${t.name}»:\n${prices.join('\n')}` : `Цену «${t.name}» лучше уточнить у администратора.`);
    } else if (t.kind === 'doctor') {
      const visits = await turn.booking.visitServices(t.doctorId).catch(() => [] as VisitService[]);
      const p = visitPrices(visits);
      lines.push(p.length ? `Стоимость приёма — ${targetLabel(t)}:\n${p.map((x) => `- ${capitalize(x)}`).join('\n')}` : `Цену приёма лучше уточнить у администратора.`);
    } else {
      // Цена у каждого врача своя — построчно по врачам, иначе непонятно, чья это цена.
      const ids = t.doctorIds.slice(0, MAX_DOCTORS_PRICE);
      const [doctors, visits] = await Promise.all([
        Promise.resolve().then(() => turn.catalog.doctors()).catch(() => [] as Doctor[]),
        Promise.all(ids.map((id) => turn.booking.visitServices(id).catch(() => [] as VisitService[]))),
      ]);
      const names = new Map(doctors.map((d) => [d.id, d.name]));
      const rows = ids
        .map((id, i) => ({ name: names.get(id), p: visitPrices(ofSpeciality(visits[i], t.title)) }))
        .filter((r) => r.name && r.p.length)
        .map((r) => `- ${shortName(r.name!)}: ${r.p.join(', ')}`);
      const more = t.doctorIds.length > ids.length ? '\nУ других врачей цену подскажу, когда выберете врача.' : '';
      lines.push(rows.length ? `Стоимость приёма (${t.title.toLowerCase()}) зависит от врача:\n${rows.join('\n')}${more}` : `Цену приёма лучше уточнить у администратора.`);
    }
    s.goal = 'book';
    s.expectation = { kind: 'yes_no', field: 'proceed' };
    return { text: `${lines.join('\n')}\n\n${turn.T.t('offerBooking')}`, quickReplies: YES_NO };
  }

  // ── Записи пациента ───────────────────────────────────────────────────────

  private async listAppointments(turn: Turn): Promise<Appointment[] | Reply> {
    const caps = turn.booking.capabilities();
    const p = this.patient(turn);
    const booked = turn.session.booked ?? [];
    const canList =
      (caps.patientAppointments === 'client_id' && !!p.clientId) || (caps.patientAppointments === 'phone' && !!p.data?.phone);
    // Гость без кабинета видит записи, сделанные в этом диалоге.
    if (!canList) return booked.length ? booked : { text: turn.T.t('needLogin') };
    const fromMis = await turn.booking.patientAppointments(p);
    return [...fromMis, ...booked.filter((b) => !fromMis.some((m) => m.ref === b.ref))];
  }

  private async myAppointments(turn: Turn): Promise<Reply> {
    const list = await this.listAppointments(turn);
    if (!Array.isArray(list)) return this.finish(turn, list);
    if (list.length === 0) return this.finish(turn, { text: turn.T.t('noAppointments') });
    return this.finish(turn, { text: `${turn.T.t('appointmentsList')}\n${list.map((a) => `- ${appointmentLabel(a)}`).join('\n')}` });
  }

  private async changeAppointment(turn: Turn): Promise<Reply> {
    const s = turn.state;
    const { T } = turn;
    if (!s.appointment) {
      const list = await this.listAppointments(turn);
      if (!Array.isArray(list)) return this.finish(turn, list);
      const day = slotWindow(s.entities, this.now()).date;
      const name = (s.entities.doctorName ?? s.entities.speciality ?? s.entities.serviceQuery ?? '').toLowerCase().slice(0, 5);
      const matching = list.filter((a) =>
        (!day || a.date === day) &&
        (!name || [a.doctorName, a.speciality, a.serviceName].some((x) => x?.toLowerCase().includes(name))),
      );
      const candidates = matching.length ? matching : list;
      if (candidates.length === 0) return this.finish(turn, { text: T.t('noAppointments') });
      if (candidates.length > 1) {
        return this.offer(turn, T.t('chooseAppointment'), candidates.slice(0, 8).map((a) => ({ kind: 'appointment', appointment: a, label: appointmentLabel(a) })));
      }
      s.appointment = candidates[0];
    }
    const a = s.appointment;

    if (s.goal === 'cancel') {
      s.expectation = { kind: 'confirm' };
      return { text: T.t('confirmCancel', { summary: appointmentLabel(a) }), quickReplies: [{ label: 'Отменить', payload: 'yes' }, { label: 'Нет', payload: 'no' }] };
    }

    // Перенос: новое время к тому же врачу / на ту же услугу; «на другой день» — без этой даты.
    if (/друг(ой|ие|ую)\s+(день|дни|дату|число)/i.test(turn.text)) s.excludeDate = a.date;
    if (!s.target) {
      if (a.doctorId) s.target = { kind: 'doctor', doctorId: a.doctorId, name: a.doctorName ?? '' };
      else if (a.serviceId !== undefined) {
        s.target = { kind: 'service', serviceId: a.serviceId, name: a.serviceName ?? '', selfBooking: true, atDoctorVisit: false, direction: null, clinics: [], priceFrom: false };
      } else {
        return this.finish(turn, { text: 'Перенести эту запись можно по телефону клиники.' });
      }
    }
    if (!s.slot) {
      const r = await this.pickSlot(turn);
      if (r) return r;
    }
    s.expectation = { kind: 'confirm' };
    return {
      text: T.t('confirmReschedule', { old: appointmentLabel(a), new: `${lowerFirst(s.slot!.dateLabel)}, ${s.slot!.time}` }),
      quickReplies: [{ label: 'Перенести', payload: 'yes' }, { label: 'Нет', payload: 'no' }],
    };
  }

  private async doCancel(turn: Turn): Promise<Reply> {
    const a = turn.state.appointment;
    if (!a) return this.changeAppointment(turn);
    const res = await turn.booking.cancel(a.ref, this.patient(turn));
    if (res.success) this.forgetBooked(turn, a.ref);
    return this.finish(turn, { text: res.success ? turn.T.t('cancelled') : turn.T.t('cancelFailed', { reason: res.message }) });
  }

  private async doReschedule(turn: Turn): Promise<Reply> {
    const s = turn.state;
    if (!s.appointment || !s.slot || !s.target) return this.changeAppointment(turn);
    const res = await turn.booking.reschedule(s.appointment.ref, {
      slot: s.slot,
      doctorId: s.target.kind === 'service' ? undefined : s.slot.doctorId,
      serviceId: s.target.kind === 'service' ? s.target.serviceId : undefined,
      patient: this.patient(turn),
    });
    if (res.status === 'booked') {
      this.forgetBooked(turn, s.appointment.ref);
      this.rememberBooked(turn, res.appointmentRef);
      return this.finish(turn, { text: turn.T.t('rescheduled', { summary: this.summary(turn) }) });
    }
    return this.finish(turn, { text: turn.T.t('bookFailed', { reason: res.message }) });
  }

  /**
   * «На УЗИ к Попович» — услуга у конкретного врача. Есть такой тип приёма у врача — записать к нему
   * с этим типом; врач сам этой специальности — к нему; иначе честно сказать и дать выбор.
   * null — цель выбрана (или врач не найден однозначно — обычный порядок: врач по фамилии).
   */
  private async serviceAtDoctor(turn: Turn): Promise<Reply | null> {
    const s = turn.state;
    const { T, profile, booking } = turn;
    const ctx = { clinicNetId: turn.session.clinicNetId, search: this.deps.search, profile };
    const doc = await resolveTarget({ doctorName: s.entities.doctorName }, ctx);
    if (doc.kind !== 'single' || doc.target.kind !== 'doctor') return null;
    const doctor = doc.target;
    const query = s.entities.serviceQuery!;
    const shown = prettyQuery(query);

    if (booking.capabilities().visitServices) {
      const visits = await booking.visitServices(doctor.doctorId).catch(() => [] as VisitService[]);
      if (visits.length) {
        const hits = await this.deps.search.search(turn.session.clinicNetId, query, { kinds: ['service'], limit: 60 });
        const ids = new Set(relevantHits(hits).map((h) => h.entityId));
        const match = visits.find((v) => ids.has(String(v.id)));
        if (match) {
          s.target = doctor;
          s.visit = match;
          return null;
        }
      }
    }
    const spec = await resolveTarget({ speciality: query }, ctx);
    if (spec.kind === 'single' && spec.target.kind === 'speciality' && spec.target.doctorIds.includes(doctor.doctorId)) {
      s.target = doctor;
      return null;
    }
    const name = shortName(doctor.name);
    return this.offer(turn, T.t('serviceNotAtDoctor', { doctor: doctor.name, speciality: (doctor.speciality ?? 'врач').toLowerCase(), service: shown }), [
      { kind: 'action', action: 'drop_service', label: T.t('onlyDoctor', { doctor: name }) },
      { kind: 'action', action: 'drop_doctor', label: T.t('onlyService', { service: shown }) },
    ]);
  }

  /** Слот пересекается с записью, сделанной в этом диалоге (вторая цель из той же реплики). */
  private overlapsBooked(turn: Turn, sl: Slot): boolean {
    const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
    return (turn.session.booked ?? []).some((b) => b.date === sl.date && Math.abs(toMin(b.time) - toMin(sl.time)) < 30);
  }

  // ── Свободный ответ ───────────────────────────────────────────────────────

  private async freeAnswer(turn: Turn): Promise<Reply> {
    turn.sayUsed = true;
    if (!turn.text) return { text: turn.T.t('fallback') };
    const res = await this.deps.answers.agent(turn.text, turn.catalog, this.answerCtx(turn));
    this.usage(turn, res);
    return { text: res.text || turn.T.t('fallback') };
  }

  // ── Вспомогательное ───────────────────────────────────────────────────────

  private async netClinics(turn: Turn): Promise<Clinic[]> {
    turn.clinics ??= await turn.catalog.clinics().catch(() => [] as Clinic[]);
    return turn.clinics;
  }

  /** Список врачей/услуг на выбор — у каждого варианта, где он есть («— на Русском поле, на Северном»). */
  private async targetOptions(turn: Turn, targets: Target[]): Promise<Option[]> {
    const clinics = await this.netClinics(turn);
    return targets.map((t) => {
      const ids = targetClinicIds(t);
      const at = clinics.length > 1 && ids ? clinics.filter((c) => ids.includes(c.id)) : [];
      const where = !at.length ? '' : at.length === clinics.length && at.length > 2 ? ' — во всех клиниках' : ` — ${at.map((c) => shortClinic(c.name, clinics)).join(', ')}`;
      return { kind: 'target', target: t, label: `${targetLabel(t)}${where}` };
    });
  }

  /** Цель есть в 2+ клиниках сети — спросить, где удобнее (или «любая — ближайшее время»). */
  private async askClinic(turn: Turn): Promise<Reply | null> {
    const t = turn.state.target;
    const ids = t ? targetClinicIds(t) : null;
    if (!ids) return null;
    const at = (await this.netClinics(turn)).filter((c) => ids.includes(c.id));
    if (at.length < 2) return null;
    const what = t!.kind === 'speciality' ? t!.title : targetLabel(t!);
    return this.offer(turn, turn.T.t('chooseClinic', { what: capitalize(what) }), [
      ...at.map((c): Option => ({ kind: 'clinic', clinic: c, label: c.name })),
      { kind: 'action', action: 'any_clinic', label: turn.T.t('anyClinic') },
    ]);
  }

  private offer(turn: Turn, title: string, options: Option[], expectation?: Expectation): Reply {
    const s = turn.state;
    s.options = options;
    s.expectation = expectation ?? {
      kind: 'choice',
      options: options.map((o) => ({ label: o.label, aliases: aliasesOf(o) })),
    };
    return { text: `${title}\n${numbered(options)}`, quickReplies: choiceButtons(options) };
  }

  /** Первый раз — всё одним сообщением; если часть данных уже есть — только недостающее. */
  private askPatientData(turn: Turn, need: Array<'fullName' | 'phone' | 'birthday'>): string {
    const p = turn.session.patient;
    const hasSome = !!(p?.lastName || p?.phone || p?.birthday);
    if (!hasSome) return turn.T.t('askPatientData');
    const names = { fullName: 'ФИО', phone: 'телефон', birthday: 'дату рождения' };
    const list = need.map((f) => names[f]);
    const text = list.length > 1 ? `${list.slice(0, -1).join(', ')} и ${list[list.length - 1]}` : list[0];
    return turn.T.t('askPatientDataRest', { fields: text });
  }

  private missingPatientFields(turn: Turn): Array<'fullName' | 'phone' | 'birthday'> {
    if (turn.session.clientId) return [];
    const caps = turn.booking.capabilities();
    const fields = [...new Set([...turn.profile.patientFields, ...caps.guestRequiredFields])];
    const p = turn.session.patient;
    return fields.filter((f) => (f === 'fullName' ? !(p?.lastName && p?.firstName) : !p?.[f]));
  }

  private patient(turn: Turn): PatientIdentity {
    return { clientId: turn.session.clientId, data: turn.session.patient, sessionRefs: (turn.session.booked ?? []).map((b) => b.ref) };
  }

  /** Запомнить запись этого диалога (для отмены/переноса гостем). */
  private rememberBooked(turn: Turn, ref: string | null | undefined): void {
    const s = turn.state;
    const slot = s.slot;
    if (!ref || !slot) return;
    const t = s.target;
    const a: Appointment = {
      ref,
      kind: t?.kind === 'service' ? 'service' : 'doctor',
      date: slot.date,
      time: slot.time,
      clinicId: slot.clinicId,
      clinicName: slot.clinicName,
      doctorId: t?.kind === 'service' ? undefined : slot.doctorId,
      doctorName: slot.doctorName ?? (t?.kind === 'doctor' ? t.name : undefined),
      speciality: t?.kind === 'speciality' ? t.title : t?.kind === 'doctor' ? t.speciality : undefined,
      serviceId: t?.kind === 'service' ? t.serviceId : undefined,
      serviceName: t?.kind === 'service' ? t.name : undefined,
    };
    turn.session.booked = [...(turn.session.booked ?? []).filter((b) => b.ref !== ref), a];
  }

  private forgetBooked(turn: Turn, ref: string): void {
    if (turn.session.booked) turn.session.booked = turn.session.booked.filter((b) => b.ref !== ref);
  }

  private summary(turn: Turn): string {
    const s = turn.state;
    const showPrice = turn.profile.features.showPrices === 'always' || (turn.profile.features.showPrices === 'on_request' && !!s.visit);
    const lines: string[] = [];
    const t = s.target;
    if (t?.kind === 'service') lines.push(`Услуга: ${t.name}`);
    else if (s.slot?.doctorName || t?.kind === 'doctor') lines.push(`Врач: ${s.slot?.doctorName ?? (t as any).name}`);
    if (t?.kind === 'speciality') lines.push(`Специальность: ${t.title}`);
    if (s.visit) lines.push(`Приём: ${visitLabel(s.visit, showPrice)}`);
    if (s.slot) {
      lines.push(`Когда: ${s.slot.dateLabel}, ${s.slot.time}`);
      lines.push(`Где: ${s.slot.clinicName}`);
    }
    return lines.map((l) => `- ${l}`).join('\n');
  }

  private answerCtx(turn: Turn) {
    return {
      clinicNetId: turn.session.clinicNetId,
      mis: turn.mis,
      provider: turn.session.provider,
      model: turn.session.model,
      recent: turn.session.messages.slice(-5, -1),
    };
  }

  private usage(turn: Turn, res: AnswerResult): void {
    for (const u of res.usage) this.deps.onUsage?.(turn.session, res.task, u, res.promptHash);
  }

  private say(session: DialogSession, text: string, quickReplies?: QuickReply[]): Reply {
    session.messages.push({ role: 'assistant', content: text });
    session.updatedAt = Date.now();
    return quickReplies?.length ? { text, quickReplies } : { text };
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
}

/** Кнопка: "choice:2" / "yes" / "no" / "goal:book:service:<id>:<название>". */
export function payloadFrame(payload?: string): Frame | null {
  if (!payload) return null;
  const choice = /^choice:(\d+)$/.exec(payload);
  if (choice) return { choice: Number(choice[1]), entities: {} };
  if (payload === 'yes' || payload === 'no') return { reply: payload, entities: {} };
  const svc = /^book:service:(.+)$/.exec(payload);
  if (svc) return { goal: 'book', subject: 'service', entities: { serviceQuery: svc[1] } };
  const doc = /^book:doctor:(.+)$/.exec(payload);
  if (doc) return { goal: 'book', subject: 'doctor', entities: { doctorName: doc[1] } };
  return null;
}

const SUBJECT_KEYS = ['doctorName', 'speciality', 'serviceQuery'] as const;
const SUBJECT_KINDS: Record<(typeof SUBJECT_KEYS)[number], Array<'doctor' | 'speciality' | 'service'>> = {
  doctorName: ['doctor'],
  speciality: ['speciality'],
  serviceQuery: ['service', 'speciality'],
};

/** Слова текущего выбора: цель и то, чем её назвали (название услуги с кнопки остаётся, даже если цель стала врачом). */
function chosenWords(s: DialogState): string[] {
  const t = s.target!;
  const label = t.kind === 'service' ? t.name : t.kind === 'doctor' ? `${t.name} ${t.speciality ?? ''}` : t.title;
  return words([s.entities.serviceQuery, s.entities.speciality, s.entities.doctorName, label].filter(Boolean).join(' '));
}

/** Все слова названного уже есть в текущем выборе — без поиска. */
function restatesByWords(value: string, known: string[]): boolean {
  const ws = words(value).filter((w) => w.length >= 3);
  return ws.length > 0 && ws.every((w) => known.some((k) => k === w || sameStem(k, w)));
}

/** Выдача поиска указывает на текущий выбор: та же услуга/врач/специальность или услуга, выбранная кнопкой. */
function hitIsChosen(h: SearchHit, s: DialogState): boolean {
  const t = s.target!;
  if (t.kind === 'service' && h.kind === 'service' && h.entityId === String(t.serviceId)) return true;
  if (t.kind === 'doctor' && h.kind === 'doctor' && h.entityId === String(t.doctorId)) return true;
  if (t.kind === 'speciality' && h.kind === 'speciality' && normalize(h.title) === normalize(t.title)) return true;
  return !!s.entities.serviceQuery && h.kind === 'service' && normalize(h.title) === normalize(s.entities.serviceQuery);
}

function onlyPatientData(f: Frame): boolean {
  const keys = Object.entries(f.entities ?? {}).filter(([, v]) => v !== undefined).map(([k]) => k);
  const patient = ['lastName', 'firstName', 'secondName', 'phone', 'birthday'];
  return keys.length > 0 && keys.every((k) => patient.includes(k));
}

function hasSubject(f: Frame): boolean {
  const e = f.entities ?? {};
  return !!(e.doctorName || e.speciality || e.serviceQuery || e.symptom);
}

/** Факты (время, цены, запись) говорит только код — фраза модели с ними отбрасывается. */
const SAY_FACTS = /\d{1,2}[:.]\d{2}|₽|руб|запис(ала|ал|ываю|ую|ана|ан)(?![а-яё])|запишу|подтвержд|свободн|занят|нет времени|есть время|есть мест|нет мест/i;

/** allowQuestion=false: модель поняла запрос, следующий вопрос задаёт код — её вопрос лишний. */
export function safeSay(say?: string, allowQuestion = true): string | undefined {
  const t = say?.trim();
  if (!t || t.length > 300 || SAY_FACTS.test(t)) return undefined;
  if (!allowQuestion && t.includes('?')) return undefined;
  return t;
}

function hasConstraints(f: Frame): boolean {
  return Object.values(f.entities ?? {}).some((v) => v !== undefined) || !!f.unset?.length;
}

/** Фрейм для лога — без персональных данных. */
function withoutPatientFields(f: Frame): Frame {
  const strip = (e?: FrameEntities) => {
    if (!e) return e;
    const out = { ...e } as Record<string, unknown>;
    for (const k of PATIENT_KEYS) if (out[k] !== undefined) out[k] = '***';
    return out as FrameEntities;
  };
  return { ...f, entities: strip(f.entities) ?? {}, ...(f.next ? { next: f.next.map((n) => ({ ...n, entities: strip(n.entities) ?? {} })) } : {}) };
}

/**
 * Клиника, названная пациентом, → клиники сети: точное название или слова названия/адреса
 * с учётом окончаний («на Русском поле», «Русское поле», «Северный»). [] — не нашли.
 */
export function matchClinics<C extends { name: string; address: string | null }>(query: string, clinics: C[]): C[] {
  const exact = clinics.filter((c) => normalize(c.name) === normalize(query));
  if (exact.length) return exact;
  const q = words(query);
  const scored = clinics.map((c) => {
    const w = words(`${c.name} ${c.address ?? ''}`);
    return { c, n: q.filter((x) => w.some((y) => sameStem(x, y))).length };
  });
  const best = Math.max(0, ...scored.map((x) => x.n));
  return best ? scored.filter((x) => x.n === best).map((x) => x.c) : [];
}

function inferGoal(f: Frame): Frame['goal'] {
  if (f.subject === 'symptom' || f.entities?.symptom) return 'book';
  if (f.question) return 'info';
  const e = f.entities ?? {};
  if (e.doctorName || e.speciality || e.serviceQuery || e.symptom) return 'book';
  if (f.choice || f.reply) return undefined;
  return 'other';
}

function lowerFirst(s: string): string {
  return /^(Сегодня|Завтра|Послезавтра)/.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
}

const TOD_WORD: Record<'morning' | 'afternoon' | 'evening', string> = { morning: 'утром', afternoon: 'днём', evening: 'вечером' };

/** «На завтра утром в клинике «…» свободного времени нет.» — что именно занято; '' — пожеланий не было. */
function busyText(e: FrameEntities, win: { mode: string; date?: string }, clinic: string): string {
  const day = win.mode === 'day' && win.date ? `на ${dayWord(e, win.date)}` : win.mode === 'week' && e.nextWeek ? 'на следующей неделе' : '';
  const when = [day, e.timeOfDay ? TOD_WORD[e.timeOfDay] : '', e.time ? `в ${e.time}` : ''].filter(Boolean).join(' ');
  if (!when) return '';
  const text = `${when}${clinic ? ` в клинике «${clinic}»` : ''} свободного времени нет.`;
  return text[0].toUpperCase() + text.slice(1);
}

/** Слоты для желаемого времени: то же время в ближайшие дни, затем ближайшие к нему в первый свободный день. */
function closestToTime(slots: Slot[], time: string): Slot[] {
  const same = slots.filter((x) => x.time === time).slice(0, 3);
  const firstDay = slots.filter((x) => x.date === slots[0].date);
  const near = byTime(firstDay, time).near;
  const seen = new Set<string>();
  return [...same, ...near].filter((x) => (seen.has(x.start + x.doctorId) ? false : (seen.add(x.start + x.doctorId), true))).sort((a, b) => a.start.localeCompare(b.start));
}

/**
 * Спросили про специальность — только приёмы этой специальности («врача-терапевта»), а не все
 * приёмы направления (пульмонолог у терапевта). Если ни одно название её не упоминает — все.
 */
function ofSpeciality(visits: VisitService[], speciality: string): VisitService[] {
  const stem = normalize(speciality).split(/\s+/)[0] ?? '';
  const own = visits.filter((v) => stem.length > 3 && normalize(v.name).includes(stem));
  return own.length ? own : visits;
}

/**
 * Цены приёма одного врача: «первичный 2300 ₽», «повторный 1900 ₽». Длинные названия услуг
 * («Приём (осмотр, консультация…) врача-терапевта…») — просто «приём». Разные цены по клиникам — «от».
 */
function visitPrices(visits: VisitService[]): string[] {
  const byKind = new Map<string, { min: number; from: boolean }>();
  for (const v of visits) {
    if (!v.price) continue;
    const kind = /повтор/i.test(v.name) ? 'повторный' : /первич/i.test(v.name) ? 'первичный' : otherVisit(v.name);
    const cur = byKind.get(kind);
    if (!cur) byKind.set(kind, { min: v.price, from: v.priceFrom });
    else byKind.set(kind, { min: Math.min(cur.min, v.price), from: cur.from || v.priceFrom || cur.min !== v.price });
  }
  const rank = (k: string) => (k === 'первичный' ? 0 : k === 'повторный' ? 1 : 2);
  return [...byKind.entries()]
    .sort((a, b) => rank(a[0]) - rank(b[0]))
    .map(([kind, x]) => `${kind} ${x.from ? 'от ' : ''}${x.min} ₽`);
}

/** «Прием (осмотр, консультация) пульмонолога» → «приём пульмонолога»; длинное — просто «приём». */
function otherVisit(name: string): string {
  const rest = name.replace(/\([^)]*\)/g, ' ').replace(/при[её]м|консультация|врача-?/gi, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  return rest && rest.length <= 25 && !/[,.]/.test(rest) ? `приём ${rest}` : 'приём';
}

/** Где цель есть: услуга — по её клиникам, врач и специальность — из индекса; null — неизвестно. */
function targetClinicIds(t: Target): number[] | null {
  if (t.kind === 'service') return t.clinics.length ? t.clinics.map((c) => c.id) : null;
  return t.clinicIds?.length ? t.clinicIds : null;
}

/** «21 Век на Русском поле» → «на Русском поле»: общее начало названий сети не повторять. */
function shortClinic(name: string, all: Clinic[]): string {
  const split = (n: string) => n.trim().split(/\s+/);
  const first = split(all[0]?.name ?? '');
  let k = 0;
  while (k < first.length && all.every((c) => split(c.name)[k] === first[k])) k++;
  const rest = split(name).slice(k).join(' ');
  return rest || name;
}

function capitalize(t: string): string {
  return t ? t[0].toUpperCase() + t.slice(1) : t;
}

function addDaysStr(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const r = new Date(y, m - 1, d + n);
  return `${r.getFullYear()}-${String(r.getMonth() + 1).padStart(2, '0')}-${String(r.getDate()).padStart(2, '0')}`;
}

function nextDay(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const n = new Date(y, m - 1, d + 1);
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
}

function firstPerDoctor(slots: Slot[]): Slot[] {
  const seen = new Set<number | undefined>();
  return slots.filter((s) => (seen.has(s.doctorId) ? false : (seen.add(s.doctorId), true)));
}

function aliasesOf(o: Option): string[] {
  if (o.kind === 'slot') return [o.slot.time, ...(o.slot.doctorName ? [o.slot.doctorName.split(' ')[0]] : [])];
  if (o.kind === 'target' && o.target.kind === 'doctor') return [o.target.name.split(' ')[0]];
  if (o.kind === 'appointment') return [o.appointment.time];
  if (o.kind === 'area') return o.aliases;
  if (o.kind === 'clinic') return [o.clinic.address ?? ''].filter(Boolean);
  if (o.kind === 'action' && o.action === 'any_clinic') return ['любую', 'любой', 'неважно', 'равно', 'ближайшее'];
  return [];
}

function dayWord(e: FrameEntities, date: string): string {
  if (e.relativeDay === 'today' || e.now) return 'сегодня';
  if (e.relativeDay === 'tomorrow') return 'завтра';
  const [y, m, d] = date.split('-').map(Number);
  const months = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  return `${d} ${months[m - 1]}${y !== new Date().getFullYear() ? ` ${y}` : ''}`;
}

export { shortName };
