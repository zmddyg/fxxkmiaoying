'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { JobError, retryTransient } = require('./function/miaoying');
const { MINUTE, assertActivity, buildSchedule, runAttendance } = require('./function/workflow');
const { buildPayload, notifyResult } = require('./function/notify');
const plan = require('./tests/plan.example.json');

const { times, occurrences } = buildSchedule(plan);
const slot = occurrences.get('2026-11-16/1');
const photoField = plan.payload.formVal[plan.photoIndex].id;

function simulation(customPlan = plan, customSlot = slot) {
    const time = { now: customSlot.opens + MINUTE };
    const state = { records: [], writes: [], calls: [] };
    const activityConfig = customSlot.activityConfig || customPlan;
    const pField = customSlot.photoField || activityConfig.payload.formVal[activityConfig.photoIndex].id;
    const config = {
        ...activityConfig.activityRules,
        isClosed: null,
        isRemove: false,
        publishResult: false,
        infoForms: [{ id: pField, type: '4', required: true, isRemove: false }],
    };
    const api = {
        async snapshot() {
            state.calls.push('snapshot');
            return { activity: structuredClone(config), rows: structuredClone(state.records) };
        },
        async sign() {
            state.calls.push('sign');
            return { expires: customSlot.closes, maxSize: 30, policy: 'policy', signature: 'signature', OSSAccessKeyId: 'key' };
        },
        async upload(item) {
            state.calls.push('upload');
            state.writes.push(['upload', item.photo]);
        },
        async register(item) {
            state.calls.push('register');
            state.writes.push(['register', item.photo]);
        },
        async submit(item) {
            state.calls.push('submit');
            await nextTurn();
            state.writes.push(['submit', item.photo]);
            state.records.push({
                _id: 'receipt-' + state.records.length,
                formVal: item.input.formVal,
                isPassSecurity: true,
                isRemove: false,
                createdAt: time.now,
            });
            return { id: 'receipt-' + state.records.length, approved: true };
        },
        async records() {
            state.calls.push('records');
            return structuredClone(state.records);
        },
    };
    const job = {
        plan: customPlan,
        api,
        timings: {},
        budget: { ms: (maximum = 13500) => Math.min(maximum, 13500) },
        now: () => time.now,
        wait: async () => {},
        photoBytes: 285,
        inFlight: new Map(),
    };
    return { time, state, config, job };
}

test('calendar compiles the actual date, slot, unique photo, and 3 in-window triggers', () => {
    assert.equal(times.get(slot.opens / MINUTE + 1)[0].slot.photo, slot.photo);
    assert.equal(times.get(slot.opens / MINUTE + 5)[0].offset, 5);
    assert.equal(times.get(slot.opens / MINUTE + 9)[0].offset, 9);
    assert.equal(slot.input.submitDayStr, slot.day);
    assert.equal(slot.input.submitDayIndex, slot.slot);
    assert.equal(slot.input.formVal[plan.photoIndex].value, slot.photo);
    assert.equal(slot.input.infoVal[plan.photoInfoIndex], slot.photo);
    assert.equal(new Set([...occurrences.values()].map((s) => s.photo)).size, occurrences.size);
});

test('single-shot invocation completes upload, register, submit, and receipt verification with zero DB', async () => {
    const { state, job } = simulation();
    assert.equal(await runAttendance(slot, 1, job), 'submitted');
    assert.deepEqual(state.writes, [
        ['upload', slot.photo],
        ['register', slot.photo],
        ['submit', slot.photo],
    ]);
    state.calls.length = 0;
    assert.equal(await runAttendance(slot, 5, job), 'submitted');
    assert.deepEqual(state.calls, ['records']);
    assert.equal(state.writes.length, 3);
});

test('multi-checkin activity (e.g. evening study check-in #1 and check-out #2) handles targetCount=1 and targetCount=2 without duplicates', async () => {
    const multiPlan = {
        version: 2,
        activities: {
            self_study: {
                activitySelection: 'tongji(_id: $activity) { _id }',
                activityRules: { needLocation: false, needSubmitLocation: false, locations: [] },
                payload: {
                    tongjiId: 'study-id',
                    userId: 'user-1',
                    formVal: [{ id: 'study-photo', value: '' }],
                    infoVal: [''],
                },
                photoIndex: 0,
                photoInfoIndex: 0,
            },
        },
        offsetMinutes: [1, 5, 9],
        occurrences: [
            {
                activity: 'self_study',
                day: '2026-12-06',
                slot: 0,
                targetCount: 1,
                opens: Date.parse('2026-12-06T18:30:00+08:00'),
                closes: Date.parse('2026-12-06T19:00:00+08:00'),
                key: 'study-1',
                photo: 'study-1.jpg',
            },
            {
                activity: 'self_study',
                day: '2026-12-06',
                slot: 0,
                targetCount: 2,
                opens: Date.parse('2026-12-06T20:25:00+08:00'),
                closes: Date.parse('2026-12-06T21:00:00+08:00'),
                key: 'study-2',
                photo: 'study-2.jpg',
            },
        ],
    };
    const { occurrences: occs } = buildSchedule(multiPlan);
    const s1 = occs.get('self_study:2026-12-06/0#1');
    const s2 = occs.get('self_study:2026-12-06/0#2');
    const { time, state, job } = simulation(multiPlan, s1);

    // 18:31 -> check-in #1 submits once.
    assert.equal(await runAttendance(s1, 1, job), 'submitted');
    assert.equal(state.records.length, 1);
    // 18:35 backup -> fast-paths without duplicate.
    assert.equal(await runAttendance(s1, 5, job), 'submitted');
    assert.equal(state.records.length, 1);

    // 20:26 -> sees 1 existing record (< targetCount 2), submits check-out #2.
    time.now = s2.opens + MINUTE;
    assert.equal(await runAttendance(s2, 1, job), 'submitted');
    assert.equal(state.records.length, 2);
    // 20:30 backup -> fast-paths without 3rd submit.
    assert.equal(await runAttendance(s2, 5, job), 'submitted');
    assert.equal(state.records.length, 2);

    // Even if #1 was missed (0 records), #2 submits strictly once and its backup does NOT double-submit.
    state.records.length = 0;
    state.writes.length = 0;
    assert.equal(await runAttendance(s2, 1, job), 'submitted');
    assert.equal(state.records.length, 1);
    assert.equal(await runAttendance(s2, 5, job), 'submitted');
    assert.equal(state.records.length, 1);
});

test('retry trigger automatically recovers if primary trigger never ran or failed pre-submit', async () => {
    const { time, state, job } = simulation();
    time.now = slot.opens + 5 * MINUTE;
    assert.equal(await runAttendance(slot, 5, job), 'submitted');
    assert.deepEqual(state.writes.map(([op]) => op), ['upload', 'register', 'submit']);
});

test('in-process single-flight deduplicates concurrent duplicate timer deliveries', async () => {
    const { state, job } = simulation();
    const outcomes = await Promise.all(Array.from({ length: 20 }, () => runAttendance(slot, 1, job)));
    assert.ok(outcomes.every((status) => status === 'submitted'));
    assert.deepEqual(state.writes.filter(([op]) => op === 'submit'), [['submit', slot.photo]]);
});

test('uncertain submit error reconciles via inline readback and never double-submits', async () => {
    const { time, state, job } = simulation();
    let polls = 0;
    job.api.submit = async (item) => {
        state.writes.push(['submit', item.photo]);
        state.records.push({ _id: 'receipt', formVal: item.input.formVal, isPassSecurity: false, isRemove: false, createdAt: time.now });
        throw new JobError('createBaomingByInput_unavailable', { retryable: true });
    };
    job.api.records = async () => {
        polls++;
        if (polls >= 2) state.records[0].isPassSecurity = true;
        return structuredClone(state.records);
    };
    assert.equal(await runAttendance(slot, 1, job), 'submitted');
    assert.deepEqual(state.writes.filter(([op]) => op === 'submit'), [['submit', slot.photo]]);
    time.now = slot.opens + 5 * MINUTE;
    assert.equal(await runAttendance(slot, 5, job), 'submitted');
    assert.deepEqual(state.writes.filter(([op]) => op === 'submit'), [['submit', slot.photo]]);
});

test('semantic activity validation tolerates cosmetic edits but blocks breaking rule changes', async () => {
    const { config, state, job } = simulation();
    config.title = '光电2604课堂签到打卡（已延期）';
    config.repeatEndDate = 1800000000000;
    config.allowBuka = true;
    config.infoForms.push({ id: 'note', type: '0', required: false, isRemove: false });
    assert.doesNotThrow(() => assertActivity(plan, config, slot));

    assert.throws(() => assertActivity(plan, { ...config, needLocation: true }, slot), { status: 'activity_rules_changed' });
    assert.throws(() => assertActivity(plan, { ...config, needWifi: true }, slot), { status: 'activity_rules_changed' });
    assert.throws(() => assertActivity(plan, {
        ...config,
        infoForms: [...config.infoForms, { id: 'seat', type: '0', required: true, isRemove: false }],
    }, slot), { status: 'activity_rules_changed' });
    assert.throws(() => assertActivity(plan, { ...config, isClosed: true }, slot), { status: 'activity_closed' });

    state.records.push({ _id: 'manual', isPassSecurity: true, isRemove: false, formVal: [{ id: photoField, value: 'manual.jpg' }] });
    assert.equal(await runAttendance(slot, 1, job), 'existing_submitted');
    assert.deepEqual(state.writes, []);
});

test('transient network helper retries retryable errors and fails fast on auth errors', async () => {
    let calls = 0;
    const budget = { ms: () => 5000 };
    const result = await retryTransient(async () => {
        calls++;
        if (calls < 3) throw new JobError('signer_unavailable', { retryable: true });
        return 'ok';
    }, budget, { attempts: 3, baseDelayMs: 1, wait: async () => {} });
    assert.equal(result, 'ok');
    assert.equal(calls, 3);

    let authCalls = 0;
    await assert.rejects(() => retryTransient(async () => {
        authCalls++;
        throw new JobError('reauthorization_required');
    }, budget, { attempts: 3, baseDelayMs: 1, wait: async () => {} }), { status: 'reauthorization_required' });
    assert.equal(authCalls, 1);
});

test('window boundaries reject early calls and verify records after closing', async () => {
    const { time, state, job } = simulation();
    time.now = slot.opens - MINUTE;
    assert.equal(await runAttendance(slot, 1, job), 'before_class_window');
    time.now = slot.closes;
    assert.equal(await runAttendance(slot, 9, job), 'window_closed_no_submission');
    assert.deepEqual(state.writes, []);
});

test('optional webhook notifies on failure and respects notifyOnSuccess flag', async () => {
    const sent = [];
    const sender = async (url, payload) => {
        sent.push({ url, payload });
        return true;
    };
    const feishu = 'https://open.feishu.cn/open-apis/bot/v2/hook/test';
    assert.equal(await notifyResult({ status: 'submitted', day: '2026-12-06', slot: 4 }, { webhook: feishu, notifyOnSuccess: false, sender }), false);
    assert.equal(await notifyResult({ status: 'reauthorization_required', day: '2026-12-06', slot: 4 }, { webhook: feishu, notifyOnSuccess: false, sender }), true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].payload.msg_type, 'text');
    assert.match(sent[0].payload.content.text, /reauthorization_required/);

    const barkPayload = buildPayload(new URL('https://api.day.app/key'), 'title', 'body', {});
    assert.equal(barkPayload.group, 'fxxkmiaoying');
});
