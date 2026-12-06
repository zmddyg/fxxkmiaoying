'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { createApi, makeAgent, JobError } = require('../function/miaoying');
const { assertActivity, buildSchedule, firstActiveOffset, recordStatus, runAttendance, statusOf } = require('../function/workflow');
const { notifyResult } = require('../function/notify');

const MINUTE = 60000;
const LEAD = 15 * MINUTE;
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

function selectSlot(plan, at) {
    const { occurrences } = buildSchedule(plan);
    const matches = [...occurrences.values()]
        .filter((slot) => slot.opens <= at + LEAD && slot.closes + GRACE > at)
        .sort((a, b) => a.opens - b.opens);
    return matches.find((slot) => slot.closes > at) || matches.at(-1);
}

async function runJob({ plan, api, photoBytes, now = Date.now, wait = sleep, log = console.log }) {
    const slot = selectSlot(plan, now());
    if (!slot) {
        log(JSON.stringify({ status: 'no_matching_window' }));
        return { status: 'no_matching_window' };
    }

    // If triggered slightly before window open, wait until 5 seconds after opening.
    const openTarget = slot.opens + 5000;
    while (now() < openTarget && now() < slot.closes) {
        await wait(Math.min(openTarget - now(), 30000));
    }

    const baseOffset = firstActiveOffset(plan);
    let lastResult = { status: 'unknown', day: slot.day, slot: slot.slot };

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
            // First attempt uses primary offset; retries use a higher offset to fast-check records() first.
            const offset = attempt === 0 ? baseOffset : baseOffset + attempt;
            status = await runAttendance(slot, offset, { plan, api, budget, now, wait, timings, photoBytes, inFlight: new Map() });
        } catch (error) {
            status = statusOf(error);
        }
        lastResult = { status, day: slot.day, slot: slot.slot, attempt: attempt + 1, ...timings, total_ms: Math.round(performance.now() - started) };
        log(JSON.stringify(lastResult));
        if (TERMINAL.has(status)) return lastResult;
        if (now() >= slot.closes) return lastResult;
        if (attempt + 1 < MAX_RETRIES) {
            await wait(Math.min(RETRY_DELAY_MS, Math.max(1, slot.closes + GRACE - now())));
        }
    }
    return lastResult;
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
    try {
        const api = createApi(plan, token, agent, photo);
        if (process.env.MIAOYING_ENABLE_SUBMIT !== '1') {
            const slots = [...buildSchedule(plan).occurrences.values()].sort((a, b) => a.opens - b.opens);
            const slot = selectSlot(plan, Date.now()) || slots.find((item) => item.closes > Date.now()) || slots.at(-1);
            if (!slot) throw new JobError('no_matching_window');
            const start = performance.now();
            const budget = {
                ms(maximum = Infinity) {
                    const remaining = Math.floor(Math.min(maximum, start + 10000 - performance.now()));
                    if (remaining < 75) throw new JobError('time_budget_exhausted');
                    return remaining;
                },
            };
            const snapshot = await api.snapshot(slot, budget);
            assertActivity(plan, snapshot.activity, slot);
            console.log(JSON.stringify({
                status: 'probe_ok',
                day: slot.day,
                slot: slot.slot,
                receipt: recordStatus(snapshot.rows),
                total_ms: Math.round(performance.now() - start),
            }));
            return;
        }
        const result = await runJob({ plan, api, photoBytes: photo.length });
        await notifyResult(result);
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

module.exports = { runJob, selectSlot };
