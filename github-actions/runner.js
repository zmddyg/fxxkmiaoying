'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { createApi, makeAgent, JobError } = require('../function/miaoying');
const { assertActivity, buildSchedule, evaluateSlotRows, firstActiveOffset, runAttendance, statusOf } = require('../function/workflow');
const { notifyResult } = require('../function/notify');

const MINUTE = 60000;
const LEAD = 20 * MINUTE;
const GRACE = 15 * MINUTE;
const RETRY_DELAY_MS = 15000;
const MAX_RETRIES = 4;

const TERMINAL = new Set([
    'submitted', 'existing_submitted', 'activity_rules_changed', 'activity_closed',
    'activity_unavailable', 'reauthorization_required', 'account_mismatch',
    'multiple_records', 'previous_record_removed', 'receipt_does_not_match',
    'existing_multiple_records', 'existing_previous_record_removed',
    'window_closed_no_submission',
]);

function uniqueOccurrences(plan) {
    const { occurrences, activities } = buildSchedule(plan);
    const seen = new Set();
    const list = [];
    for (const slot of occurrences.values()) {
        if (!seen.has(slot.key)) {
            seen.add(slot.key);
            list.push(slot);
        }
    }
    return { list: list.sort((a, b) => a.opens - b.opens), activities };
}

function selectSlots(plan, at) {
    const { list } = uniqueOccurrences(plan);
    const matches = list.filter((slot) => slot.opens <= at + LEAD && slot.closes + GRACE > at);
    if (!matches.length) return [];
    const active = matches.filter((slot) => slot.closes > at);
    if (active.length) return active;
    // After closing, still reconcile recently ended slots within GRACE.
    return matches;
}

function selectSlot(plan, at) {
    return selectSlots(plan, at)[0];
}

async function runOneSlot(slot, { plan, api, photoBytes, now, wait, log }) {
    const openTarget = slot.opens + 5000;
    while (now() < openTarget && now() < slot.closes) {
        await wait(Math.min(openTarget - now(), 30000));
    }

    const baseOffset = firstActiveOffset(plan, slot);
    let lastResult = { status: 'unknown', activity: slot.activity, day: slot.day, slot: slot.slot };

    for (let attempt = 0; attempt < MAX_RETRIES && now() < slot.closes + GRACE; attempt++) {
        const started = performance.now();
        const budget = {
            ms(maximum = Infinity) {
                const remaining = Math.floor(Math.min(maximum, started + 15000 - performance.now()));
                if (remaining < 75) throw new JobError('time_budget_exhausted');
                return remaining;
            },
        };
        const timings = {};
        let status;
        try {
            const offset = attempt === 0 ? baseOffset : baseOffset + attempt;
            status = await runAttendance(slot, offset, {
                plan,
                api,
                budget,
                now,
                wait,
                timings,
                photoBytes,
                inFlight: new Map(),
            });
        } catch (error) {
            status = statusOf(error);
        }
        lastResult = {
            status,
            activity: slot.activity,
            day: slot.day,
            slot: slot.slot,
            ...(slot.targetCount > 1 ? { target_count: slot.targetCount } : {}),
            attempt: attempt + 1,
            ...timings,
            total_ms: Math.round(performance.now() - started),
        };
        log(JSON.stringify(lastResult));
        if (TERMINAL.has(status)) return lastResult;
        if (now() >= slot.closes) return lastResult;
        if (attempt + 1 < MAX_RETRIES) {
            await wait(Math.min(RETRY_DELAY_MS, Math.max(1, slot.closes + GRACE - now())));
        }
    }
    return lastResult;
}

async function runJob({ plan, api, apiFor, photoBytes, now = Date.now, wait = sleep, log = console.log }) {
    const slots = selectSlots(plan, now());
    if (!slots.length) {
        log(JSON.stringify({ status: 'no_matching_window' }));
        return { status: 'no_matching_window', results: [] };
    }
    const resolveApi = apiFor || (() => api);
    const results = [];
    for (const slot of slots) {
        const res = await runOneSlot(slot, { plan, api: resolveApi(slot), photoBytes, now, wait, log });
        results.push(res);
    }
    if (results.length === 1) return results[0];
    const ok = results.every((r) => ['submitted', 'existing_submitted'].includes(r.status));
    return {
        status: ok ? 'submitted' : (results.find((r) => !['submitted', 'existing_submitted'].includes(r.status))?.status || 'failed'),
        results,
    };
}

async function main() {
    const rawPlan = (process.env.MIAOYING_PLAN || '').trim();
    if (!rawPlan) {
        console.log(JSON.stringify({ status: 'plan_secret_missing' }));
        process.exitCode = 1;
        return;
    }
    const plan = JSON.parse(Buffer.from(rawPlan, 'base64').toString('utf8'));
    const token = process.env.MIAOYING_SESSION_TOKEN;
    const photo = readFileSync(join(__dirname, '../function/black.jpg'));
    const agent = makeAgent();
    const apiCache = new Map();
    const apiFor = (slot) => {
        if (!apiCache.has(slot.activity)) {
            apiCache.set(slot.activity, createApi(slot.activityConfig, token, agent, photo));
        }
        return apiCache.get(slot.activity);
    };

    try {
        if (process.env.MIAOYING_ENABLE_SUBMIT !== '1') {
            const { list, activities } = uniqueOccurrences(plan);
            const now = Date.now();
            const start = performance.now();
            const budget = {
                ms(maximum = Infinity) {
                    const remaining = Math.floor(Math.min(maximum, start + 12000 - performance.now()));
                    if (remaining < 75) throw new JobError('time_budget_exhausted');
                    return remaining;
                },
            };
            const checks = [];
            for (const key of Object.keys(activities)) {
                const items = list.filter((item) => item.activity === key);
                const slot = items.find((item) => item.closes > now) || items.at(-1);
                if (!slot) continue;
                const snapshot = await apiFor(slot).snapshot(slot, budget);
                assertActivity(slot.activityConfig, snapshot.activity, slot);
                checks.push({
                    activity: key,
                    day: slot.day,
                    slot: slot.slot,
                    target_count: slot.targetCount,
                    receipt: evaluateSlotRows(slot, slot.photoField, snapshot.rows).status,
                });
            }
            if (!checks.length) throw new JobError('no_matching_window');
            console.log(JSON.stringify({
                status: 'probe_ok',
                ...(checks.length === 1 ? checks[0] : { activities: checks }),
                total_ms: Math.round(performance.now() - start),
            }));
            return;
        }
        const result = await runJob({ plan, apiFor, photoBytes: photo.length });
        const list = Array.isArray(result.results) ? result.results : [result];
        for (const item of list) {
            await notifyResult(item);
        }
        if (!['submitted', 'existing_submitted', 'no_matching_window'].includes(result.status)) {
            process.exitCode = 1;
        }
    } finally {
        agent.destroy();
    }
}

if (require.main === module) {
    main().catch(async (error) => {
        const result = { status: statusOf(error) };
        console.log(JSON.stringify(result));
        await notifyResult(result);
        process.exitCode = 1;
    });
}

module.exports = { runJob, selectSlot, selectSlots };
