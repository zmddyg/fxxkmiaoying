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

function resolveActivities(plan) {
    if (plan.activities && typeof plan.activities === 'object' && !Array.isArray(plan.activities)) {
        return plan.activities;
    }
    return {
        default: {
            activitySelection: plan.activitySelection,
            activityRules: plan.activityRules,
            payload: plan.payload,
            photoIndex: plan.photoIndex,
            photoInfoIndex: plan.photoInfoIndex,
        },
    };
}

function buildSchedule(plan) {
    const activities = resolveActivities(plan);
    const defaultKey = Object.keys(activities)[0];
    const times = new Map();
    const occurrences = new Map();

    for (const slot of plan.occurrences) {
        if (!matchPhoto.test(slot.photo) || slot.opens % MINUTE !== 0 || slot.closes <= slot.opens) {
            throw new Error('invalid occurrence in plan');
        }
        const activityKey = slot.activity || defaultKey;
        const activity = activities[activityKey];
        if (!activity) throw new Error(`unknown activity "${activityKey}" in plan`);

        const formVal = activity.payload.formVal.map((field, index) => (
            index === activity.photoIndex ? { ...field, value: slot.photo } : field
        ));
        const infoVal = activity.payload.infoVal.map((value, index) => (
            index === activity.photoInfoIndex ? slot.photo : value
        ));
        const input = { ...activity.payload, formVal, infoVal, submitDayStr: slot.day, submitDayIndex: slot.slot };
        if (slot.location) input.locationInfo = slot.location;
        const targetCount = Number.isInteger(slot.targetCount) && slot.targetCount >= 1 ? slot.targetCount : 1;
        const photoField = activity.payload.formVal[activity.photoIndex]?.id;
        const id = slot.activity
            ? `${activityKey}:${slot.day}/${slot.slot}#${targetCount}`
            : `${slot.day}/${slot.slot}`;

        const prepared = {
            ...slot,
            id,
            activity: activityKey,
            activityConfig: activity,
            photoField,
            targetCount,
            input,
        };
        occurrences.set(id, prepared);
        if (!occurrences.has(`${slot.day}/${slot.slot}`)) {
            occurrences.set(`${slot.day}/${slot.slot}`, prepared);
        }

        const offsets = Array.isArray(slot.offsetMinutes) ? slot.offsetMinutes : plan.offsetMinutes;
        for (const offset of offsets) {
            const minute = slot.opens / MINUTE + offset;
            let bucket = times.get(minute);
            if (!bucket) {
                bucket = [];
                times.set(minute, bucket);
            }
            if (bucket.some((entry) => entry.slot.key === prepared.key)) {
                throw new Error('overlapping scheduled triggers for same occurrence');
            }
            bucket.push({ slot: prepared, offset });
        }
    }
    return { times, occurrences, activities };
}

function assertActivity(activityConfig, config, slot) {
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
        const formVal = Array.isArray(activityConfig?.payload?.formVal) ? activityConfig.payload.formVal : [];
        const provided = new Map(formVal.map((field) => [field.id, field]));
        const photoFieldId = formVal[activityConfig.photoIndex]?.id;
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

function recordStatus(rows, targetCount = 1) {
    if (rows.length === 0) return 'no_record';
    const active = rows.filter((r) => r.isRemove !== true);
    if (active.length === 0) return 'previous_record_removed';
    if (active.length > targetCount) return 'multiple_records';
    if (active.length < targetCount) return 'no_record';
    return active.every((r) => r.isPassSecurity === true) ? 'submitted' : 'record_persisted_review_unconfirmed';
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

function evaluateSlotRows(slot, photoField, rows) {
    const targetCount = slot.targetCount || 1;
    if (!rows.length) return { done: false, status: 'no_record' };
    const active = rows.filter((row) => row.isRemove !== true);
    const matched = active.find((row) => hasMatchingEvidence(slot, photoField, row));
    if (matched) {
        return {
            done: true,
            status: matched.isPassSecurity === true ? 'submitted' : 'record_persisted_review_unconfirmed',
        };
    }
    if (active.length === 0 && targetCount === 1) {
        return { done: true, status: 'previous_record_removed' };
    }
    if (active.length > targetCount) {
        return { done: true, status: 'multiple_records' };
    }
    if (active.length >= targetCount) {
        return {
            done: true,
            status: active.every((row) => row.isPassSecurity === true)
                ? 'existing_submitted'
                : 'existing_record_persisted_review_unconfirmed',
        };
    }
    return { done: false, status: 'no_record' };
}

function firstActiveOffset(plan, slot) {
    const offsets = Array.isArray(slot?.offsetMinutes) ? slot.offsetMinutes : (plan.offsetMinutes || []);
    const active = offsets.filter((value) => Number.isFinite(value) && value >= 0);
    return active.length ? Math.min(...active) : 0;
}

async function verifyReceipt(slot, photoField, { api, budget, wait }, { submitted, submitFailed }) {
    const delays = submitFailed ? [700, 1500] : [0, 700, 1500];
    const targetCount = slot.targetCount || 1;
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
        const active = rows.filter((row) => row.isRemove !== true);
        if (!active.length) {
            if (rows.length && targetCount === 1) return 'previous_record_removed';
            continue;
        }
        const matched = active.find((row) => hasMatchingEvidence(slot, photoField, row));
        if (matched) {
            if (matched.isPassSecurity === true) return 'submitted';
            lastStatus = 'record_persisted_review_unconfirmed';
            continue;
        }
        if (active.length > targetCount) return 'multiple_records';
        if (targetCount === 1) return 'receipt_does_not_match';
    }
    return lastStatus;
}

async function executeAttendance(slot, offset, job) {
    const { plan, api, budget, now = Date.now, wait = sleep, timings = {} } = job;
    const activityConfig = slot.activityConfig || plan;
    const photoField = slot.photoField || activityConfig.payload.formVal[activityConfig.photoIndex]?.id;

    if (now() < slot.opens) return 'before_class_window';
    if (now() >= slot.closes) {
        const rows = await api.records(slot, budget);
        const check = evaluateSlotRows(slot, photoField, rows);
        return check.done ? check.status : 'window_closed_no_submission';
    }

    // Retry offsets run a single lightweight receipt check first; if already satisfied, exit in ~150ms.
    if (offset > firstActiveOffset(plan, slot)) {
        const rows = await api.records(slot, budget);
        const check = evaluateSlotRows(slot, photoField, rows);
        if (check.done) return check.status;
    }

    const preflightStarted = performance.now();
    const [snapshot, signing] = await Promise.all([api.snapshot(slot, budget), api.sign(budget)]);
    timings.preflight_ms = Math.round(performance.now() - preflightStarted);

    const preCheck = evaluateSlotRows(slot, photoField, snapshot.rows);
    if (preCheck.done) return preCheck.status;

    assertActivity(activityConfig, snapshot.activity, slot);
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
    evaluateSlotRows,
    firstActiveOffset,
    hasMatchingEvidence,
    recordStatus,
    resolveActivities,
    runAttendance,
    statusOf,
};
