'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const plan = require('./plan.json');
const { JobError, createApi, makeAgent } = require('./miaoying');
const { MINUTE, assertActivity, buildSchedule, recordStatus, runAttendance, statusOf } = require('./workflow');
const { notifyResult } = require('./notify');

const { times, occurrences } = buildSchedule(plan);
const photo = readFileSync(join(__dirname, 'black.jpg'));
let agent;

function taskAt(value) {
    if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
    const at = Date.parse(value);
    if (!Number.isFinite(at)) return null;
    const task = times.get(Math.floor(at / MINUTE));
    return task ? { ...task, at } : null;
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
    return { status, day: task.slot.day, slot: task.slot.slot, offset_minutes: task.offset };
}

function apiForSession() {
    agent ??= makeAgent();
    return createApi(plan, process.env.MIAOYING_SESSION_TOKEN, agent, photo);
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

function pickProbeSlot(event, now = Date.now()) {
    if (event.day && event.slot !== undefined) {
        return occurrences.get(event.day + '/' + event.slot) || null;
    }
    const ordered = [...occurrences.values()].sort((a, b) => a.opens - b.opens);
    return ordered.find((item) => item.closes > now) || ordered.at(-1) || null;
}

async function probe(event, budget, started) {
    const slot = pickProbeSlot(event);
    if (!slot) return { status: 'probe_slot_not_found' };
    const api = apiForSession();
    const { activity, rows } = await api.snapshot(slot, budget);
    assertActivity(plan, activity, slot);
    return {
        status: 'probe_ok',
        day: slot.day,
        slot: slot.slot,
        receipt: recordStatus(rows),
        total_ms: Math.round(performance.now() - started),
    };
}

exports.main = async (event = {}) => {
    const started = performance.now();
    const budget = makeBudget(started);
    try {
        if (event.mode === 'probe') return await probe(event, budget, started);
        if (event.mode === 'preview') {
            const task = taskAt(event.at);
            return task ? describe(task, 'matched_schedule') : { status: 'no_scheduled_class' };
        }
        if (event.Type !== 'Timer') return { status: 'expected_timer_event' };
        const task = taskAt(event.Time);
        if (!task) {
            return {
                status: 'no_scheduled_class',
                ...(event.TriggerName === 'class_clock_check' && typeof event.Time === 'string'
                    ? { scheduled_at: event.Time, trigger: event.TriggerName } : {}),
            };
        }
        const now = Date.now();
        if (now < task.at - 10000 || now > task.at + 300000) {
            return describe(task, 'timer_outside_expected_time');
        }
        if (process.env.MIAOYING_ENABLE_SUBMIT !== '1') {
            const result = describe(task, 'timer_observed');
            console.log(JSON.stringify(result));
            return result;
        }

        const timings = {};
        const job = { plan, api: apiForSession(), budget, now: Date.now, timings, photoBytes: photo.length };
        if (plan.traceStages === true) {
            job.api = timedCalls(job.api, timings.miaoying_ms = {});
        }
        let status;
        try {
            status = await runAttendance(task.slot, task.offset, job);
        } catch (error) {
            status = statusOf(error);
        }
        const result = { ...describe(task, status), ...timings, total_ms: Math.round(performance.now() - started) };
        console.log(JSON.stringify(result));
        await notifyResult(result);
        return result;
    } catch (error) {
        const result = { status: statusOf(error), total_ms: Math.round(performance.now() - started) };
        console.log(JSON.stringify(result));
        await notifyResult(result);
        return result;
    }
};
