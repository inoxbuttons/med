"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var DialogEngine_1;
Object.defineProperty(exports, "__esModule", { value: true });
exports.shortName = exports.DialogEngine = void 0;
exports.payloadFrame = payloadFrame;
exports.safeSay = safeSay;
exports.matchClinics = matchClinics;
const common_1 = require("@nestjs/common");
const frame_1 = require("../nlu/frame");
const rule_parser_1 = require("../nlu/rule-parser");
const date_utils_1 = require("../../integrations/shared/date-utils");
const phone_utils_1 = require("../../integrations/shared/phone-utils");
const dates_1 = require("./dates");
const dialog_state_1 = require("./dialog-state");
const guards_1 = require("./guards");
const render_1 = require("./render");
Object.defineProperty(exports, "shortName", { enumerable: true, get: function () { return render_1.shortName; } });
const target_resolver_1 = require("./target-resolver");
const dialog_goals_1 = require("./dialog-goals");
const text_1 = require("../catalog/text");
const catalog_search_service_1 = require("../catalog/catalog-search.service");
const MAX_DOCTORS_FOR_SLOTS = 10;
const MAX_DOCTORS_AT_CLINIC = 40;
const MAX_DOCTORS_PRICE = 6;
const MAX_SLOT_OPTIONS = 8;
const WEEKS_AHEAD = 3;
let DialogEngine = DialogEngine_1 = class DialogEngine {
    constructor(deps) {
        this.deps = deps;
        this.logger = new common_1.Logger(DialogEngine_1.name);
    }
    async handle(session, input) {
        const text = (input.text ?? '').trim();
        const state = session.state;
        const profile = this.deps.profile(session.clinicNetId);
        const T = new render_1.Templates(profile);
        if (text && (0, guards_1.isPromptInjection)(text))
            return this.say(session, T.t('fallback'));
        if (text && (0, guards_1.isEmergencyMessage)(text)) {
            session.state = (0, dialog_state_1.emptyState)();
            return this.say(session, guards_1.EMERGENCY_REPLY);
        }
        const { mis, booking, catalog } = await this.deps.adapters(session.clinicNetId, { townId: session.townId });
        const frame = payloadFrame(input.payload) ?? (await this.understand(session, text, mis, catalog));
        session.messages.push({ role: 'user', content: text || input.payload || '' });
        const turn = { session, state, text, frame, profile, T, mis, booking, catalog, prefix: [], payload: input.payload };
        let reply;
        try {
            reply = await this.process(turn);
            const said = turn.sayUsed || turn.prefix.length ? undefined : safeSay(turn.frame.say, false);
            if (said)
                turn.prefix.push(said);
        }
        catch (err) {
            this.logger.error(`Сессия ${session.id}: ${String(err?.stack ?? err)}`);
            session.state = (0, dialog_state_1.emptyState)();
            reply = { text: 'Извините, не получилось обработать запрос. Попробуйте, пожалуйста, ещё раз или позвоните в клинику.' };
        }
        if (turn.prefix.length)
            reply = { ...reply, text: [...turn.prefix, reply.text].filter(Boolean).join('\n\n') };
        return this.say(session, reply.text, reply.quickReplies);
    }
    async understand(session, text, mis, catalog) {
        const lastAssistant = [...session.messages].reverse().find((m) => m.role === 'assistant')?.content;
        const recentUser = session.messages.filter((m) => m.role === 'user').slice(-2).map((m) => m.content);
        const res = await this.deps.nlu.parse(text, {
            clinicNetId: session.clinicNetId,
            mis,
            provider: session.provider,
            model: session.model,
            expectation: session.state.expectation,
            stateSummary: (0, dialog_state_1.summarize)(session.state),
            entities: session.state.entities,
            loadClinics: async () => (await catalog.clinics()).map((c) => c.name),
            lastAssistant,
            recentUser,
            now: this.now(),
        });
        if (res.usage)
            this.deps.onUsage?.(session, 'nlu', res.usage, res.promptHash);
        this.logger.log(`NLU ${session.id} [${res.source}]: ${JSON.stringify(withoutPatientFields(res.frame))}`);
        return res.frame;
    }
    async process(turn) {
        const { frame, state, T } = turn;
        if (frame.next?.length)
            (0, dialog_goals_1.normalizeGoals)(frame);
        if (frame.entities)
            frame.entities = await this.withoutRestatedSubject(turn, frame.entities);
        const exp = state.expectation;
        const shown = state.options;
        state.expectation = { kind: 'none' };
        state.options = [];
        if (frame.choice && exp.kind === 'choice' && /^\s*(да|ага|ок|окей|хорошо|давайте)[\s!.,]*$/i.test(turn.text))
            frame.choice = undefined;
        if (exp.kind === 'choice' && !frame.choice && !frame.goal && onlyPatientData(frame)) {
            this.mergeEntities(turn, frame.entities ?? {});
            state.expectation = exp;
            state.options = shown;
            return { text: `Спасибо, данные сохранила. Сначала выберите, пожалуйста, вариант:\n${(0, render_1.numbered)(shown)}`, quickReplies: (0, render_1.choiceButtons)(shown) };
        }
        if (frame.reply === 'no' && exp.kind === 'choice' && !frame.goal && !frame.choice && !hasConstraints(frame)) {
            state.expectation = exp;
            state.options = shown;
            return { text: 'Хорошо. Напишите, пожалуйста, что именно нужно, — или выберите вариант из списка выше.', quickReplies: (0, render_1.choiceButtons)(shown) };
        }
        if (frame.choice && shown[frame.choice - 1]) {
            const r = await this.applyOption(turn, shown[frame.choice - 1]);
            if (r)
                return r;
        }
        if (!frame.goal && !state.goal && frame.reply && !hasConstraints(frame)) {
            return { text: frame.reply === 'no' ? turn.T.t('thanks') : 'Чем ещё могу помочь?' };
        }
        const goal = frame.goal ?? (state.goal ? undefined : inferGoal(frame));
        if (goal === 'smalltalk') {
            state.expectation = exp;
            state.options = shown;
            return { text: /спасиб|благодар/i.test(turn.text) ? T.t('thanks') : T.t('greeting') };
        }
        const offScript = !!state.goal && exp.kind !== 'none' && goal === 'info' && (!frame.question || frame.question === 'other') && !hasSubject(frame) && !!safeSay(frame.say);
        if (goal === 'other' || offScript) {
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
            const keep = (state.goal === 'info' && goal === 'book') || (state.goal === 'book' && goal === 'info');
            const fresh = (0, dialog_state_1.emptyState)();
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
            turn.sayUsed = true;
            if (s.goal === 'book' && frame.next.every((n) => n.goal === 'book')) {
                const first = (0, dialog_goals_1.goalTitle)(frame.entities ?? {});
                const list = [first, ...frame.next.map((n) => (0, dialog_goals_1.goalTitle)(n.entities ?? {}))];
                turn.prefix.push(T.t('goalsQueue', { list: list.join(', '), first }));
            }
        }
        this.mergeEntities(turn, frame.entities ?? {}, frame.edit, frame.unset);
        if (frame.reply === 'yes' && exp.kind === 'confirm' && turn.payload !== 'yes' && (0, rule_parser_1.yesNo)(turn.text) !== 'yes') {
            frame.reply = undefined;
        }
        if (frame.reply && (exp.kind === 'confirm' || exp.kind === 'yes_no')) {
            const r = await this.onReply(turn, exp, frame.reply);
            if (r)
                return r;
        }
        return this.advance(turn, exp);
    }
    async advance(turn, exp) {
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
                if (exp.kind !== 'none')
                    s.expectation = exp;
                return this.freeAnswer(turn);
        }
    }
    async finish(turn, reply) {
        const next = turn.state.queue.shift();
        const queue = turn.state.queue;
        turn.state = turn.session.state = (0, dialog_state_1.emptyState)();
        if (!next)
            return reply;
        turn.state.queue = queue;
        turn.state.goal = next.goal ?? null;
        this.mergeEntities(turn, next.entities ?? {});
        turn.prefix.push(reply.text);
        if (next.goal === 'book')
            turn.prefix.push(turn.T.t('nextGoal', { what: (0, dialog_goals_1.goalTitle)(next.entities ?? {}) }));
        return this.advance(turn, { kind: 'none' });
    }
    async withoutRestatedSubject(turn, e) {
        const s = turn.state;
        if (!s.target)
            return e;
        const known = chosenWords(s);
        const out = { ...e };
        for (const k of SUBJECT_KEYS) {
            const v = out[k];
            if (typeof v !== 'string' || !v.trim())
                continue;
            if (restatesByWords(v, known)) {
                delete out[k];
                continue;
            }
            try {
                const hits = await this.deps.search.search(turn.session.clinicNetId, v, { kinds: SUBJECT_KINDS[k], limit: 10 });
                if ((0, catalog_search_service_1.relevantHits)(hits).some((h) => hitIsChosen(h, s)))
                    delete out[k];
            }
            catch (err) {
                this.logger.warn(`restated check: ${String(err)}`);
            }
        }
        return out;
    }
    mergeEntities(turn, e, edit, unset) {
        const s = turn.state;
        const removed = (unset ?? []).filter((k) => !(k in e) && s.entities[k] !== undefined);
        for (const k of removed)
            delete s.entities[k];
        const changed = Object.entries(e)
            .filter(([k, v]) => v !== undefined && s.entities[k] !== v)
            .map(([k]) => k);
        if (changed.some((k) => ['date', 'dayOfWeek', 'relativeDay', 'now'].includes(k))) {
            for (const k of ['date', 'dayOfWeek', 'relativeDay', 'now', 'nextWeek'])
                if (!(k in e))
                    delete s.entities[k];
        }
        if (changed.some((k) => ['doctorName', 'speciality', 'serviceQuery', 'symptom'].includes(k))) {
            for (const k of ['doctorName', 'speciality', 'serviceQuery', 'symptom'])
                if (!(k in e))
                    delete s.entities[k];
        }
        (0, dialog_state_1.invalidate)(s, [...changed, ...removed, ...(edit ?? [])]);
        Object.assign(s.entities, e);
        turn.changed = [...(turn.changed ?? []), ...changed, ...removed];
        const p = turn.session.patient ?? {};
        const pd = {
            ...p,
            ...(e.lastName ? { lastName: e.lastName } : {}),
            ...(e.firstName ? { firstName: e.firstName } : {}),
            ...(e.secondName ? { secondName: e.secondName } : {}),
            ...(e.phone ? { phone: (0, phone_utils_1.normalizeRuPhone)(e.phone) ?? e.phone } : {}),
            ...(e.birthday ? { birthday: (0, date_utils_1.parseFlexibleDate)(e.birthday) ?? e.birthday } : {}),
        };
        if (Object.keys(pd).length)
            turn.session.patient = pd;
    }
    async applyOption(turn, o) {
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
                if (!s.goal || s.goal === 'info')
                    s.goal = 'book';
                if (!s.target && o.slot.doctorId)
                    s.target = { kind: 'doctor', doctorId: o.slot.doctorId, name: o.slot.doctorName ?? '' };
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
                    if (!s.goal)
                        s.goal = 'book';
                    return null;
                }
                if (o.action === 'replace' && s.conflictRef)
                    return this.replaceConflicting(turn);
                s.slot = undefined;
                s.conflictRef = undefined;
                return null;
        }
    }
    async onReply(turn, exp, reply) {
        const s = turn.state;
        if (exp.kind === 'confirm') {
            if (reply === 'no') {
                if (s.goal === 'book') {
                    s.slot = undefined;
                    const e = turn.frame.entities ?? {};
                    if (e.date || e.dayOfWeek || e.relativeDay || e.time || e.timeOfDay || e.nextWeek || e.clinic || turn.frame.unset?.length)
                        return null;
                    if (s.queue.length)
                        return this.finish(turn, { text: turn.T.t('declinedInQueue') });
                    s.expectation = { kind: 'yes_no', field: 'proceed' };
                    return { text: 'Хорошо, не записываю. Подобрать другое время?', quickReplies: render_1.YES_NO };
                }
                return this.finish(turn, { text: 'Хорошо, ничего не меняю.' });
            }
            if (s.goal === 'book')
                return this.doBook(turn);
            if (s.goal === 'cancel')
                return this.doCancel(turn);
            if (s.goal === 'reschedule')
                return this.doReschedule(turn);
            return null;
        }
        if (exp.kind === 'yes_no' && exp.field === 'hasReferral') {
            s.hasReferral = reply === 'yes';
            return null;
        }
        if (exp.kind === 'yes_no' && exp.field === 'proceed') {
            if (reply === 'no')
                return this.finish(turn, { text: s.queue.length ? turn.T.t('declinedInQueue') : turn.T.t('thanks') });
            s.goal = 'book';
            return null;
        }
        return null;
    }
    async book(turn) {
        const s = turn.state;
        const { T, profile, booking } = turn;
        if (!s.target && s.entities.doctorName && s.entities.serviceQuery) {
            const r = await this.serviceAtDoctor(turn);
            if (r)
                return r;
        }
        if (!s.target) {
            const r = await (0, target_resolver_1.resolveTarget)(s.entities, { clinicNetId: turn.session.clinicNetId, search: this.deps.search, profile });
            if (r.kind === 'missing')
                return { text: T.t('askTarget') };
            if (r.kind === 'none')
                return { text: T.t('notFound', { query: r.query }) };
            if (r.kind === 'choice')
                return this.offer(turn, T.t('chooseTarget'), await this.targetOptions(turn, r.targets));
            if (r.kind === 'areas')
                return this.offer(turn, T.t('chooseArea'), r.areas.map((a) => ({ kind: 'area', targets: a.targets, aliases: a.aliases, label: a.label })));
            s.target = r.target;
            if (s.entities.symptom && !s.entities.speciality && r.target.kind === 'speciality') {
                const a = await this.deps.answers.symptoms(s.entities.symptom, r.target.title, this.answerCtx(turn));
                this.usage(turn, a);
                if (a.text)
                    turn.prefix.push(a.text);
            }
        }
        if (s.target.kind === 'service') {
            const svc = s.target;
            if (svc.atDoctorVisit && svc.direction) {
                if (!/^(консультац|при[её]м|осмотр)/i.test(svc.name.trim()))
                    turn.prefix.push(T.t('atDoctorVisit', { service: svc.name }));
                const r = await (0, target_resolver_1.resolveTarget)({ speciality: svc.direction, child: s.entities.child }, { clinicNetId: turn.session.clinicNetId, search: this.deps.search, profile });
                if (r.kind === 'single')
                    s.target = r.target;
            }
            else if (!svc.selfBooking) {
                return this.referral(turn, svc);
            }
        }
        if (!s.slot) {
            const r = await this.pickSlot(turn);
            if (r)
                return r;
        }
        const slot = s.slot;
        const toDoctor = s.target.kind !== 'service';
        if (toDoctor && s.visit === undefined && profile.features.visitTypeQuestion && booking.capabilities().visitServices && slot.doctorId) {
            const visits = await booking.visitServices(slot.doctorId, slot.clinicId);
            const primary = visits.find((v) => /первич/i.test(v.name));
            const repeat = visits.find((v) => /повтор/i.test(v.name));
            if (s.entities.visitType)
                s.visit = (s.entities.visitType === 'primary' ? primary : repeat) ?? null;
            else if (primary && repeat) {
                const showPrice = profile.features.showPrices === 'always';
                s.expectation = { kind: 'visit_type' };
                const options = [primary, repeat].map((v) => ({ kind: 'visit', visit: v, label: (0, render_1.visitLabel)(v, showPrice) }));
                return this.offer(turn, T.t('askVisitType'), options, { kind: 'visit_type' });
            }
            else
                s.visit = primary ?? repeat ?? null;
        }
        const need = this.missingPatientFields(turn);
        if (need.length) {
            if (!booking.capabilities().guestBooking)
                return { text: T.t('needLogin') };
            s.expectation = { kind: 'patient_data', fields: need };
            return { text: this.askPatientData(turn, need) };
        }
        s.expectation = { kind: 'confirm' };
        return { text: T.t('confirmBooking', { summary: this.summary(turn) }), quickReplies: [{ label: 'Подтверждаю', payload: 'yes' }, { label: 'Нет', payload: 'no' }] };
    }
    async pickSlot(turn) {
        const s = turn.state;
        const { T } = turn;
        const now = this.now();
        const win = (0, dates_1.slotWindow)(s.entities, now);
        let wanted = [];
        if (s.entities.clinic) {
            const all = await turn.catalog.clinics().catch(() => []);
            wanted = matchClinics(s.entities.clinic, all);
            if (!wanted.length) {
                turn.prefix.push(T.t('clinicNotFound', { clinic: s.entities.clinic, list: all.map((c) => c.name).join('; ') }));
                delete s.entities.clinic;
            }
        }
        if (!wanted.length && s.goal === 'book' && !s.anyClinic) {
            const r = await this.askClinic(turn);
            if (r)
                return r;
        }
        const ids = new Set(wanted.map((c) => c.id));
        const clinicName = wanted.length === 1 ? wanted[0].name : '';
        const multiNet = (await this.netClinics(turn)).length > 1;
        const clinicId = wanted.length === 1 ? wanted[0].id : undefined;
        const atClinic = (sl) => (ids.size ? sl.filter((x) => ids.has(x.clinicId)) : sl);
        const todayStr = (0, date_utils_1.toDateStr)(now);
        const nowHHMM = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
        const notPast = (x) => x.date > todayStr || (x.date === todayStr && x.time >= nowHHMM);
        const prepare = (sl, e) => this.forAge(atClinic((0, dates_1.filterSlots)(sl, e, now)), s.entities.child).filter((x) => notPast(x) && !this.overlapsBooked(turn, x));
        const load = async (mode, date, cid = clinicId) => this.loadSlots(turn, mode, date, cid);
        if (s.excludeDate && win.mode === 'nearest') {
            win.mode = 'week';
            win.date = nextDay(s.excludeDate);
        }
        const notExcluded = (sl) => (s.excludeDate ? sl.filter((x) => x.date !== s.excludeDate) : sl);
        const { time, timeOfDay } = s.entities;
        let slots = win.mode === 'nearest' && (time || timeOfDay)
            ? await this.searchAhead((0, date_utils_1.toDateStr)(now), (from) => load('week', from), (sl) => notExcluded(prepare(sl, s.entities)))
            : notExcluded(prepare(await load(win.mode, win.date), s.entities));
        if (time && slots.length) {
            const exact = slots.find((x) => x.time === time);
            if (exact && (win.mode !== 'day' || exact.date === win.date)) {
                if (clinicName && turn.changed?.includes('clinic'))
                    turn.prefix.push(T.t('clinicHasTime', { clinic: clinicName }));
                s.slot = exact;
                return null;
            }
            const near = (0, dates_1.byTime)(slots.filter((x) => x.date === slots[0].date), time).near;
            const hours = await this.timeVsHours(turn, time, slots[0].date, clinicId);
            const key = { closed: 'timeClosed', busy: 'timeTaken', unknown: 'timeNoFree' }[hours];
            const nearClinics = new Set(near.map((x) => x.clinicId)).size > 1;
            const where = clinicName || (multiNet && !nearClinics ? near[0]?.clinicName ?? '' : '');
            const title = where ? T.t(`${key}At`, { time, clinic: where }) : T.t(key, { time });
            return this.offer(turn, title, near.map((sl) => ({ kind: 'slot', slot: sl, label: (0, render_1.slotLabel)(sl, s.target?.kind === 'speciality', nearClinics) })));
        }
        let nearestTitle = false;
        if (slots.length === 0) {
            const today = (0, date_utils_1.toDateStr)(now);
            const from = win.date && win.date > today ? win.date : today;
            const starts = from > today ? [from, today] : [from];
            const withTod = { ...s.entities, now: undefined };
            const tries = [
                ...starts.map((d) => [d, withTod, false]),
                ...(timeOfDay ? starts.map((d) => [d, { ...withTod, timeOfDay: undefined }, true]) : []),
            ];
            let ahead = [];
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
                if (busy && !(anyTime && win.mode === 'nearest'))
                    turn.prefix.push(busy);
                if (anyTime)
                    turn.prefix.push(T.t('noTimeOfDayAhead', { tod: capitalize(TOD_WORD[timeOfDay]) }));
                slots = ahead;
                nearestTitle = !!busy || anyTime;
            }
        }
        if (slots.length === 0 && ids.size) {
            const relaxed = { ...s.entities, now: undefined, timeOfDay: undefined };
            const elsewhere = await this.searchAhead(win.date ?? (0, date_utils_1.toDateStr)(now), (d) => load('week', d, null), (sl) => notExcluded(this.forAge((0, dates_1.filterSlots)(sl, relaxed, now), s.entities.child)));
            if (elsewhere.length) {
                turn.prefix.push(T.t('noSlotsAt', { clinic: clinicName || s.entities.clinic }));
                delete s.entities.clinic;
                slots = elsewhere;
                nearestTitle = true;
            }
        }
        if (slots.length === 0) {
            if (s.target?.kind === 'service') {
                return this.operatorRequest(turn, s.target.name, 'Нет свободного времени в расписании');
            }
            return this.finish(turn, { text: T.t('noSlots') });
        }
        const perDoctor = s.target?.kind === 'speciality';
        const byWish = time ? closestToTime(slots, time) : perDoctor ? firstPerDoctor(slots) : slots;
        const options = byWish.slice(0, MAX_SLOT_OPTIONS);
        const manyClinics = new Set(options.map((o) => o.clinicId)).size > 1;
        const who = s.target && s.target.kind !== 'speciality' ? (0, render_1.targetLabel)(s.target) : '';
        const at = multiNet && !manyClinics ? options[0].clinicName : '';
        const title = nearestTitle
            ? at ? T.t('chooseNearestAt', { clinic: at }) : T.t('chooseNearest')
            : who ? T.t('chooseSlotFor', { who: at ? `${who}, ${at}` : who })
                : at ? T.t('chooseSlotAt', { clinic: at }) : T.t('chooseSlot');
        return this.offer(turn, title, options.map((sl) => ({ kind: 'slot', slot: sl, label: (0, render_1.slotLabel)(sl, perDoctor || !!time, manyClinics) })));
    }
    async timeVsHours(turn, time, date, clinicId) {
        const t = turn.state.target;
        if (!t || !turn.booking.workingHours)
            return 'unknown';
        const q = t.kind === 'service' ? { serviceId: t.serviceId } : { doctorIds: t.kind === 'doctor' ? [t.doctorId] : t.doctorIds.slice(0, MAX_DOCTORS_AT_CLINIC) };
        const hours = await turn.booking.workingHours({ ...q, clinicId, date }).catch(() => null);
        if (!hours?.length)
            return 'unknown';
        return hours.some((h) => time >= h.start && time < h.end) ? 'busy' : 'closed';
    }
    async searchAhead(from, loadWeek, keep) {
        for (let w = 0; w < WEEKS_AHEAD; w++) {
            const found = keep(await loadWeek(addDaysStr(from, 7 * w)));
            if (found.length)
                return found.sort((a, b) => a.start.localeCompare(b.start));
        }
        return [];
    }
    async loadSlots(turn, mode, date, clinicId) {
        const t = turn.state.target;
        const cid = clinicId ?? undefined;
        if (t.kind === 'doctor')
            return turn.booking.findSlots({ doctorId: t.doctorId, mode, date, clinicId: cid });
        if (t.kind === 'service')
            return turn.booking.findSlots({ serviceId: t.serviceId, mode, date, clinicId: cid });
        const limit = cid ? MAX_DOCTORS_AT_CLINIC : MAX_DOCTORS_FOR_SLOTS;
        const lists = await Promise.all(t.doctorIds.slice(0, limit).map((doctorId) => turn.booking.findSlots({ doctorId, mode, date, clinicId: cid }).catch(() => [])));
        return lists.flat().sort((a, b) => a.start.localeCompare(b.start));
    }
    forAge(slots, child) {
        const kids = (s) => /детск/i.test(s.clinicName);
        const f = slots.filter((s) => (child ? kids(s) : !kids(s)));
        return f.length ? f : slots;
    }
    async referral(turn, svc) {
        const s = turn.state;
        const { T, profile } = turn;
        if (s.hasReferral === undefined && s.entities.hasReferral !== undefined)
            s.hasReferral = s.entities.hasReferral;
        if (s.hasReferral === undefined) {
            s.expectation = { kind: 'yes_no', field: 'hasReferral' };
            return { text: T.t('askReferral', { service: svc.name }), quickReplies: render_1.YES_NO };
        }
        const flow = profile.features.referralFlow;
        if (s.hasReferral && flow === 'operator')
            return this.operatorRequest(turn, svc.name, 'Есть направление');
        if (s.hasReferral && flow === 'off')
            return this.finish(turn, { text: T.t('referralByPhone', { service: svc.name }) });
        const direction = svc.direction ?? 'терапевт';
        const r = await (0, target_resolver_1.resolveTarget)({ speciality: direction, child: s.entities.child }, { clinicNetId: turn.session.clinicNetId, search: this.deps.search, profile });
        if (r.kind !== 'single')
            return this.finish(turn, { text: T.t('referralByPhone', { service: svc.name }) });
        s.target = r.target;
        s.hasReferral = undefined;
        s.expectation = { kind: 'yes_no', field: 'proceed' };
        return { text: T.t('noReferral', { service: svc.name, direction: (0, render_1.targetLabel)(r.target) }), quickReplies: render_1.YES_NO };
    }
    async operatorRequest(turn, serviceName, notes) {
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
    async doBook(turn) {
        const s = turn.state;
        const slot = s.slot;
        if (!slot || !s.target)
            return this.book(turn);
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
            const options = [
                ...(res.existingRef ? [{ kind: 'action', action: 'replace', label: 'Заменить старую запись' }] : []),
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
    async replaceConflicting(turn) {
        const s = turn.state;
        const ref = s.conflictRef;
        const cancelled = await turn.booking.cancel(ref, this.patient(turn));
        s.conflictRef = undefined;
        if (cancelled.success)
            this.forgetBooked(turn, ref);
        if (!cancelled.success)
            return this.finish(turn, { text: turn.T.t('cancelFailed', { reason: cancelled.message }) });
        return this.doBook(turn);
    }
    async info(turn) {
        const s = turn.state;
        const { T, profile } = turn;
        const q = turn.frame.question ?? (s.entities.serviceQuery ? 'has_service' : s.entities.doctorName ? 'schedule' : 'other');
        if ((q === 'other' || turn.frame.subject === 'symptom') && s.entities.symptom && !['price', 'address', 'hours'].includes(q)) {
            s.goal = 'book';
            return this.book(turn);
        }
        const enabled = profile.features.questions;
        if (!enabled.includes(q))
            return this.freeAnswer(turn);
        if (q === 'address') {
            const clinics = await turn.catalog.clinics();
            return this.finish(turn, { text: `${T.t('addresses')}\n${clinics.map((c) => `- ${c.name}${c.address ? ` — ${c.address}` : ''}${c.phone ? `, ${c.phone}` : ''}`).join('\n')}` });
        }
        if (q === 'hours') {
            if (profile.info.hours)
                return this.finish(turn, { text: profile.info.hours });
            const phones = (await turn.catalog.clinics()).filter((c) => c.phone).map((c) => `- ${c.name}: ${c.phone}`);
            return this.finish(turn, { text: [T.t('hoursUnknown'), ...phones].join('\n') });
        }
        if (q === 'preparation') {
            const phones = (await turn.catalog.clinics()).filter((c) => c.phone).map((c) => `- ${c.name}: ${c.phone}`);
            const r0 = await (0, target_resolver_1.resolveTarget)(s.entities, { clinicNetId: turn.session.clinicNetId, search: this.deps.search, profile });
            const what = r0.kind === 'single' ? `«${(0, render_1.targetLabel)(r0.target)}»` : 'исследованию';
            if (r0.kind === 'single')
                s.target = r0.target;
            s.goal = 'book';
            s.expectation = { kind: 'yes_no', field: 'proceed' };
            return { text: [T.t('preparationUnknown', { what }), ...phones, '', T.t('offerBooking')].join('\n'), quickReplies: render_1.YES_NO };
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
        const r = s.target
            ? { kind: 'single', target: s.target }
            : await (0, target_resolver_1.resolveTarget)(s.entities, { clinicNetId: turn.session.clinicNetId, search: this.deps.search, profile });
        if (r.kind === 'missing')
            return this.freeAnswer(turn);
        if (r.kind === 'none')
            return this.finish(turn, { text: T.t('notFound', { query: r.query }) });
        if (r.kind === 'choice' || r.kind === 'areas') {
            s.goal = 'book';
            if (r.kind === 'areas')
                return this.offer(turn, T.t('chooseArea'), r.areas.map((a) => ({ kind: 'area', targets: a.targets, aliases: a.aliases, label: a.label })));
            return this.offer(turn, T.t('chooseTarget'), await this.targetOptions(turn, r.targets));
        }
        s.target = r.target;
        if (q === 'has_service' && r.target.kind === 'service') {
            s.expectation = { kind: 'yes_no', field: 'proceed' };
            return { text: `Да, «${r.target.name}» есть. ${T.t('offerBooking')}`, quickReplies: render_1.YES_NO };
        }
        if (q === 'price')
            return this.price(turn, r.target);
        if (q === 'schedule') {
            s.goal = 'book';
            const asked = (0, dates_1.slotWindow)(s.entities, this.now()).date;
            const r2 = await this.pickSlot(turn);
            if (r2 && asked && s.options.some((o) => o.kind === 'slot' && o.slot.date === asked) && !turn.prefix.length) {
                const who = r2.text.split('\n')[0];
                return { ...r2, text: r2.text.replace(who, `Да, ${(0, render_1.targetLabel)(r.target)} принимает в этот день. Свободное время:`) };
            }
            if (r2)
                return r2;
            return this.book(turn);
        }
        return this.freeAnswer(turn);
    }
    async price(turn, t) {
        const s = turn.state;
        const lines = [];
        if (t.kind === 'service') {
            const prices = t.clinics.filter((c) => c.price).map((c) => `- ${c.name}: ${t.priceFrom ? 'от ' : ''}${c.price} ₽`);
            lines.push(prices.length ? `«${t.name}»:\n${prices.join('\n')}` : `Цену «${t.name}» лучше уточнить у администратора.`);
        }
        else if (t.kind === 'doctor') {
            const visits = await turn.booking.visitServices(t.doctorId).catch(() => []);
            const p = visitPrices(visits);
            lines.push(p.length ? `Стоимость приёма — ${(0, render_1.targetLabel)(t)}:\n${p.map((x) => `- ${capitalize(x)}`).join('\n')}` : `Цену приёма лучше уточнить у администратора.`);
        }
        else {
            const ids = t.doctorIds.slice(0, MAX_DOCTORS_PRICE);
            const [doctors, visits] = await Promise.all([
                Promise.resolve().then(() => turn.catalog.doctors()).catch(() => []),
                Promise.all(ids.map((id) => turn.booking.visitServices(id).catch(() => []))),
            ]);
            const names = new Map(doctors.map((d) => [d.id, d.name]));
            const rows = ids
                .map((id, i) => ({ name: names.get(id), p: visitPrices(ofSpeciality(visits[i], t.title)) }))
                .filter((r) => r.name && r.p.length)
                .map((r) => `- ${(0, render_1.shortName)(r.name)}: ${r.p.join(', ')}`);
            const more = t.doctorIds.length > ids.length ? '\nУ других врачей цену подскажу, когда выберете врача.' : '';
            lines.push(rows.length ? `Стоимость приёма (${t.title.toLowerCase()}) зависит от врача:\n${rows.join('\n')}${more}` : `Цену приёма лучше уточнить у администратора.`);
        }
        s.goal = 'book';
        s.expectation = { kind: 'yes_no', field: 'proceed' };
        return { text: `${lines.join('\n')}\n\n${turn.T.t('offerBooking')}`, quickReplies: render_1.YES_NO };
    }
    async listAppointments(turn) {
        const caps = turn.booking.capabilities();
        const p = this.patient(turn);
        const booked = turn.session.booked ?? [];
        const canList = (caps.patientAppointments === 'client_id' && !!p.clientId) || (caps.patientAppointments === 'phone' && !!p.data?.phone);
        if (!canList)
            return booked.length ? booked : { text: turn.T.t('needLogin') };
        const fromMis = await turn.booking.patientAppointments(p);
        return [...fromMis, ...booked.filter((b) => !fromMis.some((m) => m.ref === b.ref))];
    }
    async myAppointments(turn) {
        const list = await this.listAppointments(turn);
        if (!Array.isArray(list))
            return this.finish(turn, list);
        if (list.length === 0)
            return this.finish(turn, { text: turn.T.t('noAppointments') });
        return this.finish(turn, { text: `${turn.T.t('appointmentsList')}\n${list.map((a) => `- ${(0, render_1.appointmentLabel)(a)}`).join('\n')}` });
    }
    async changeAppointment(turn) {
        const s = turn.state;
        const { T } = turn;
        if (!s.appointment) {
            const list = await this.listAppointments(turn);
            if (!Array.isArray(list))
                return this.finish(turn, list);
            const day = (0, dates_1.slotWindow)(s.entities, this.now()).date;
            const name = (s.entities.doctorName ?? s.entities.speciality ?? s.entities.serviceQuery ?? '').toLowerCase().slice(0, 5);
            const matching = list.filter((a) => (!day || a.date === day) &&
                (!name || [a.doctorName, a.speciality, a.serviceName].some((x) => x?.toLowerCase().includes(name))));
            const candidates = matching.length ? matching : list;
            if (candidates.length === 0)
                return this.finish(turn, { text: T.t('noAppointments') });
            if (candidates.length > 1) {
                return this.offer(turn, T.t('chooseAppointment'), candidates.slice(0, 8).map((a) => ({ kind: 'appointment', appointment: a, label: (0, render_1.appointmentLabel)(a) })));
            }
            s.appointment = candidates[0];
        }
        const a = s.appointment;
        if (s.goal === 'cancel') {
            s.expectation = { kind: 'confirm' };
            return { text: T.t('confirmCancel', { summary: (0, render_1.appointmentLabel)(a) }), quickReplies: [{ label: 'Отменить', payload: 'yes' }, { label: 'Нет', payload: 'no' }] };
        }
        if (/друг(ой|ие|ую)\s+(день|дни|дату|число)/i.test(turn.text))
            s.excludeDate = a.date;
        if (!s.target) {
            if (a.doctorId)
                s.target = { kind: 'doctor', doctorId: a.doctorId, name: a.doctorName ?? '' };
            else if (a.serviceId !== undefined) {
                s.target = { kind: 'service', serviceId: a.serviceId, name: a.serviceName ?? '', selfBooking: true, atDoctorVisit: false, direction: null, clinics: [], priceFrom: false };
            }
            else {
                return this.finish(turn, { text: 'Перенести эту запись можно по телефону клиники.' });
            }
        }
        if (!s.slot) {
            const r = await this.pickSlot(turn);
            if (r)
                return r;
        }
        s.expectation = { kind: 'confirm' };
        return {
            text: T.t('confirmReschedule', { old: (0, render_1.appointmentLabel)(a), new: `${lowerFirst(s.slot.dateLabel)}, ${s.slot.time}` }),
            quickReplies: [{ label: 'Перенести', payload: 'yes' }, { label: 'Нет', payload: 'no' }],
        };
    }
    async doCancel(turn) {
        const a = turn.state.appointment;
        if (!a)
            return this.changeAppointment(turn);
        const res = await turn.booking.cancel(a.ref, this.patient(turn));
        if (res.success)
            this.forgetBooked(turn, a.ref);
        return this.finish(turn, { text: res.success ? turn.T.t('cancelled') : turn.T.t('cancelFailed', { reason: res.message }) });
    }
    async doReschedule(turn) {
        const s = turn.state;
        if (!s.appointment || !s.slot || !s.target)
            return this.changeAppointment(turn);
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
    async serviceAtDoctor(turn) {
        const s = turn.state;
        const { T, profile, booking } = turn;
        const ctx = { clinicNetId: turn.session.clinicNetId, search: this.deps.search, profile };
        const doc = await (0, target_resolver_1.resolveTarget)({ doctorName: s.entities.doctorName }, ctx);
        if (doc.kind !== 'single' || doc.target.kind !== 'doctor')
            return null;
        const doctor = doc.target;
        const query = s.entities.serviceQuery;
        const shown = (0, dialog_goals_1.prettyQuery)(query);
        if (booking.capabilities().visitServices) {
            const visits = await booking.visitServices(doctor.doctorId).catch(() => []);
            if (visits.length) {
                const hits = await this.deps.search.search(turn.session.clinicNetId, query, { kinds: ['service'], limit: 60 });
                const ids = new Set((0, catalog_search_service_1.relevantHits)(hits).map((h) => h.entityId));
                const match = visits.find((v) => ids.has(String(v.id)));
                if (match) {
                    s.target = doctor;
                    s.visit = match;
                    return null;
                }
            }
        }
        const spec = await (0, target_resolver_1.resolveTarget)({ speciality: query }, ctx);
        if (spec.kind === 'single' && spec.target.kind === 'speciality' && spec.target.doctorIds.includes(doctor.doctorId)) {
            s.target = doctor;
            return null;
        }
        const name = (0, render_1.shortName)(doctor.name);
        return this.offer(turn, T.t('serviceNotAtDoctor', { doctor: doctor.name, speciality: (doctor.speciality ?? 'врач').toLowerCase(), service: shown }), [
            { kind: 'action', action: 'drop_service', label: T.t('onlyDoctor', { doctor: name }) },
            { kind: 'action', action: 'drop_doctor', label: T.t('onlyService', { service: shown }) },
        ]);
    }
    overlapsBooked(turn, sl) {
        const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
        return (turn.session.booked ?? []).some((b) => b.date === sl.date && Math.abs(toMin(b.time) - toMin(sl.time)) < 30);
    }
    async freeAnswer(turn) {
        turn.sayUsed = true;
        if (!turn.text)
            return { text: turn.T.t('fallback') };
        const res = await this.deps.answers.agent(turn.text, turn.catalog, this.answerCtx(turn));
        this.usage(turn, res);
        return { text: res.text || turn.T.t('fallback') };
    }
    async netClinics(turn) {
        turn.clinics ??= await turn.catalog.clinics().catch(() => []);
        return turn.clinics;
    }
    async targetOptions(turn, targets) {
        const clinics = await this.netClinics(turn);
        return targets.map((t) => {
            const ids = targetClinicIds(t);
            const at = clinics.length > 1 && ids ? clinics.filter((c) => ids.includes(c.id)) : [];
            const where = !at.length ? '' : at.length === clinics.length && at.length > 2 ? ' — во всех клиниках' : ` — ${at.map((c) => shortClinic(c.name, clinics)).join(', ')}`;
            return { kind: 'target', target: t, label: `${(0, render_1.targetLabel)(t)}${where}` };
        });
    }
    async askClinic(turn) {
        const t = turn.state.target;
        const ids = t ? targetClinicIds(t) : null;
        if (!ids)
            return null;
        const at = (await this.netClinics(turn)).filter((c) => ids.includes(c.id));
        if (at.length < 2)
            return null;
        const what = t.kind === 'speciality' ? t.title : (0, render_1.targetLabel)(t);
        return this.offer(turn, turn.T.t('chooseClinic', { what: capitalize(what) }), [
            ...at.map((c) => ({ kind: 'clinic', clinic: c, label: c.name })),
            { kind: 'action', action: 'any_clinic', label: turn.T.t('anyClinic') },
        ]);
    }
    offer(turn, title, options, expectation) {
        const s = turn.state;
        s.options = options;
        s.expectation = expectation ?? {
            kind: 'choice',
            options: options.map((o) => ({ label: o.label, aliases: aliasesOf(o) })),
        };
        return { text: `${title}\n${(0, render_1.numbered)(options)}`, quickReplies: (0, render_1.choiceButtons)(options) };
    }
    askPatientData(turn, need) {
        const p = turn.session.patient;
        const hasSome = !!(p?.lastName || p?.phone || p?.birthday);
        if (!hasSome)
            return turn.T.t('askPatientData');
        const names = { fullName: 'ФИО', phone: 'телефон', birthday: 'дату рождения' };
        const list = need.map((f) => names[f]);
        const text = list.length > 1 ? `${list.slice(0, -1).join(', ')} и ${list[list.length - 1]}` : list[0];
        return turn.T.t('askPatientDataRest', { fields: text });
    }
    missingPatientFields(turn) {
        if (turn.session.clientId)
            return [];
        const caps = turn.booking.capabilities();
        const fields = [...new Set([...turn.profile.patientFields, ...caps.guestRequiredFields])];
        const p = turn.session.patient;
        return fields.filter((f) => (f === 'fullName' ? !(p?.lastName && p?.firstName) : !p?.[f]));
    }
    patient(turn) {
        return { clientId: turn.session.clientId, data: turn.session.patient, sessionRefs: (turn.session.booked ?? []).map((b) => b.ref) };
    }
    rememberBooked(turn, ref) {
        const s = turn.state;
        const slot = s.slot;
        if (!ref || !slot)
            return;
        const t = s.target;
        const a = {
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
    forgetBooked(turn, ref) {
        if (turn.session.booked)
            turn.session.booked = turn.session.booked.filter((b) => b.ref !== ref);
    }
    summary(turn) {
        const s = turn.state;
        const showPrice = turn.profile.features.showPrices === 'always' || (turn.profile.features.showPrices === 'on_request' && !!s.visit);
        const lines = [];
        const t = s.target;
        if (t?.kind === 'service')
            lines.push(`Услуга: ${t.name}`);
        else if (s.slot?.doctorName || t?.kind === 'doctor')
            lines.push(`Врач: ${s.slot?.doctorName ?? t.name}`);
        if (t?.kind === 'speciality')
            lines.push(`Специальность: ${t.title}`);
        if (s.visit)
            lines.push(`Приём: ${(0, render_1.visitLabel)(s.visit, showPrice)}`);
        if (s.slot) {
            lines.push(`Когда: ${s.slot.dateLabel}, ${s.slot.time}`);
            lines.push(`Где: ${s.slot.clinicName}`);
        }
        return lines.map((l) => `- ${l}`).join('\n');
    }
    answerCtx(turn) {
        return {
            clinicNetId: turn.session.clinicNetId,
            mis: turn.mis,
            provider: turn.session.provider,
            model: turn.session.model,
            recent: turn.session.messages.slice(-5, -1),
        };
    }
    usage(turn, res) {
        for (const u of res.usage)
            this.deps.onUsage?.(turn.session, res.task, u, res.promptHash);
    }
    say(session, text, quickReplies) {
        session.messages.push({ role: 'assistant', content: text });
        session.updatedAt = Date.now();
        return quickReplies?.length ? { text, quickReplies } : { text };
    }
    now() {
        return this.deps.now?.() ?? new Date();
    }
};
exports.DialogEngine = DialogEngine;
exports.DialogEngine = DialogEngine = DialogEngine_1 = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [Object])
], DialogEngine);
function payloadFrame(payload) {
    if (!payload)
        return null;
    const choice = /^choice:(\d+)$/.exec(payload);
    if (choice)
        return { choice: Number(choice[1]), entities: {} };
    if (payload === 'yes' || payload === 'no')
        return { reply: payload, entities: {} };
    const svc = /^book:service:(.+)$/.exec(payload);
    if (svc)
        return { goal: 'book', subject: 'service', entities: { serviceQuery: svc[1] } };
    const doc = /^book:doctor:(.+)$/.exec(payload);
    if (doc)
        return { goal: 'book', subject: 'doctor', entities: { doctorName: doc[1] } };
    return null;
}
const SUBJECT_KEYS = ['doctorName', 'speciality', 'serviceQuery'];
const SUBJECT_KINDS = {
    doctorName: ['doctor'],
    speciality: ['speciality'],
    serviceQuery: ['service', 'speciality'],
};
function chosenWords(s) {
    const t = s.target;
    const label = t.kind === 'service' ? t.name : t.kind === 'doctor' ? `${t.name} ${t.speciality ?? ''}` : t.title;
    return (0, text_1.words)([s.entities.serviceQuery, s.entities.speciality, s.entities.doctorName, label].filter(Boolean).join(' '));
}
function restatesByWords(value, known) {
    const ws = (0, text_1.words)(value).filter((w) => w.length >= 3);
    return ws.length > 0 && ws.every((w) => known.some((k) => k === w || (0, text_1.sameStem)(k, w)));
}
function hitIsChosen(h, s) {
    const t = s.target;
    if (t.kind === 'service' && h.kind === 'service' && h.entityId === String(t.serviceId))
        return true;
    if (t.kind === 'doctor' && h.kind === 'doctor' && h.entityId === String(t.doctorId))
        return true;
    if (t.kind === 'speciality' && h.kind === 'speciality' && (0, text_1.normalize)(h.title) === (0, text_1.normalize)(t.title))
        return true;
    return !!s.entities.serviceQuery && h.kind === 'service' && (0, text_1.normalize)(h.title) === (0, text_1.normalize)(s.entities.serviceQuery);
}
function onlyPatientData(f) {
    const keys = Object.entries(f.entities ?? {}).filter(([, v]) => v !== undefined).map(([k]) => k);
    const patient = ['lastName', 'firstName', 'secondName', 'phone', 'birthday'];
    return keys.length > 0 && keys.every((k) => patient.includes(k));
}
function hasSubject(f) {
    const e = f.entities ?? {};
    return !!(e.doctorName || e.speciality || e.serviceQuery || e.symptom);
}
const SAY_FACTS = /\d{1,2}[:.]\d{2}|₽|руб|запис(ала|ал|ываю|ую|ана|ан)(?![а-яё])|запишу|подтвержд|свободн|занят|нет времени|есть время|есть мест|нет мест/i;
function safeSay(say, allowQuestion = true) {
    const t = say?.trim();
    if (!t || t.length > 300 || SAY_FACTS.test(t))
        return undefined;
    if (!allowQuestion && t.includes('?'))
        return undefined;
    return t;
}
function hasConstraints(f) {
    return Object.values(f.entities ?? {}).some((v) => v !== undefined) || !!f.unset?.length;
}
function withoutPatientFields(f) {
    const strip = (e) => {
        if (!e)
            return e;
        const out = { ...e };
        for (const k of frame_1.PATIENT_KEYS)
            if (out[k] !== undefined)
                out[k] = '***';
        return out;
    };
    return { ...f, entities: strip(f.entities) ?? {}, ...(f.next ? { next: f.next.map((n) => ({ ...n, entities: strip(n.entities) ?? {} })) } : {}) };
}
function matchClinics(query, clinics) {
    const exact = clinics.filter((c) => (0, text_1.normalize)(c.name) === (0, text_1.normalize)(query));
    if (exact.length)
        return exact;
    const q = (0, text_1.words)(query);
    const scored = clinics.map((c) => {
        const w = (0, text_1.words)(`${c.name} ${c.address ?? ''}`);
        return { c, n: q.filter((x) => w.some((y) => (0, text_1.sameStem)(x, y))).length };
    });
    const best = Math.max(0, ...scored.map((x) => x.n));
    return best ? scored.filter((x) => x.n === best).map((x) => x.c) : [];
}
function inferGoal(f) {
    if (f.subject === 'symptom' || f.entities?.symptom)
        return 'book';
    if (f.question)
        return 'info';
    const e = f.entities ?? {};
    if (e.doctorName || e.speciality || e.serviceQuery || e.symptom)
        return 'book';
    if (f.choice || f.reply)
        return undefined;
    return 'other';
}
function lowerFirst(s) {
    return /^(Сегодня|Завтра|Послезавтра)/.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
}
const TOD_WORD = { morning: 'утром', afternoon: 'днём', evening: 'вечером' };
function busyText(e, win, clinic) {
    const day = win.mode === 'day' && win.date ? `на ${dayWord(e, win.date)}` : win.mode === 'week' && e.nextWeek ? 'на следующей неделе' : '';
    const when = [day, e.timeOfDay ? TOD_WORD[e.timeOfDay] : '', e.time ? `в ${e.time}` : ''].filter(Boolean).join(' ');
    if (!when)
        return '';
    const text = `${when}${clinic ? ` в клинике «${clinic}»` : ''} свободного времени нет.`;
    return text[0].toUpperCase() + text.slice(1);
}
function closestToTime(slots, time) {
    const same = slots.filter((x) => x.time === time).slice(0, 3);
    const firstDay = slots.filter((x) => x.date === slots[0].date);
    const near = (0, dates_1.byTime)(firstDay, time).near;
    const seen = new Set();
    return [...same, ...near].filter((x) => (seen.has(x.start + x.doctorId) ? false : (seen.add(x.start + x.doctorId), true))).sort((a, b) => a.start.localeCompare(b.start));
}
function ofSpeciality(visits, speciality) {
    const stem = (0, text_1.normalize)(speciality).split(/\s+/)[0] ?? '';
    const own = visits.filter((v) => stem.length > 3 && (0, text_1.normalize)(v.name).includes(stem));
    return own.length ? own : visits;
}
function visitPrices(visits) {
    const byKind = new Map();
    for (const v of visits) {
        if (!v.price)
            continue;
        const kind = /повтор/i.test(v.name) ? 'повторный' : /первич/i.test(v.name) ? 'первичный' : otherVisit(v.name);
        const cur = byKind.get(kind);
        if (!cur)
            byKind.set(kind, { min: v.price, from: v.priceFrom });
        else
            byKind.set(kind, { min: Math.min(cur.min, v.price), from: cur.from || v.priceFrom || cur.min !== v.price });
    }
    const rank = (k) => (k === 'первичный' ? 0 : k === 'повторный' ? 1 : 2);
    return [...byKind.entries()]
        .sort((a, b) => rank(a[0]) - rank(b[0]))
        .map(([kind, x]) => `${kind} ${x.from ? 'от ' : ''}${x.min} ₽`);
}
function otherVisit(name) {
    const rest = name.replace(/\([^)]*\)/g, ' ').replace(/при[её]м|консультация|врача-?/gi, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    return rest && rest.length <= 25 && !/[,.]/.test(rest) ? `приём ${rest}` : 'приём';
}
function targetClinicIds(t) {
    if (t.kind === 'service')
        return t.clinics.length ? t.clinics.map((c) => c.id) : null;
    return t.clinicIds?.length ? t.clinicIds : null;
}
function shortClinic(name, all) {
    const split = (n) => n.trim().split(/\s+/);
    const first = split(all[0]?.name ?? '');
    let k = 0;
    while (k < first.length && all.every((c) => split(c.name)[k] === first[k]))
        k++;
    const rest = split(name).slice(k).join(' ');
    return rest || name;
}
function capitalize(t) {
    return t ? t[0].toUpperCase() + t.slice(1) : t;
}
function addDaysStr(date, n) {
    const [y, m, d] = date.split('-').map(Number);
    const r = new Date(y, m - 1, d + n);
    return `${r.getFullYear()}-${String(r.getMonth() + 1).padStart(2, '0')}-${String(r.getDate()).padStart(2, '0')}`;
}
function nextDay(date) {
    const [y, m, d] = date.split('-').map(Number);
    const n = new Date(y, m - 1, d + 1);
    return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
}
function firstPerDoctor(slots) {
    const seen = new Set();
    return slots.filter((s) => (seen.has(s.doctorId) ? false : (seen.add(s.doctorId), true)));
}
function aliasesOf(o) {
    if (o.kind === 'slot')
        return [o.slot.time, ...(o.slot.doctorName ? [o.slot.doctorName.split(' ')[0]] : [])];
    if (o.kind === 'target' && o.target.kind === 'doctor')
        return [o.target.name.split(' ')[0]];
    if (o.kind === 'appointment')
        return [o.appointment.time];
    if (o.kind === 'area')
        return o.aliases;
    if (o.kind === 'clinic')
        return [o.clinic.address ?? ''].filter(Boolean);
    if (o.kind === 'action' && o.action === 'any_clinic')
        return ['любую', 'любой', 'неважно', 'равно', 'ближайшее'];
    return [];
}
function dayWord(e, date) {
    if (e.relativeDay === 'today' || e.now)
        return 'сегодня';
    if (e.relativeDay === 'tomorrow')
        return 'завтра';
    const [y, m, d] = date.split('-').map(Number);
    const months = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
    return `${d} ${months[m - 1]}${y !== new Date().getFullYear() ? ` ${y}` : ''}`;
}
//# sourceMappingURL=dialog-engine.service.js.map