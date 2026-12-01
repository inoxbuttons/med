import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { sameStem } from '../../core/catalog/text';
import { Between, ILike, In, Repository } from 'typeorm';
import { Clinic } from '../../database/entities/clinic.entity';
import { Doctor } from '../../database/entities/doctor.entity';
import { DoctorLocation } from '../../database/entities/doctor-location.entity';
import { DoctorWorkingHours } from '../../database/entities/doctor-working-hours.entity';
import { DoctorException } from '../../database/entities/doctor-exception.entity';
import { Service } from '../../database/entities/service.entity';
import { ServiceByClinic } from '../../database/entities/service-by-clinic.entity';
import { ServiceSchedule } from '../../database/entities/service-schedule.entity';
import { Appointment } from '../../database/entities/appointment.entity';
import { ServiceWorkingHours } from '../../database/entities/service-working-hours.entity';
import { ServiceException } from '../../database/entities/service-exception.entity';
import { ServiceAppointment } from '../../database/entities/service-appointment.entity';
import { OperatorRequest } from '../../database/entities/operator-request.entity';
import {
  SERVICE_APPOINTMENT_MINUTES,
  MAX_SLOTS_IN_RESPONSE,
  DEFAULT_SEARCH_DAYS,
} from '../../booking/booking.constants';
import { LlmTool } from '../../llm/llm.types';
import { toDateStr, normalizeDayWord, findDayWord, formatRuDateLabel, nextWeekdayDate } from '../shared/date-utils';

export type SlotMode = 'nearest' | 'day' | 'week';

export interface ClinicInfo {
  id: number;
  name: string;
  address: string | null;
  phone: string | null;
}

export interface DoctorInfo {
  id: number;
  name: string;
  speciality: string;
  price: number | null;
  clinics: { id: number; name: string }[];
}

export interface ServiceInfo {
  id: number;
  name: string;
  direction: string | null;
  selfBooking: boolean;
  atDoctorVisit: boolean;
  stationary: boolean;
  priceFrom: boolean;
  clinics: { id: number; name: string; price: number | null }[];
}

export interface ConsultationServiceInfo {
  id: number;
  name: string;
  price: number | null;
  priceFrom: boolean;
  clinicId: number;
  clinicName: string;
}

export interface SlotGroup {
  date: string;
  /** Готовая русская формулировка ("Сегодня"/"Завтра"/"Послезавтра"/"Вторник, 26 мая") — чтобы LLM не парсила date. */
  dateLabel: string;
  clinicId: number;
  clinicName: string;
  times: string[];
  /** Заполняется только когда times пуст в режиме day — объясняет причину */
  note?: string;
}

export interface BookingResult {
  success: boolean;
  appointmentId?: number;
  /** UUID записи в MedFlex (только для medflex). Используется для последующей отмены/переноса. */
  uuid?: string;
  message: string;
}

export interface PatientAppointmentItem {
  type: 'doctor' | 'service';
  date: string;
  time: string;
  clinicName: string;
  doctorName?: string;
  speciality?: string;
  serviceName?: string;
}

export interface CancellableAppointment extends PatientAppointmentItem {
  id: number;
  doctorId?: number;
  serviceId?: number;
  clinicId: number;
}

@Injectable()
export class LocalDbService {
  private readonly logger = new Logger(LocalDbService.name);

  constructor(
    @InjectRepository(Clinic)
    private readonly clinicRepo: Repository<Clinic>,
    @InjectRepository(Doctor)
    private readonly doctorRepo: Repository<Doctor>,
    @InjectRepository(DoctorLocation)
    private readonly doctorLocationRepo: Repository<DoctorLocation>,
    @InjectRepository(DoctorWorkingHours)
    private readonly workingHoursRepo: Repository<DoctorWorkingHours>,
    @InjectRepository(DoctorException)
    private readonly exceptionRepo: Repository<DoctorException>,
    @InjectRepository(Service)
    private readonly serviceRepo: Repository<Service>,
    @InjectRepository(ServiceByClinic)
    private readonly serviceByClinicRepo: Repository<ServiceByClinic>,
    @InjectRepository(ServiceSchedule)
    private readonly serviceScheduleRepo: Repository<ServiceSchedule>,
    @InjectRepository(Appointment)
    private readonly appointmentRepo: Repository<Appointment>,
    @InjectRepository(ServiceWorkingHours)
    private readonly serviceWorkingHoursRepo: Repository<ServiceWorkingHours>,
    @InjectRepository(ServiceException)
    private readonly serviceExceptionRepo: Repository<ServiceException>,
    @InjectRepository(ServiceAppointment)
    private readonly serviceAppointmentRepo: Repository<ServiceAppointment>,
    @InjectRepository(OperatorRequest)
    private readonly operatorRequestRepo: Repository<OperatorRequest>,
  ) {}

  // ── Clinics ────────────────────────────────────────────────────────────────

  async getClinics(clinicNetId?: number): Promise<ClinicInfo[]> {
    const clinics = await this.clinicRepo.find({
      where: clinicNetId ? { clinicNetId } : {},
      order: { name: 'ASC' },
    });
    return clinics.map((c) => ({
      id: c.id,
      name: c.name,
      address: c.address,
      phone: c.phone,
    }));
  }

  // ── Doctors ────────────────────────────────────────────────────────────────

  async findDoctors(speciality: string, clinicId?: number, clinicNetId?: number): Promise<DoctorInfo[]> {
    const qb = this.doctorRepo
      .createQueryBuilder('d')
      .innerJoinAndSelect('d.speciality', 's')
      .innerJoin('doctor_locations', 'dl', 'dl.doctor_id = d.id')
      .innerJoin('clinics', 'dc', 'dc.id = dl.clinic_id')
      .where('(s.name ILIKE :q OR d.name ILIKE :q)', { q: `%${speciality}%` });

    if (clinicId) {
      qb.andWhere('dl.clinic_id = :clinicId', { clinicId });
    }
    if (clinicNetId) {
      qb.andWhere('dc.clinic_net_id = :clinicNetId', { clinicNetId });
    }

    const doctors = await qb.getMany();
    if (doctors.length === 0) return [];

    const doctorIds = doctors.map((d) => d.id);
    const locQb = this.doctorLocationRepo
      .createQueryBuilder('dl')
      .innerJoinAndSelect('dl.clinic', 'c')
      .where('dl.doctor_id IN (:...ids)', { ids: doctorIds });
    if (clinicNetId) {
      locQb.andWhere('c.clinic_net_id = :clinicNetId', { clinicNetId });
    }
    const locations = await locQb.getMany();

    const locationsByDoctor = new Map<number, DoctorLocation[]>();
    for (const loc of locations) {
      const arr = locationsByDoctor.get(loc.doctorId) ?? [];
      arr.push(loc);
      locationsByDoctor.set(loc.doctorId, arr);
    }

    return doctors.map((d) => {
      const locs = locationsByDoctor.get(d.id) ?? [];
      const price = locs.length > 0 ? Number(locs[0].price) || null : null;
      return {
        id: d.id,
        name: d.name,
        speciality: d.speciality.name,
        price,
        clinics: locs.map((l) => ({ id: l.clinicId, name: l.clinic.name })),
      };
    });
  }

  // ── Services ───────────────────────────────────────────────────────────────

  async findServices(query: string, clinicId?: number, clinicNetId?: number): Promise<ServiceInfo[]> {
    const qb = this.serviceRepo
      .createQueryBuilder('s')
      .leftJoinAndSelect('s.medField', 'mf')
      .innerJoin('services_by_clinics', 'sbc', 'sbc.service_id = s.id')
      .innerJoin('clinics', 'sc', 'sc.id = sbc.clinic_id');

    // Поиск по словам: все слова запроса должны встречаться в названии услуги или её направления,
    // в любом порядке. Так «Консультация флеболога узи вен» находит «Консультация врача-флеболога + узи вен ...»,
    // а «Компьютерный томограф» — все услуги направления «Компьютерный томограф» (КТ ...).
    // Длинные слова сравниваются по основе: «томограф» ~ «томография», «резонансный» ~ «резонансная».
    const words = (query ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2).map(wordStem);
    if (words.length === 0) {
      qb.where('s.name ILIKE :q', { q: `%${query ?? ''}%` });
    } else {
      // Сокращение ищется и в полном виде: «УЗИ» находит «Ультразвуковое исследование ...».
      words.forEach((w, i) => {
        const variants = [w, ...(SERVICE_ABBREVIATIONS[w] ?? [])];
        const params: Record<string, string> = {};
        const cond = variants
          .map((v, j) => {
            params[`w${i}_${j}`] = `%${v}%`;
            return `(s.name || ' ' || COALESCE(mf.name, '')) ILIKE :w${i}_${j}`;
          })
          .join(' OR ');
        qb.andWhere(`(${cond})`, params);
      });
    }

    if (clinicId) {
      qb.andWhere('sbc.clinic_id = :clinicId', { clinicId });
    }
    if (clinicNetId) {
      qb.andWhere('sc.clinic_net_id = :clinicNetId', { clinicNetId });
    }
    qb.take(30);

    const services = await qb.getMany();
    if (services.length === 0) return [];

    const serviceIds = services.map((s) => s.id);
    const sbcQb = this.serviceByClinicRepo
      .createQueryBuilder('sbc')
      .innerJoinAndSelect('sbc.clinic', 'c')
      .where('sbc.service_id IN (:...ids)', { ids: serviceIds });
    if (clinicNetId) {
      sbcQb.andWhere('c.clinic_net_id = :clinicNetId', { clinicNetId });
    }
    const sbcs = await sbcQb.getMany();

    const sbcByService = new Map<number, ServiceByClinic[]>();
    for (const sbc of sbcs) {
      const arr = sbcByService.get(sbc.serviceId) ?? [];
      arr.push(sbc);
      sbcByService.set(sbc.serviceId, arr);
    }

    return services.map((s) => ({
      id: s.id,
      name: s.name,
      direction: s.medField?.name ?? null,
      selfBooking: s.selfBooking,
      atDoctorVisit: s.atDoctorVisit,
      stationary: s.stationary,
      priceFrom: s.priceFrom,
      clinics: (sbcByService.get(s.id) ?? []).map((sbc) => ({
        id: sbc.clinicId,
        name: sbc.clinic.name,
        price: Number(sbc.price) || null,
      })),
    }));
  }

  // ── Slots ──────────────────────────────────────────────────────────────────

  /** Часы приёма врачей/услуги на дату без перерывов: [{clinicId, start, end}], HH:MM. */
  async workingIntervals(q: { doctorIds?: number[]; serviceId?: number; clinicId?: number; date: string }): Promise<Array<{ clinicId: number; start: string; end: string }>> {
    const [y, m, d] = q.date.split('-').map(Number);
    const js = new Date(y, m - 1, d).getDay();
    const dayOfWeek = js === 0 ? 7 : js;
    const clinic = q.clinicId ? { clinicId: q.clinicId } : {};
    const rows: Array<{ clinicId: number; startTime: string; endTime: string; breakStart: string | null; breakEnd: string | null }> =
      q.serviceId !== undefined
        ? await this.serviceWorkingHoursRepo.find({ where: { serviceId: q.serviceId, dayOfWeek, isActive: true, ...clinic } })
        : q.doctorIds?.length
          ? await this.workingHoursRepo.find({ where: { doctorId: In(q.doctorIds), dayOfWeek, isActive: true, ...clinic } })
          : [];
    const hm = (t: string) => t.slice(0, 5);
    return rows.flatMap((r) =>
      r.breakStart && r.breakEnd
        ? [
            { clinicId: r.clinicId, start: hm(r.startTime), end: hm(r.breakStart) },
            { clinicId: r.clinicId, start: hm(r.breakEnd), end: hm(r.endTime) },
          ]
        : [{ clinicId: r.clinicId, start: hm(r.startTime), end: hm(r.endTime) }],
    );
  }

  async getAvailableSlots(params: {
    doctorId?: number;
    serviceId?: number;
    clinicId?: number;
    mode?: SlotMode;
    targetDate?: string;
  }): Promise<SlotGroup[]> {
    const { doctorId, serviceId, clinicId } = params;
    const mode: SlotMode = params.mode ?? 'nearest';

    if (doctorId) {
      return this.getDoctorSlots(doctorId, clinicId, mode, params.targetDate);
    }
    return this.getServiceSlots(serviceId!, clinicId, mode, params.targetDate);
  }

  async getDoctorSlots(
    doctorId: number,
    clinicId: number | undefined,
    mode: SlotMode,
    targetDate?: string,
  ): Promise<SlotGroup[]> {
    const whQb = this.workingHoursRepo
      .createQueryBuilder('wh')
      .innerJoinAndSelect('wh.clinic', 'c')
      .where('wh.doctor_id = :doctorId', { doctorId })
      .andWhere('wh.is_active = true');
    if (clinicId) whQb.andWhere('wh.clinic_id = :clinicId', { clinicId });
    const workingHours = await whQb.getMany();
    if (workingHours.length === 0) return [];

    const { from, days } = buildDateRange(mode, targetDate);
    const to = new Date(from);
    to.setDate(to.getDate() + days);
    const fromStr = toDateStr(from);
    const toStr = toDateStr(to);

    const exceptions = await this.exceptionRepo
      .createQueryBuilder('de')
      .where('de.doctor_id = :doctorId', { doctorId })
      .andWhere('de.date >= :from AND de.date < :to', { from: fromStr, to: toStr })
      .getMany();

    const exByDate = new Map<string, DoctorException[]>();
    for (const ex of exceptions) {
      const arr = exByDate.get(ex.date) ?? [];
      arr.push(ex);
      exByDate.set(ex.date, arr);
    }

    const booked = await this.appointmentRepo.find({
      where: {
        doctorId,
        startTime: Between(from, to),
        ...(clinicId ? { clinicId } : {}),
      },
    });
    const bookedSet = new Set(booked.map((a) => a.startTime.toISOString()));

    const now = new Date();
    const result: SlotGroup[] = [];

    for (let d = 0; d < days; d++) {
      const date = new Date(from);
      date.setDate(date.getDate() + d);
      date.setHours(0, 0, 0, 0);

      const jsDay = date.getDay();
      const dbDay = jsDay === 0 ? 7 : jsDay;
      const dateStr = toDateStr(date);

      const daySchedules = workingHours.filter((wh) => wh.dayOfWeek === dbDay);
      if (daySchedules.length === 0) continue;

      const dayExceptions = exByDate.get(dateStr) ?? [];
      const fullDayAbsent = dayExceptions.some((ex) => ex.startTime === null);
      if (fullDayAbsent) continue;

      const partial = dayExceptions
        .filter((ex) => ex.startTime !== null)
        .map((ex) => ({ start: ex.startTime!.slice(0, 5), end: ex.endTime!.slice(0, 5) }));

      for (const sched of daySchedules) {
        const slots = generateSlots(
          date,
          sched.startTime,
          sched.endTime,
          sched.slotDuration,
          sched.breakStart,
          sched.breakEnd,
        );

        const times: string[] = [];
        for (const slot of slots) {
          if (slot <= now) continue;
          if (bookedSet.has(slot.toISOString())) continue;
          const t = toTimeStr(slot);
          if (partial.some((p) => t >= p.start && t < p.end)) continue;
          times.push(t);
        }

        if (times.length === 0 && mode !== 'day') continue;

        result.push({
          date: dateStr,
          dateLabel: formatRuDateLabel(dateStr),
          clinicId: sched.clinicId,
          clinicName: (sched as any).clinic.name,
          times: mode === 'nearest' ? times.slice(0, 5) : times,
          ...(times.length === 0 ? { note: `Врач принимает в клинике ${(sched as any).clinic.name} в этот день (${sched.startTime.slice(0,5)}–${sched.endTime.slice(0,5)}), но свободных слотов уже нет` } : {}),
        });
      }

      if (mode === 'nearest' && result.length > 0) break;
    }

    return result;
  }

  async getServiceSlots(
    serviceId: number,
    clinicId: number | undefined,
    mode: SlotMode,
    targetDate?: string,
  ): Promise<SlotGroup[]> {
    const whQb = this.serviceWorkingHoursRepo
      .createQueryBuilder('wh')
      .innerJoinAndSelect('wh.clinic', 'c')
      .where('wh.service_id = :serviceId', { serviceId })
      .andWhere('wh.is_active = true');
    if (clinicId) whQb.andWhere('wh.clinic_id = :clinicId', { clinicId });
    const workingHours = await whQb.getMany();
    if (workingHours.length === 0) return [];

    const { from, days } = buildDateRange(mode, targetDate);
    const to = new Date(from);
    to.setDate(to.getDate() + days);
    const fromStr = toDateStr(from);
    const toStr = toDateStr(to);

    const exceptions = await this.serviceExceptionRepo
      .createQueryBuilder('se')
      .where('se.service_id = :serviceId', { serviceId })
      .andWhere('se.date >= :from AND se.date < :to', { from: fromStr, to: toStr })
      .getMany();

    const exByDate = new Map<string, ServiceException[]>();
    for (const ex of exceptions) {
      const arr = exByDate.get(ex.date) ?? [];
      arr.push(ex);
      exByDate.set(ex.date, arr);
    }

    const booked = await this.serviceAppointmentRepo.find({
      where: {
        serviceId,
        startTime: Between(from, to),
        ...(clinicId ? { clinicId } : {}),
      },
    });
    const bookedSet = new Set(booked.map((a) => a.startTime.toISOString()));

    const now = new Date();
    const result: SlotGroup[] = [];

    for (let d = 0; d < days; d++) {
      const date = new Date(from);
      date.setDate(date.getDate() + d);
      date.setHours(0, 0, 0, 0);

      const jsDay = date.getDay();
      const dbDay = jsDay === 0 ? 7 : jsDay;
      const dateStr = toDateStr(date);

      const daySchedules = workingHours.filter((wh) => wh.dayOfWeek === dbDay);
      if (daySchedules.length === 0) continue;

      const dayExceptions = exByDate.get(dateStr) ?? [];
      const fullDayAbsent = dayExceptions.some((ex) => ex.startTime === null);
      if (fullDayAbsent) continue;

      const partial = dayExceptions
        .filter((ex) => ex.startTime !== null)
        .map((ex) => ({ start: ex.startTime!.slice(0, 5), end: ex.endTime!.slice(0, 5) }));

      for (const sched of daySchedules) {
        const slots = generateSlots(
          date,
          sched.startTime,
          sched.endTime,
          sched.slotDuration,
          sched.breakStart,
          sched.breakEnd,
        );

        const times: string[] = [];
        for (const slot of slots) {
          if (slot <= now) continue;
          if (bookedSet.has(slot.toISOString())) continue;
          const t = toTimeStr(slot);
          if (partial.some((p) => t >= p.start && t < p.end)) continue;
          times.push(t);
        }

        if (times.length === 0 && mode !== 'day') continue;

        result.push({
          date: dateStr,
          dateLabel: formatRuDateLabel(dateStr),
          clinicId: sched.clinicId,
          clinicName: (sched as any).clinic.name,
          times: mode === 'nearest' ? times.slice(0, 5) : times,
          ...(times.length === 0 ? { note: `Услуга доступна в клинике ${(sched as any).clinic.name} в этот день (${sched.startTime.slice(0,5)}–${sched.endTime.slice(0,5)}), но свободных слотов уже нет` } : {}),
        });
      }

      if (mode === 'nearest' && result.length > 0) break;
    }

    return result;
  }

  // ── Booking ────────────────────────────────────────────────────────────────

  async bookAppointment(params: {
    doctorId?: number;
    serviceId?: number;
    clinicId: number;
    startTime: string;
    patientId?: number;
    source?: string;
    comment?: string;
  }): Promise<BookingResult> {
    const { doctorId, serviceId, clinicId, patientId, source, comment } = params;
    const start = new Date(params.startTime);

    if (start <= new Date()) {
      return { success: false, message: 'Нельзя записаться на прошедшее время. Пожалуйста, выберите будущий слот.' };
    }

    let doctorName: string | undefined;
    if (doctorId) {
      const doctorExists = await this.doctorRepo.findOne({ where: { id: doctorId } });
      if (!doctorExists) {
        return { success: false, message: `Врач с id=${doctorId} не найден. Используй find_doctors для получения корректного ID врача.` };
      }
      doctorName = doctorExists.name;
    }
    const clinicExists = await this.clinicRepo.findOne({ where: { id: clinicId } });
    if (!clinicExists) {
      return { success: false, message: `Клиника с id=${clinicId} не найдена. Используй get_clinics для получения корректного ID клиники.` };
    }
    const clinicName = clinicExists.name;

    if (serviceId) {
      return this.bookServiceAppointment({ serviceId, clinicId, clinicName, start, patientId, source, comment });
    }

    const wh = await this.workingHoursRepo.findOne({
      where: { doctorId, clinicId, isActive: true },
    });
    const duration = wh?.slotDuration ?? SERVICE_APPOINTMENT_MINUTES;
    const end = new Date(start.getTime() + duration * 60_000);

    const conflict = await this.appointmentRepo
      .createQueryBuilder('a')
      .where('a.clinic_id = :clinicId', { clinicId })
      .andWhere('a.doctor_id = :doctorId', { doctorId })
      .andWhere('a.start_time < :end AND a.end_time > :start', { start, end })
      .getOne();

    if (conflict) {
      return { success: false, message: 'Это время уже занято. Пожалуйста, выберите другой слот.' };
    }

    const appt = this.appointmentRepo.create({
      doctorId: doctorId ?? null,
      serviceId: null,
      clinicId,
      startTime: start,
      endTime: end,
      patientId: patientId ?? null,
      source: (source as any) ?? 'ai',
      comment: comment ?? null,
    });

    const saved = await this.appointmentRepo.save(appt);
    this.logger.log(`Booked doctor appointment #${saved.id} at ${start.toISOString()}`);

    return {
      success: true,
      appointmentId: saved.id,
      message: `Запись подтверждена! ${doctorName}, ${formatRuDateTime(start)}, ${clinicName}.`,
    };
  }

  private async bookServiceAppointment(params: {
    serviceId: number;
    clinicId: number;
    clinicName: string;
    start: Date;
    patientId?: number | null;
    source?: string;
    comment?: string | null;
  }): Promise<BookingResult> {
    const { serviceId, clinicId, clinicName, start, patientId, source, comment } = params;

    const serviceExists = await this.serviceRepo.findOne({ where: { id: serviceId } });
    if (!serviceExists) {
      return { success: false, message: `Услуга с id=${serviceId} не найдена. Используй find_services для получения корректного ID.` };
    }

    const wh = await this.serviceWorkingHoursRepo.findOne({
      where: { serviceId, clinicId, isActive: true },
    });
    const duration = wh?.slotDuration ?? SERVICE_APPOINTMENT_MINUTES;
    const end = new Date(start.getTime() + duration * 60_000);

    const conflict = await this.serviceAppointmentRepo
      .createQueryBuilder('a')
      .where('a.clinic_id = :clinicId', { clinicId })
      .andWhere('a.service_id = :serviceId', { serviceId })
      .andWhere('a.start_time < :end AND a.end_time > :start', { start, end })
      .getOne();

    if (conflict) {
      return { success: false, message: 'Это время уже занято. Пожалуйста, выберите другой слот.' };
    }

    const appt = this.serviceAppointmentRepo.create({
      serviceId,
      clinicId,
      startTime: start,
      endTime: end,
      patientId: patientId ?? null,
      source: source ?? 'ai',
      comment: comment ?? null,
    });

    const saved = await this.serviceAppointmentRepo.save(appt);
    this.logger.log(`Booked service appointment #${saved.id} at ${start.toISOString()}`);

    return {
      success: true,
      appointmentId: saved.id,
      message: `Запись подтверждена! ${serviceExists.name}, ${formatRuDateTime(start)}, ${clinicName}.`,
    };
  }

  // ── Clinic resolve ─────────────────────────────────────────────────────────

  async resolveClinicIdByName(clinicId?: number, clinicName?: string, clinicNetId?: number): Promise<number | undefined> {
    if (clinicId) return clinicId;
    if (!clinicName) return undefined;
    const clinic = await this.clinicRepo.findOne({
      where: { name: ILike(`%${clinicName}%`), ...(clinicNetId ? { clinicNetId } : {}) },
    });
    return clinic ? clinic.id : undefined;
  }

  // ── Find doctors and slots ─────────────────────────────────────────────────

  async findDoctorsAndSlots(params: {
    speciality: string;
    clinicId?: number;
    clinicName?: string;
    date?: string;
    time?: string;
    mode?: SlotMode;
    clinicNetId?: number;
  }): Promise<Array<{
    doctorId: number;
    doctorName: string;
    speciality: string;
    isAvailable: boolean;
    slot?: { date: string; time: string; clinicId: number; clinicName: string } | null;
    allSlots?: Array<{ date: string; time: string; clinicId: number; clinicName: string }>;
  }>> {
    const resolvedClinicId = await this.resolveClinicIdByName(params.clinicId, params.clinicName, params.clinicNetId);

    const doctors = await this.findDoctors(params.speciality, resolvedClinicId, params.clinicNetId);
    if (doctors.length === 0) return [];

    const normalizedDate = params.date
      ? (resolveRelativeDate(params.date) ? toDateStr(resolveRelativeDate(params.date)!) : params.date)
      : undefined;

    const mode: SlotMode = params.mode ?? (normalizedDate ? 'day' : 'nearest');

    const results: Array<{
      doctorId: number;
      doctorName: string;
      speciality: string;
      isAvailable: boolean;
      slot?: { date: string; time: string; clinicId: number; clinicName: string } | null;
    }> = [];

    await Promise.all(doctors.map(async (doc) => {
      // clinicId/clinicName/requestedDate/requestedTime раньше дублировались на верхнем уровне —
      // убраны для экономии токенов: клиника есть в slot, исходный запрос LLM видит в истории.
      const item = {
        doctorId: doc.id,
        doctorName: doc.name,
        speciality: doc.speciality,
        isAvailable: false,
        slot: null,
      };

      if (params.time) {
        const dayMode = mode === 'week' ? 'week' : 'day';
        const targetDate = normalizedDate ?? toDateStr(new Date());
        const slots = await this.getDoctorSlots(doc.id, resolvedClinicId, dayMode, targetDate);

        for (const sg of slots) {
          if (sg.times.includes(params.time)) {
            item.isAvailable = true;
            item.slot = {
              date: sg.date,
              time: params.time,
              clinicId: sg.clinicId,
              clinicName: sg.clinicName,
            };
            break;
          }
        }

        if (!item.isAvailable) {
          const nearestSlots = await this.getDoctorSlots(doc.id, resolvedClinicId, 'nearest', normalizedDate);
          if (nearestSlots.length > 0 && nearestSlots[0].times.length > 0) {
            item.slot = {
              date: nearestSlots[0].date,
              time: nearestSlots[0].times[0],
              clinicId: nearestSlots[0].clinicId,
              clinicName: nearestSlots[0].clinicName,
            };
          }
        }
      } else {
        const slots = await this.getDoctorSlots(doc.id, resolvedClinicId, mode, normalizedDate);
        if (slots.length > 0 && slots[0].times.length > 0) {
          item.isAvailable = true;
          item.slot = {
            date: slots[0].date,
            time: slots[0].times[0],
            clinicId: slots[0].clinicId,
            clinicName: slots[0].clinicName,
          };
          if (mode === 'day') {
            (item as any).allSlots = slots.flatMap(sg =>
              sg.times.map(t => ({ date: sg.date, time: t, clinicId: sg.clinicId, clinicName: sg.clinicName }))
            );
          }
        }
      }

      results.push(item);
    }));

    return results;
  }

  // ── Find available at time ─────────────────────────────────────────────────

  async findAvailableAtTime(params: {
    speciality: string;
    date: string;
    time: string;
    clinicId?: number;
    clinicNetId?: number;
  }): Promise<{ available: (SlotGroup & { doctorId: number; doctorName: string })[]; nearest: (SlotGroup & { doctorId: number; doctorName: string })[] }> {
    const doctors = await this.findDoctors(params.speciality, params.clinicId, params.clinicNetId);
    if (doctors.length === 0) return { available: [], nearest: [] };

    const resolvedDate = resolveRelativeDate(params.date)
      ? toDateStr(resolveRelativeDate(params.date)!)
      : params.date;

    const available: (SlotGroup & { doctorId: number; doctorName: string })[] = [];
    const allNearest: (SlotGroup & { doctorId: number; doctorName: string })[] = [];

    await Promise.all(doctors.map(async (doc) => {
      const daySlots = await this.getDoctorSlots(doc.id, params.clinicId, 'day', resolvedDate);
      let hasTarget = false;
      for (const sg of daySlots) {
        if (sg.times.includes(params.time)) {
          available.push({ ...sg, doctorId: doc.id, doctorName: doc.name });
          hasTarget = true;
        }
      }
      if (!hasTarget) {
        const nearest = await this.getDoctorSlots(doc.id, params.clinicId, 'nearest', resolvedDate);
        for (const sg of nearest) {
          allNearest.push({ ...sg, doctorId: doc.id, doctorName: doc.name });
        }
      }
    }));

    allNearest.sort((a, b) => {
      const ta = new Date(`${a.date}T${a.times[0] ?? '00:00'}`).getTime();
      const tb = new Date(`${b.date}T${b.times[0] ?? '00:00'}`).getTime();
      return ta - tb;
    });

    return { available, nearest: available.length === 0 ? allNearest : [] };
  }

  // ── Patient appointments ───────────────────────────────────────────────────

  async checkPatientTimeConflict(
    clientId: number,
    startTime: string,
  ): Promise<{ description: string; id: number; type: 'doctor' | 'service' } | null> {
    const start = new Date(startTime);
    const slotMs = 30 * 60 * 1000;
    const from = start;
    const to = new Date(start.getTime() + slotMs);

    const [docAppt, svcAppt] = await Promise.all([
      this.appointmentRepo
        .createQueryBuilder('a')
        .innerJoinAndSelect('a.clinic', 'c')
        .leftJoinAndSelect('a.doctor', 'd')
        .where('a.patient_id = :clientId', { clientId })
        .andWhere('a.start_time >= :from AND a.start_time < :to', { from, to })
        .getOne(),
      this.serviceAppointmentRepo
        .createQueryBuilder('a')
        .innerJoinAndSelect('a.clinic', 'c')
        .innerJoinAndSelect('a.service', 's')
        .where('a.patient_id = :clientId', { clientId })
        .andWhere('a.start_time >= :from AND a.start_time < :to', { from, to })
        .getOne(),
    ]);

    if (docAppt) {
      const d = docAppt as any;
      return {
        id: docAppt.id,
        type: 'doctor',
        description: `${formatRuDateTime(docAppt.startTime)} у ${d.doctor?.name ?? 'врача'} в клинике ${d.clinic.name}`,
      };
    }
    if (svcAppt) {
      const s = svcAppt as any;
      return {
        id: svcAppt.id,
        type: 'service',
        description: `${formatRuDateTime(svcAppt.startTime)} на услугу ${s.service.name} в клинике ${s.clinic.name}`,
      };
    }
    return null;
  }

  async getPatientAppointments(
    clientId: number,
    limit?: number,
  ): Promise<PatientAppointmentItem[]> {
    const now = new Date();

    const [doctorAppts, serviceAppts] = await Promise.all([
      this.appointmentRepo
        .createQueryBuilder('a')
        .innerJoinAndSelect('a.clinic', 'c')
        .leftJoinAndSelect('a.doctor', 'd')
        .leftJoinAndSelect('d.speciality', 's')
        .where('a.patient_id = :clientId', { clientId })
        .andWhere('a.start_time > :now', { now })
        .orderBy('a.start_time', 'ASC')
        .getMany(),

      this.serviceAppointmentRepo
        .createQueryBuilder('a')
        .innerJoinAndSelect('a.clinic', 'c')
        .innerJoinAndSelect('a.service', 'sv')
        .where('a.patient_id = :clientId', { clientId })
        .andWhere('a.start_time > :now', { now })
        .orderBy('a.start_time', 'ASC')
        .getMany(),
    ]);

    const items: (PatientAppointmentItem & { _ts: Date })[] = [
      ...doctorAppts.map((a) => ({
        type: 'doctor' as const,
        date: toDateStr(a.startTime),
        time: toTimeStr(a.startTime),
        clinicName: (a as any).clinic.name,
        doctorName: (a as any).doctor?.name ?? undefined,
        speciality: (a as any).doctor?.speciality?.name ?? undefined,
        _ts: a.startTime,
      })),
      ...serviceAppts.map((a) => ({
        type: 'service' as const,
        date: toDateStr(a.startTime),
        time: toTimeStr(a.startTime),
        clinicName: (a as any).clinic.name,
        serviceName: (a as any).service?.name ?? undefined,
        _ts: a.startTime,
      })),
    ];

    items.sort((a, b) => a._ts.getTime() - b._ts.getTime());

    const result = items.map(({ _ts: _, ...rest }) => rest);
    return limit ? result.slice(0, limit) : result;
  }

  async findPatientAppointment(
    clientId: number,
    params: { query?: string; date?: string; time?: string },
  ): Promise<CancellableAppointment[]> {
    const now = new Date();
    const { query, date, time } = params;

    const [doctorAppts, serviceAppts] = await Promise.all([
      this.appointmentRepo
        .createQueryBuilder('a')
        .innerJoinAndSelect('a.clinic', 'c')
        .leftJoinAndSelect('a.doctor', 'd')
        .leftJoinAndSelect('d.speciality', 's')
        .where('a.patient_id = :clientId', { clientId })
        .andWhere('a.start_time > :now', { now })
        .orderBy('a.start_time', 'ASC')
        .getMany(),

      this.serviceAppointmentRepo
        .createQueryBuilder('a')
        .innerJoinAndSelect('a.clinic', 'c')
        .innerJoinAndSelect('a.service', 'sv')
        .where('a.patient_id = :clientId', { clientId })
        .andWhere('a.start_time > :now', { now })
        .orderBy('a.start_time', 'ASC')
        .getMany(),
    ]);

    const results: CancellableAppointment[] = [];

    for (const a of doctorAppts) {
      const doctorName: string = (a as any).doctor?.name ?? '';
      const speciality: string = (a as any).doctor?.speciality?.name ?? '';
      const apptDate = toDateStr(a.startTime);
      const apptTime = toTimeStr(a.startTime);

      const matchesQuery = !query || doctorName.toLowerCase().includes(query.toLowerCase())
        || speciality.toLowerCase().includes(query.toLowerCase());
      const matchesDate = !date || apptDate === date;
      const matchesTime = !time || apptTime.startsWith(time.slice(0, 5));

      if (matchesQuery && matchesDate && matchesTime) {
        results.push({
          id: a.id,
          type: 'doctor',
          date: apptDate,
          time: apptTime,
          clinicId: a.clinicId,
          clinicName: (a as any).clinic.name,
          doctorId: a.doctorId ?? undefined,
          doctorName,
          speciality,
        });
      }
    }

    for (const a of serviceAppts) {
      const serviceName: string = (a as any).service?.name ?? '';
      const apptDate = toDateStr(a.startTime);
      const apptTime = toTimeStr(a.startTime);

      const matchesQuery = !query || serviceName.toLowerCase().includes(query.toLowerCase());
      const matchesDate = !date || apptDate === date;
      const matchesTime = !time || apptTime.startsWith(time.slice(0, 5));

      if (matchesQuery && matchesDate && matchesTime) {
        results.push({
          id: a.id,
          type: 'service',
          date: apptDate,
          time: apptTime,
          clinicId: a.clinicId,
          clinicName: (a as any).clinic.name,
          serviceId: a.serviceId,
          serviceName,
        });
      }
    }

    results.sort((a, b) => {
      const ta = new Date(`${a.date}T${a.time}`).getTime();
      const tb = new Date(`${b.date}T${b.time}`).getTime();
      return ta - tb;
    });

    return results;
  }

  // ── Cancel appointment ─────────────────────────────────────────────────────

  async cancelAppointment(
    id: number,
    type: 'doctor' | 'service',
  ): Promise<{ success: boolean; message: string }> {
    if (type === 'doctor') {
      const appt = await this.appointmentRepo.findOne({ where: { id } });
      if (!appt) return { success: false, message: 'Запись не найдена.' };
      await this.appointmentRepo.delete(id);
      this.logger.log(`Deleted doctor appointment #${id}`);
      return { success: true, message: 'Запись отменена.' };
    } else {
      const appt = await this.serviceAppointmentRepo.findOne({ where: { id } });
      if (!appt) return { success: false, message: 'Запись не найдена.' };
      await this.serviceAppointmentRepo.delete(id);
      this.logger.log(`Deleted service appointment #${id}`);
      return { success: true, message: 'Запись отменена.' };
    }
  }

  // ── Reschedule appointment ─────────────────────────────────────────────────

  async rescheduleAppointment(params: {
    oldId: number;
    type: 'doctor' | 'service';
    doctorId?: number;
    serviceId?: number;
    clinicId: number;
    newStartTime: string;
    patientId?: number;
    comment?: string;
  }): Promise<BookingResult> {
    const { oldId, type, clinicId, newStartTime, patientId, comment } = params;

    const bookResult = await this.bookAppointment({
      doctorId: params.doctorId,
      serviceId: params.serviceId,
      clinicId,
      startTime: newStartTime,
      patientId,
      source: 'ai',
      comment,
    });

    if (!bookResult.success) return bookResult;

    await this.cancelAppointment(oldId, type);

    return bookResult;
  }

  // ── Doctor consultation services ───────────────────────────────────────────

  async findDoctorConsultationServices(
    doctorId: number,
    clinicId?: number,
    clinicNetId?: number,
  ): Promise<ConsultationServiceInfo[]> {
    const doctor = await this.doctorRepo
      .createQueryBuilder('d')
      .leftJoin('d.speciality', 'sp')
      .leftJoin('sp.medField', 'mf')
      .select(['d.id', 'd.name', 'sp.name', 'sp.medFieldId', 'mf.name'])
      .where('d.id = :doctorId', { doctorId })
      .getOne();

    if (!doctor) return [];

    const medFieldId: number | null = (doctor.speciality as any)?.medFieldId ?? null;
    const lastName = doctor.name.split(' ')[0];

    const qb = this.serviceRepo
      .createQueryBuilder('s')
      .innerJoin('services_by_clinics', 'sbc', 'sbc.service_id = s.id')
      .innerJoin('clinics', 'c', 'c.id = sbc.clinic_id')
      .where('s.at_doctor_visit = true')
      .andWhere(
        medFieldId
          ? '(s.med_field_id = :medFieldId OR s.name ILIKE :lastName)'
          : 's.name ILIKE :lastName',
        { medFieldId, lastName: `%${lastName}%` },
      );

    if (clinicId) {
      qb.andWhere('sbc.clinic_id = :clinicId', { clinicId });
    }
    if (clinicNetId) {
      qb.andWhere('c.clinic_net_id = :clinicNetId', { clinicNetId });
    }

    qb.select([
      's.id',
      's.name',
      's.price_from',
      'sbc.price',
      'sbc.clinic_id',
      'c.name',
    ]).limit(20);

    const rows = await qb.getRawMany();
    // Личная услуга другого врача («…эндокринолога Нестеровой И.И.») попадает по направлению всем
    // врачам направления — убрать, если фамилия в названии не этого врача.
    const own = lastName.toLowerCase();
    const personal = /([А-ЯЁ][а-яё]+)\s+[А-ЯЁ]\.\s?[А-ЯЁ]\./;
    return rows
      .filter((r) => {
        const m = personal.exec(String(r.s_name));
        return !m || sameStem(m[1].toLowerCase(), own);
      })
      .map((r) => ({
      id: r.s_id,
      name: r.s_name,
      price: Number(r.sbc_price) || null,
      priceFrom: r.s_price_from === true || r.s_price_from === 't',
      clinicId: r.sbc_clinic_id,
      clinicName: r.c_name,
    }));
  }

  // ── Operator requests ──────────────────────────────────────────────────────

  async createOperatorRequest(params: {
    clinicId?: number;
    serviceId?: number;
    doctorId?: number;
    patientId?: number;
    patientName?: string;
    patientPhone?: string;
    patientBirthday?: string;
    notes?: string;
    sessionId?: string;
  }): Promise<{ id: number; message: string }> {
    const req = this.operatorRequestRepo.create({
      clinicId: params.clinicId ?? null,
      serviceId: params.serviceId ?? null,
      doctorId: params.doctorId ?? null,
      patientId: params.patientId ?? null,
      patientName: params.patientName ?? null,
      patientPhone: params.patientPhone ?? null,
      patientBirthday: params.patientBirthday ?? null,
      notes: params.notes ?? null,
      sessionId: params.sessionId ?? null,
      requestType: 'service_booking',
      status: 'new',
    });
    const saved = await this.operatorRequestRepo.save(req);
    return { id: saved.id, message: 'Заявка принята. Администратор свяжется с вами в ближайшее время.' };
  }

  // ── Tool definitions ───────────────────────────────────────────────────────

  getTools(): LlmTool[] {
    return [
      {
        name: 'get_clinics',
        description: 'Возвращает список клиник сети. Вызывай, когда нужно узнать ID клиники или предложить пациенту выбор.',
        parameters: { type: 'object', properties: {}, required: [] },
      },
      {
        name: 'find_doctors',
        description:
          'Находит врачей по специальности или фамилии (нечёткий поиск). ' +
          'Используй, когда нужно найти ID врача или список врачей по специальности. ' +
          'Если пользователь называет фамилию врача — передавай её в поле speciality.',
        parameters: {
          type: 'object',
          properties: {
            speciality: { type: 'string', description: 'Специальность или фамилия врача, например "терапевт", "Нестерова"' },
            clinicId: { type: 'number', description: 'ID клиники (необязательно)' },
          },
          required: ['speciality'],
        },
      },
      {
        name: 'find_services',
        description: 'Находит медицинские услуги по названию (нечёткий поиск).',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Название услуги или её часть, например "УЗИ", "ЭКГ"' },
            clinicId: { type: 'number', description: 'ID клиники (необязательно)' },
          },
          required: ['query'],
        },
      },
      {
        name: 'get_available_slots',
        description:
          'Возвращает свободные слоты для записи к врачу или на услугу. ' +
          'Передавай ТОЛЬКО doctorId (берётся из find_doctors) — clinicId НЕ обязателен, НЕ нужно вызывать get_clinics перед этим. ' +
          'Режимы: nearest — ближайший день со свободными слотами (используй по умолчанию); ' +
          'day — конкретная дата (только если пациент явно назвал дату), возвращает ВСЕ доступные слоты за день; ' +
          'week — вся неделя начиная с targetDate. ' +
          'ВАЖНО: для вопросов "ближайшие окна", "когда можно записаться" — ВСЕГДА используй mode=nearest БЕЗ targetDate. ' +
          'Результат mode=nearest уже содержит первый доступный день — показывай его пациенту напрямую, без упоминания дней в которых слотов нет. ' +
          'В режиме day результат содержит клинику даже если times пустой — врач работает, но слоты заняты.',
        parameters: {
          type: 'object',
          properties: {
            doctorId: { type: 'number', description: 'ID врача' },
            serviceId: { type: 'number', description: 'ID услуги' },
            clinicId: { type: 'number', description: 'ID клиники (необязательно)' },
            mode: {
              type: 'string',
              enum: ['nearest', 'day', 'week'],
              description: 'nearest — ближайшее окно, day — конкретный день, week — неделя',
            },
            targetDate: {
              type: 'string',
              description: 'YYYY-MM-DD или "завтра"/"послезавтра". Для дней недели — dayOfWeek.',
            },
            dayOfWeek: {
              type: 'string',
              description: '"понедельник"…"воскресенье" — для слов дня, не вычисляй дату сам.',
            },
            nextWeek: {
              type: 'boolean',
              description: 'true для "следующей недели" / "в следующий [день]".',
            },
          },
          required: [],
        },
      },
      {
        name: 'find_available_at_time',
        description:
          'Проверяет доступность у ВСЕХ врачей заданной специальности на конкретное время. ' +
          'Используй ВМЕСТО get_available_slots когда пациент называет конкретное время (например "в 15:00", "в 9 утра"). ' +
          'Каждый элемент результата содержит doctorId, doctorName, clinicId, clinicName, date, times. ' +
          'available — врачи у которых ЕСТЬ слот на запрошенное время; ' +
          'nearest — ближайшие слоты у врачей у которых запрошенное время занято (только когда available пустой). ' +
          'ВАЖНО: при записи используй ТОЛЬКО doctorId и clinicId из этого результата.',
        parameters: {
          type: 'object',
          properties: {
            speciality: { type: 'string', description: 'Специальность врача, например "Терапевт"' },
            date: { type: 'string', description: 'Дата YYYY-MM-DD или относительное слово: "завтра", "послезавтра", "сегодня"' },
            time: { type: 'string', description: 'Время HH:MM, например "15:00"' },
            clinicId: { type: 'number', description: 'ID клиники (необязательно)' },
          },
          required: ['speciality', 'date', 'time'],
        },
      },
      {
        name: 'find_doctors_and_slots',
        description:
          'Ищет врачей по специальности / фамилии и возвращает их доступность. ' +
          'Используй этот инструмент когда нужно показать слоты конкретного врача на дату — передай фамилию в speciality и дату в date с mode=day. ' +
          'При mode=day результат содержит поле allSlots — массив ВСЕХ свободных слотов за день; показывай все времена из allSlots. ' +
          'Если time не задан, возвращает ближайший свободный слот в указанном интервале (mode: nearest/day/week).',
        parameters: {
          type: 'object',
          properties: {
            speciality: { type: 'string', description: 'Специальность или фамилия врача' },
            clinicId: { type: 'number', description: 'ID клиники (необязательно)' },
            clinicName: { type: 'string', description: 'Название клиники (необязательно)' },
            date: { type: 'string', description: 'YYYY-MM-DD / "завтра" / "послезавтра". Для дней недели — dayOfWeek.' },
            dayOfWeek: { type: 'string', description: '"понедельник"…"воскресенье", для слов дня.' },
            nextWeek: { type: 'boolean', description: 'true для "следующей недели" / "в следующий [день]".' },
            time: { type: 'string', description: 'HH:MM ("09:00"). Не передавай "утром"/"вечером" — фильтруй слоты в ответе.' },
            mode: {
              type: 'string',
              enum: ['nearest', 'day', 'week'],
              description: 'default nearest.',
            },
          },
          required: ['speciality'],
        },
      },
      {
        name: 'find_patient_appointment',
        description:
          'Ищет предстоящие записи пациента (к врачам и на услуги) для отмены или переноса. ' +
          'Все параметры необязательны — передавай только то, что известно из запроса пациента. ' +
          'Если пациент назвал только дату — передавай только date, без query. ' +
          'Если пациент назвал только специальность или врача — передавай только query. ' +
          'Возвращает список совпадений с id, doctorId/serviceId, clinicId каждой записи.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Имя врача, фамилия или специальность, либо название процедуры' },
            date: { type: 'string', description: 'Дата записи YYYY-MM-DD' },
            time: { type: 'string', description: 'Время записи HH:MM' },
            dayOfMonth: { type: 'number', description: '1–31 для "на 26-е", "26 числа".' },
            dayOfWeek: { type: 'string', description: '"понедельник"…"воскресенье".' },
            timeExpression: { type: 'string', description: 'Разговорное время — "9 утра", "6 вечера", "9:30 утра".' },
          },
          required: [],
        },
      },
      {
        name: 'reschedule_appointment',
        description:
          'Переносит запись пациента: атомарно создаёт новую запись и отменяет старую. ' +
          'Вызывай ТОЛЬКО после того как пациент подтвердил перенос. ' +
          'oldId, type, doctorId/serviceId и clinicId берутся из результата find_patient_appointment.',
        parameters: {
          type: 'object',
          properties: {
            oldId:        { type: 'number', description: 'ID старой записи из find_patient_appointment' },
            type:         { type: 'string', enum: ['doctor', 'service'], description: 'Тип записи' },
            doctorId:     { type: 'number', description: 'ID врача (для doctor)' },
            serviceId:    { type: 'number', description: 'ID услуги (для service)' },
            clinicId:     { type: 'number', description: 'ID клиники из find_patient_appointment' },
            newStartTime: { type: 'string', description: 'Новое время записи ISO 8601, например "2026-03-27T09:30:00"' },
            comment:      { type: 'string', description: 'Имя пациента или комментарий' },
          },
          required: ['oldId', 'type', 'clinicId', 'newStartTime'],
        },
      },
      {
        name: 'cancel_appointment',
        description:
          'Отменяет запись пациента. Вызывай ТОЛЬКО после того как пациент подтвердил отмену. ' +
          'ID берётся из результата find_patient_appointment.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'number', description: 'ID записи из результата find_patient_appointment' },
            type: { type: 'string', enum: ['doctor', 'service'], description: 'Тип записи' },
          },
          required: ['id', 'type'],
        },
      },
      {
        name: 'get_patient_appointments',
        description:
          'Возвращает предстоящие записи текущего пациента к врачам и на процедуры, отсортированные по времени. ' +
          'ОБЯЗАТЕЛЬНО вызывай этот инструмент когда пациент говорит: "покажи мои записи", "мои записи", ' +
          '"когда я записан", "есть ли у меня запись", "ближайшая запись", "покажи расписание" и любые похожие запросы. ' +
          'Передай limit=1 ТОЛЬКО если пациент явно просит ближайшую запись.',
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: 'Максимальное число записей (1 — только ближайшая). Не передавай для показа всех.' },
          },
          required: [],
        },
      },
      {
        name: 'book_appointment',
        description:
          'Записывает пациента к врачу или на услугу. ' +
          'СТОП — НЕ вызывай этот инструмент пока пациент не произнёс явное слово-подтверждение: "да", "подтверждаю", "записывайте", "конечно". ' +
          'Выбор врача ("Нестерова", "запишите к Касумову") — НЕ является подтверждением. ' +
          'После выбора врача и времени ОБЯЗАТЕЛЬНО выведи сводку (врач, дата, время, клиника) и задай вопрос "Подтверждаете запись?" — затем жди ответа. ' +
          'Имя пациента спрашивать не нужно — он идентифицирован автоматически.',
        parameters: {
          type: 'object',
          properties: {
            doctorId: { type: 'number', description: 'ID врача (обязателен для записи к врачу; возьми из find_doctors или find_available_at_time)' },
            serviceId: { type: 'number', description: 'ID услуги (обязателен для записи на услугу; возьми из find_services)' },
            clinicId: { type: 'number', description: 'ID клиники (обязателен; возьми из find_doctors, find_services или find_available_at_time)' },
            startTime: { type: 'string', description: 'Дата и время начала, ISO 8601, например "2026-03-25T10:00:00" (обязателен)' },
            comment: { type: 'string', description: 'Дополнительный комментарий (необязательно)' },
          },
          required: ['clinicId', 'startTime'],
        },
      },
      {
        name: 'get_doctor_consultation_services',
        description:
          'Возвращает список услуг приёма и консультаций для конкретного врача в клинике. ' +
          'Вызывай когда: (1) пациент спрашивает цену приёма у врача; ' +
          '(2) после выбора слота к врачу — чтобы уточнить тип приёма (первичный/повторный) и показать цену в сводке. ' +
          'Результат содержит id, name, price, priceFrom, clinicId, clinicName. ' +
          'Если результат пустой — цена для данного врача не определена.',
        parameters: {
          type: 'object',
          properties: {
            doctorId: { type: 'number', description: 'ID врача из find_doctors или find_doctors_and_slots' },
            clinicId: { type: 'number', description: 'ID клиники (необязательно)' },
          },
          required: ['doctorId'],
        },
      },
      {
        name: 'create_operator_request',
        description:
          'Создаёт заявку для оператора (администратора клиники) для обратной связи. ' +
          'Используй когда услуга требует направления врача (self_booking: false), направление есть, ' +
          'но процедура НЕ выполняется на приёме (at_doctor_visit: false). ' +
          'Для авторизованного пациента — вызывай сразу (данные есть в системе). ' +
          'Для гостя — сначала спроси ФИО, телефон, дату рождения, затем вызывай с этими данными. ' +
          'После вызова скажи пациенту: «Ваша заявка принята. Администратор свяжется с вами в ближайшее время.»',
        parameters: {
          type: 'object',
          properties: {
            clinicId:        { type: 'number', description: 'ID клиники' },
            serviceId:       { type: 'number', description: 'ID услуги из find_services' },
            patientName:     { type: 'string', description: 'ФИО пациента (для гостей)' },
            patientPhone:    { type: 'string', description: 'Телефон пациента (для гостей)' },
            patientBirthday: { type: 'string', description: 'Дата рождения пациента YYYY-MM-DD (для гостей)' },
            notes:           { type: 'string', description: 'Дополнительная информация (например, есть ли направление)' },
          },
          required: [],
        },
      },
    ];
  }

  // ── Tool execution (local DB switch) ──────────────────────────────────────

  async executeTool(
    name: string,
    args: Record<string, any>,
    clientId?: number,
    sessionId?: string,
    clinicNetId?: number,
  ): Promise<unknown> {
    switch (name) {
      case 'get_clinics':
        return this.getClinics(clinicNetId);
      case 'find_doctors':
        return this.findDoctors(args.speciality, args.clinicId, clinicNetId);
      case 'find_services':
        return this.findServices(args.query, args.clinicId, clinicNetId);
      case 'get_available_slots': {
        const slotArgs = { ...args };
        let resolvedTarget: string | undefined = slotArgs.targetDate;
        if (slotArgs.dayOfWeek) {
          const resolved = nearestWeekdayDate(slotArgs.dayOfWeek, slotArgs.nextWeek ? 1 : 0);
          if (resolved) resolvedTarget = resolved;
        } else if (resolvedTarget && !/^\d{4}-\d{2}-\d{2}$/.test(resolvedTarget)) {
          const resolved = resolveRelativeDate(resolvedTarget);
          if (resolved) resolvedTarget = toDateStr(resolved);
        }
        return this.getAvailableSlots({
          doctorId: slotArgs.doctorId,
          serviceId: slotArgs.serviceId,
          clinicId: slotArgs.clinicId,
          mode: slotArgs.mode,
          targetDate: resolvedTarget,
        });
      }
      case 'find_available_at_time':
        return this.findAvailableAtTime({
          speciality: args.speciality,
          date: args.date,
          time: args.time,
          clinicId: args.clinicId,
          clinicNetId,
        });
      case 'find_doctors_and_slots': {
        const dsArgs = { ...args };
        if (dsArgs.dayOfWeek) {
          const resolved = nearestWeekdayDate(dsArgs.dayOfWeek, dsArgs.nextWeek ? 1 : 0);
          if (resolved) dsArgs.date = resolved;
        }
        const validTime = /^\d{1,2}:\d{2}$/.test(dsArgs.time ?? '') ? dsArgs.time : undefined;
        const isVagueWeekQuery = dsArgs.date && !dsArgs.dayOfWeek && !/^\d{4}-\d{2}-\d{2}$/.test(dsArgs.date ?? '');
        const effectiveMode = dsArgs.mode ?? (isVagueWeekQuery ? 'nearest' : undefined);
        return this.findDoctorsAndSlots({
          speciality: dsArgs.speciality,
          clinicId: dsArgs.clinicId,
          clinicName: dsArgs.clinicName,
          date: dsArgs.date,
          time: validTime,
          mode: effectiveMode,
          clinicNetId,
        });
      }
      case 'get_patient_appointments': {
        if (!clientId) return { error: 'Пациент не идентифицирован. Функция доступна только авторизованным пользователям.' };
        return this.getPatientAppointments(clientId, args.limit);
      }
      case 'find_patient_appointment': {
        if (!clientId) return { error: 'Пациент не идентифицирован. Функция доступна только авторизованным пользователям.' };
        const apptArgs = { ...args };
        if (apptArgs.dayOfMonth && !apptArgs.date) {
          const resolved = nearestDayOfMonth(Number(apptArgs.dayOfMonth));
          if (resolved) apptArgs.date = resolved;
        }
        if (apptArgs.dayOfWeek && !apptArgs.date) {
          const resolved = nearestWeekdayDate(apptArgs.dayOfWeek);
          if (resolved) apptArgs.date = resolved;
        }
        if (apptArgs.timeExpression && !apptArgs.time) {
          const resolved = parseTimeExpression(apptArgs.timeExpression);
          if (resolved) apptArgs.time = resolved;
        }
        return this.findPatientAppointment(clientId, apptArgs);
      }
      case 'reschedule_appointment': {
        if (!clientId) return { error: 'Пациент не идентифицирован.' };
        return this.rescheduleAppointment({ ...(args as any), patientId: clientId });
      }
      case 'cancel_appointment': {
        if (!clientId) return { error: 'Пациент не идентифицирован.' };
        return this.cancelAppointment(args.id, args.type);
      }
      case 'book_appointment': {
        const bookArgs = { ...args } as Parameters<LocalDbService['bookAppointment']>[0];
        if (!bookArgs.patientId && clientId) {
          bookArgs.patientId = clientId;
        }
        return this.bookAppointment(bookArgs);
      }
      case 'get_doctor_consultation_services':
        return this.findDoctorConsultationServices(args.doctorId, args.clinicId, clinicNetId);
      case 'create_operator_request':
        return this.createOperatorRequest({
          clinicId: args.clinicId,
          serviceId: args.serviceId,
          patientId: clientId,
          patientName: args.patientName,
          patientPhone: args.patientPhone,
          patientBirthday: args.patientBirthday,
          notes: args.notes,
          sessionId,
        });
      default:
        return { error: `Unknown tool: ${name}` };
    }
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const RU_MONTHS = ['января','февраля','марта','апреля','мая','июня','июля','августа','сентября','октября','ноября','декабря'];

function formatRuDateTime(date: Date): string {
  const d = date.getDate();
  const mon = RU_MONTHS[date.getMonth()];
  const y = date.getFullYear();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${d} ${mon} ${y} в ${hh}:${mm}`;
}

function parseTimeExpression(expr: string): string | null {
  const clean = expr.trim().toLowerCase();
  const match = clean.match(/^(\d{1,2})(?::(\d{2}))?\s*(утра|дня|вечера|ночи|часов|час)?$/);
  if (!match) return null;

  let h = parseInt(match[1]);
  const m = parseInt(match[2] ?? '0');
  const period = match[3] ?? '';

  if (period === 'утра') {
    if (h === 12) h = 0;
  } else if (period === 'дня' || period === 'вечера') {
    if (h !== 12) h += 12;
  } else if (period === 'ночи') {
    if (h === 12) h = 0;
  }

  if (h > 23 || m > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function nearestDayOfMonth(day: number): string | null {
  if (day < 1 || day > 31) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const candidate = new Date(today.getFullYear(), today.getMonth(), day);
  if (candidate < today) {
    candidate.setMonth(candidate.getMonth() + 1);
  }
  return toDateStr(candidate);
}

function nearestWeekdayDate(dayName: string, weekOffset = 0): string | null {
  // Принимаем любую морфологическую форму (падежи, числа), приводим к канонической.
  const canonical = normalizeDayWord(dayName);
  if (!canonical || canonical === 'сегодня' || canonical === 'завтра' || canonical === 'послезавтра') return null;
  // Единый helper в shared/date-utils — корректно обрабатывает weekOffset
  // (без двойного сдвига, когда ближайший день уже в следующей неделе).
  return nextWeekdayDate(canonical, weekOffset);
}

function toTimeStr(date: Date): string {
  return date.toTimeString().slice(0, 5);
}

function toMinutes(t: string): number {
  const [h, m] = t.slice(0, 5).split(':').map(Number);
  return h * 60 + m;
}

function generateSlots(
  date: Date,
  startTime: string,
  endTime: string,
  durationMins: number,
  breakStart?: string | null,
  breakEnd?: string | null,
): Date[] {
  const slots: Date[] = [];
  const startM = toMinutes(startTime);
  const endM = toMinutes(endTime);
  const bsM = breakStart ? toMinutes(breakStart) : null;
  const beM = breakEnd ? toMinutes(breakEnd) : null;

  for (let m = startM; m + durationMins <= endM; m += durationMins) {
    if (bsM !== null && beM !== null && m < beM && m + durationMins > bsM) continue;
    const slot = new Date(date);
    slot.setHours(Math.floor(m / 60), m % 60, 0, 0);
    slots.push(slot);
  }
  return slots;
}

function resolveRelativeDate(expr: string): Date | null {
  const s = expr.trim().toLowerCase();
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (s === 'сегодня') return today;
  if (s === 'завтра') { const d = new Date(today); d.setDate(d.getDate() + 1); return d; }
  if (s === 'послезавтра') { const d = new Date(today); d.setDate(d.getDate() + 2); return d; }

  // "следующая неделя" без конкретного дня → ближайший понедельник.
  const dayInText = findDayWord(s);
  const isNextWeek = /следующ/iu.test(s);
  if (isNextWeek && !dayInText) {
    const resolved = nearestWeekdayDate('понедельник', 0);
    if (resolved) {
      const [y, m, d] = resolved.split('-').map(Number);
      return new Date(y, m - 1, d);
    }
  }

  if (dayInText) {
    const resolved = nearestWeekdayDate(dayInText, isNextWeek ? 1 : 0);
    if (resolved) {
      const [y, m, d] = resolved.split('-').map(Number);
      return new Date(y, m - 1, d);
    }
  }
  return null;
}

/** Медицинские сокращения в поиске услуг -> основы полных названий. */
const SERVICE_ABBREVIATIONS: Record<string, string[]> = {
  узи: ['ультразвук'],
  мрт: ['магнитно-резонанс'],
  кт: ['компьютерн'],
};

/** Грубая основа слова для поиска: у слов от 6 букв отбрасываем окончание (до 3 букв, основа не короче 5). */
function wordStem(word: string): string {
  return word.length >= 6 ? word.slice(0, Math.max(5, word.length - 3)) : word;
}

function buildDateRange(mode: SlotMode, targetDate?: string): { from: Date; days: number } {
  let from: Date;
  if (targetDate) {
    const relative = resolveRelativeDate(targetDate);
    if (relative) {
      from = relative;
    } else {
      const parts = targetDate.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
      if (parts) {
        let y = parseInt(parts[1]);
        const m = parseInt(parts[2]);
        const d = parseInt(parts[3]);
        const currentYear = new Date().getFullYear();
        if (y < currentYear) y = currentYear;
        from = new Date(y, m - 1, d, 0, 0, 0, 0);
      } else {
        from = new Date();
        from.setHours(0, 0, 0, 0);
      }
    }
  } else {
    from = new Date();
    from.setHours(0, 0, 0, 0);
  }

  const days =
    mode === 'nearest' ? DEFAULT_SEARCH_DAYS :
    mode === 'day'     ? 1 :
    /* week */           7;

  return { from, days };
}
