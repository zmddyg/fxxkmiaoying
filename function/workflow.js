'use strict';

const { setTimeout: sleep } = require('node:timers/promises');
const { JobError } = require('./miaoying');

const MINUTE = 60000;
const matchPhoto = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}\.jpg$/;
const BLOCKING_RULES = [
    'needWifi', 'needPay', 'needSignature', 'needExamMode',
    'needCheckMode', 'needImages', 'needAudio', 'needVideo',
];
const defaultInFlight = new Map();

function statusOf(error) {
    return error instanceof JobError ? error.status : 'internal_error';
}

function buildSchedule(plan) {
    const times = new Map();
    const occurrences = new Map();
    for (const slot of plan.occurrences) {
        if (!matchPhoto.test(slot.photo) || slot.opens % MINUTE !== 0 || slot.closes <= slot.opens) {
            throw new Error('invalid occurrence in plan');
        }
        const formVal = plan.payload.formVal.map((field, index) => (
            index === plan.photoIndex ? { ...field, value: slot.photo } : field
        ));
        const infoVal = plan.payload.infoVal.map((value, index) => (
            index === plan.photoInfoIndex ? slot.photo : value
        ));
        const input = { ...plan.payload, formVal, infoVal, submitDayStr: slot.day, submitDayIndex: slot.slot };
        if (slot.location) input.locationInfo = slot.location;
        const prepared = { ...slot, input };
        occurrences.set(slot.day + '/' + slot.slot, prepared);
        for (const offset of plan.offsetMinutes) {
            const minute = slot.opens / MINUTE + offset;
            if (times.has(minute)) throw new Error('overlapping scheduled triggers');
            times.set(minute, { slot: prepared, offset });
        }
    }
    return { times, occurrences };
}

function assertActivity(plan, config, slot) {
    if (!config || typeof config !== 'object') throw new JobError('activity_unavailable');
    if (config.isRemove !== false || (config.isClosed !== false && config.isClosed !== null && config.isClosed !== undefined)) {
        throw new JobError('activity_closed');
    }
    if (BLOCKING_RULES.some((key) => config[key] === true) || config.mustReadNotice?.enabled === true) {
        throw new JobError('activity_rules_changed');
    }
    const requiresLocation = config.needLocation === true || config.needSubmitLocation === true
        || (Array.isArray(config.locations) && config.locations.length > 0);
    if (requiresLocation && !slot?.location) {
        throw new JobError('activity_rules_changed');
    }
    if (Array.isArray(config.infoForms)) {
        const active = config.infoForms.filter((field) => field && field.isRemove !== true);
        const byId = new Map(active.map((field) => [field.id, field]));
        const formVal = Array.isArray(plan?.payload?.formVal) ? plan.payload.formVal : [];
        const provided = new Map(formVal.map((field) => [field.id, field]));
        const photoFieldId = formVal[plan.photoIndex]?.id;
        if (photoFieldId) {
            const livePhoto = byId.get(photoFieldId);
            if (!livePhoto || String(livePhoto.type) !== '4') throw new JobError('activity_rules_changed');
        }
        for (const field of active) {
            if (field.required !== true) continue;
            const entry = provided.get(field.id);
            if (!entry) throw new JobError('activity_rules_changed');
            if (field.id !== photoFieldId && (typeof entry.value !== 'string' || !entry.value.trim())) {
                throw new JobError('activity_rules_changed');
            }
        }
    }
}

function recordStatus(rows) {
    if (rows.length === 0) return 'no_record';
    if (rows.length > 1) return 'multiple_records';
    if (rows[0].isRemove === true) return 'previous_record_removed';
    return rows[0].isPassSecurity === true ? 'submitted' : 'record_persisted_review_unconfirmed';
}

function hasMatchingEvidence(slot, photoField, row) {
    if (!Array.isArray(row?.formVal) || !row.formVal.some((value) => value?.id === photoField
        && typeof value.value === 'string' && value.value.split(',').includes(slot.photo))) {
        return false;
    }
    if (!slot.location) return true;
    const { longtitude, lattitude } = row.locationInfo || {};
    return Number.isFinite(longtitude) && Number.isFinite(lattitude)
        && Math.abs(longtitude - slot.location.longtitude) < 0.00000005
        && Math.abs(lattitude - slot.location.lattitude) < 0.00000005;
}

function firstActiveOffset(plan) {
    const active = (plan.offsetMinutes || []).filter((value) => Number.isFinite(value) && value >= 0);
    return active.length ? Math.min(...active) : 0;
}

async function verifyReceipt(slot, photoField, { api, budget, wait }, { submitted, submitFailed }) {
    const delays = submitFailed ? [700, 1500] : [0, 700, 1500];
    let lastStatus = submitted ? 'submission_acknowledged_waiting_for_receipt' : 'submission_outcome_unknown';
    for (let i = 0; i < delays.length; i++) {
        const delay = delays[i];
        if (delay > 0) {
            let remaining;
            try {
                remaining = budget.ms();
            } catch (_) {
                break;
            }
            if (remaining <= delay + 500) break;
            await wait(delay);
        }
        let rows;
        try {
            rows = await api.records(slot, budget);
        } catch (error) {
            if (error instanceof JobError && error.status === 'reauthorization_required') throw error;
            continue;
        }
        const status = recordStatus(rows);
        if (status === 'no_record') continue;
        if (status === 'multiple_records' || status === 'previous_record_removed') return status;
        if (!hasMatchingEvidence(slot, photoField, rows[0])) return 'receipt_does_not_match';
        if (status === 'submitted') return 'submitted';
        lastStatus = status;
    }
    return lastStatus;
}

async function executeAttendance(slot, offset, job) {
    const { plan, api, budget, now = Date.now, wait = sleep, timings = {} } = job;
    const photoField = plan.payload.formVal[plan.photoIndex]?.id;

    if (now() < slot.opens) return 'before_class_window';
    if (now() >= slot.closes) {
        const rows = await api.records(slot, budget);
        if (!rows.length) return 'window_closed_no_submission';
        const status = recordStatus(rows);
        if (status === 'submitted' && hasMatchingEvidence(slot, photoField, rows[0])) return 'submitted';
        return status === 'submitted' ? 'existing_submitted' : status;
    }

    // Retry offsets run a single lightweight receipt check first; if already checked in, exit in ~150ms.
    if (offset > firstActiveOffset(plan)) {
        const rows = await api.records(slot, budget);
        if (rows.length) {
            const status = recordStatus(rows);
            if (status === 'submitted') {
                return hasMatchingEvidence(slot, photoField, rows[0]) ? 'submitted' : 'existing_submitted';
            }
            return status;
        }
    }

    const preflightStarted = performance.now();
    const [snapshot, signing] = await Promise.all([api.snapshot(slot, budget), api.sign(budget)]);
    timings.preflight_ms = Math.round(performance.now() - preflightStarted);

    if (snapshot.rows.length) {
        const status = recordStatus(snapshot.rows);
        if (status === 'submitted' && hasMatchingEvidence(slot, photoField, snapshot.rows[0])) return 'submitted';
        return 'existing_' + status;
    }

    assertActivity(plan, snapshot.activity, slot);
    if (now() < slot.opens || now() >= slot.closes) return 'outside_class_window';

    const mediaStarted = performance.now();
    await api.upload(slot, signing, budget);
    await api.register(slot, budget);
    timings.media_ms = Math.round(performance.now() - mediaStarted);

    if (now() < slot.opens || now() >= slot.closes) return 'outside_class_window';

    const submitStarted = performance.now();
    let submitted = null;
    let submitFailed = false;
    try {
        submitted = await api.submit(slot, budget);
    } catch (error) {
        if (error instanceof JobError && (error.status === 'reauthorization_required' || error.status === 'account_mismatch')) {
            throw error;
        }
        submitFailed = true;
    } finally {
        timings.submit_ms = Math.round(performance.now() - submitStarted);
    }

    const verifyStarted = performance.now();
    try {
        return await verifyReceipt(slot, photoField, { api, budget, wait }, { submitted, submitFailed });
    } finally {
        timings.verify_ms = Math.round(performance.now() - verifyStarted);
    }
}

function runAttendance(slot, offset, job) {
    const inFlight = job.inFlight ?? defaultInFlight;
    const active = inFlight.get(slot.key);
    if (active) return active;
    const promise = executeAttendance(slot, offset, job).finally(() => {
        if (inFlight.get(slot.key) === promise) inFlight.delete(slot.key);
    });
    inFlight.set(slot.key, promise);
    return promise;
}

module.exports = {
    MINUTE,
    assertActivity,
    buildSchedule,
    firstActiveOffset,
    hasMatchingEvidence,
    recordStatus,
    runAttendance,
    statusOf,
};
