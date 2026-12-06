'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const plan = require('./plan.json');
const { JobError, createApi, makeAgent } = require('./miaoying');
const { MINUTE, assertActivity, buildSchedule, evaluateSlotRows, runAttendance, statusOf } = require('./workflow');
const { notifyResult } = require('./notify');

const { times, occurrences, activities } = buildSchedule(plan);
const photo = readFileSync(join(__dirname, 'black.jpg'));
let agent;

function tasksAt(value) {
    if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return [];
    const at = Date.parse(value);
    if (!Number.isFinite(at)) return [];
    const bucket = times.get(Math.floor(at / MINUTE));
    return bucket ? bucket.map((task) => ({ ...task, at })) : [];
}

function makeBudget(start) {
    const configured = Number(process.env.MIAOYING_BUDGET_MS);
    const totalMs = Number.isFinite(configured) && configured >= 1000 ? configured : 13500;
    const limit = start + totalMs;
    return {
        ms(maximum = Infinity) {
            const ms = Math.floor(Math.min(maximum, limit - performance.now()));
            if (ms < 75) throw new JobError('time_budget_exhausted');
            return ms;
        },
    };
}

function describe(task, status) {
    return {
        status,
        activity: task.slot.activity,
        day: task.slot.day,
        slot: task.slot.slot,
        ...(task.slot.targetCount > 1 ? { target_count: task.slot.targetCount } : {}),
        offset_minutes: task.offset,
    };
}

function apiFor(activityConfig) {
    agent ??= makeAgent();
    return createApi(activityConfig, process.env.MIAOYING_SESSION_TOKEN, agent, photo);
}

function timedCalls(target, bucket) {
    return Object.fromEntries(Object.entries(target).map(([key, action]) => [key, async (...args) => {
        const started = performance.now();
        try {
            return await action(...args);
        } finally {
            (bucket[key] ??= []).push(Math.round(performance.now() - started));
        }
    }]));
}

function uniqueSlots() {
    const seen = new Set();
    const list = [];
    for (const slot of occurrences.values()) {
        if (!seen.has(slot.key)) {
            seen.add(slot.key);
            list.push(slot);
        }
    }
    return list.sort((a, b) => a.opens - b.opens);
}

async function probe(event, budget, started) {
    const ordered = uniqueSlots();
    const now = Date.now();
    if (event.day && event.slot !== undefined) {
        const slot = ordered.find((item) => item.day === event.day && item.slot === event.slot
            && (!event.activity || item.activity === event.activity));
        if (!slot) return { status: 'probe_slot_not_found' };
        const { activity, rows } = await apiFor(slot.activityConfig).snapshot(slot, budget);
        assertActivity(slot.activityConfig, activity, slot);
        return {
            status: 'probe_ok',
            activity: slot.activity,
            day: slot.day,
            slot: slot.slot,
            receipt: evaluateSlotRows(slot, slot.photoField, rows).status,
            total_ms: Math.round(performance.now() - started),
        };
    }

    const checks = [];
    for (const key of Object.keys(activities)) {
        const list = ordered.filter((item) => item.activity === key);
        const slot = list.find((item) => item.closes > now) || list.at(-1);
        if (!slot) continue;
        const { activity, rows } = await apiFor(slot.activityConfig).snapshot(slot, budget);
        assertActivity(slot.activityConfig, activity, slot);
        checks.push({
            activity: key,
            day: slot.day,
            slot: slot.slot,
            target_count: slot.targetCount,
            receipt: evaluateSlotRows(slot, slot.photoField, rows).status,
        });
    }
    if (!checks.length) return { status: 'probe_slot_not_found' };
    return {
        status: 'probe_ok',
        ...(checks.length === 1 ? checks[0] : { activities: checks }),
        total_ms: Math.round(performance.now() - started),
    };
}

exports.main = async (event = {}) => {
    const started = performance.now();
    const budget = makeBudget(started);
    try {
        if (event.mode === 'probe') return await probe(event, budget, started);
        if (event.mode === 'preview') {
            const matched = tasksAt(event.at);
            if (!matched.length) return { status: 'no_scheduled_class' };
            return matched.length === 1
                ? describe(matched[0], 'matched_schedule')
                : { status: 'matched_schedule', tasks: matched.map((t) => describe(t, 'matched_schedule')) };
        }
        if (event.Type !== 'Timer') return { status: 'expected_timer_event' };
        const matched = tasksAt(event.Time);
        if (!matched.length) {
            return {
                status: 'no_scheduled_class',
                ...(event.TriggerName === 'class_clock_check' && typeof event.Time === 'string'
                    ? { scheduled_at: event.Time, trigger: event.TriggerName } : {}),
            };
        }
        const now = Date.now();
        const results = [];
        for (const task of matched) {
            if (now < task.at - 10000 || now > task.at + 300000) {
                results.push(describe(task, 'timer_outside_expected_time'));
                continue;
            }
            if (process.env.MIAOYING_ENABLE_SUBMIT !== '1') {
                const res = describe(task, 'timer_observed');
                console.log(JSON.stringify(res));
                results.push(res);
                continue;
            }
            const timings = {};
            const job = {
                plan,
                api: apiFor(task.slot.activityConfig),
                budget,
                now: Date.now,
                timings,
                photoBytes: photo.length,
            };
            if (plan.traceStages === true) {
                job.api = timedCalls(job.api, timings.miaoying_ms = {});
            }
            let status;
            try {
                status = await runAttendance(task.slot, task.offset, job);
            } catch (error) {
                status = statusOf(error);
            }
            const res = { ...describe(task, status), ...timings, total_ms: Math.round(performance.now() - started) };
            console.log(JSON.stringify(res));
            await notifyResult(res);
            results.push(res);
        }
        return results.length === 1 ? results[0] : { status: results.every((r) => ['submitted', 'existing_submitted', 'timer_observed'].includes(r.status)) ? 'submitted' : 'partial_or_failed', results };
    } catch (error) {
        const result = { status: statusOf(error), total_ms: Math.round(performance.now() - started) };
        console.log(JSON.stringify(result));
        await notifyResult(result);
        return result;
    }
};
