"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.normalizeGoals = normalizeGoals;
exports.prettyQuery = prettyQuery;
exports.goalTitle = goalTitle;
const text_1 = require("../catalog/text");
const SUBJECT_KEYS = ['doctorName', 'speciality', 'serviceQuery', 'symptom'];
const DAY_KEYS = ['date', 'dayOfWeek', 'relativeDay', 'nextWeek', 'now'];
const SHARED_GROUPS = [DAY_KEYS, ['timeOfDay'], ['clinic'], ['child']];
function normalizeGoals(frame) {
    const root = (frame.entities ??= {});
    const next = frame.next ?? [];
    for (const n of next) {
        const e = (n.entities ??= {});
        for (const k of SUBJECT_KEYS) {
            if (root[k] && e[k] && (0, text_1.normalize)(root[k]) === (0, text_1.normalize)(e[k]))
                delete root[k];
        }
        if (!n.goal && SUBJECT_KEYS.some((k) => e[k]))
            n.goal = frame.goal ?? 'book';
        for (const group of SHARED_GROUPS) {
            if (group.some((k) => e[k] !== undefined))
                continue;
            for (const k of group)
                if (root[k] !== undefined)
                    e[k] = root[k];
        }
    }
}
function prettyQuery(q) {
    return q.replace(/(?<![а-яё])(узи|мрт|кт|экг|ээг|фгдс|лфк|оак|оам)(?![а-яё])/gi, (m) => m.toUpperCase());
}
function goalTitle(e) {
    if (e.doctorName && e.serviceQuery)
        return `${prettyQuery(e.serviceQuery)} — ${e.doctorName}`;
    if (e.doctorName)
        return e.doctorName;
    if (e.speciality)
        return e.speciality;
    if (e.serviceQuery)
        return prettyQuery(e.serviceQuery);
    if (e.symptom)
        return `приём по жалобе «${e.symptom}»`;
    return 'следующая запись';
}
//# sourceMappingURL=dialog-goals.js.map