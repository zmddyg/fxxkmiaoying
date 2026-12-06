'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runJob, selectSlot, selectSlots } = require('./runner');
const { JobError } = require('../function/miaoying');
const fixture = require('../tests/plan.example.json');

test('selects the current or upcoming window within 20 min lead / 15 min grace', () => {
    const slot = fixture.occurrences[0];
    assert.equal(selectSlot(fixture, slot.opens - 21 * 60000), undefined);
    assert.equal(selectSlot(fixture, slot.opens - 20 * 60000).day, slot.day);
    assert.equal(selectSlot(fixture, slot.opens + 1000).day, slot.day);
    assert.equal(selectSlot(fixture, slot.closes + 14 * 60000).day, slot.day);
    assert.equal(selectSlot(fixture, slot.closes + 15 * 60000), undefined);
});

test('waits until window open and submits once with zero DB dependency', async () => {
    for (const startOffset of [-120000, 60000]) {
        const plan = structuredClone(fixture);
        const item = plan.occurrences[0];
        let clock = item.opens + startOffset;
        let rows = [];
        let submissions = 0;
        const api = {
            async snapshot() {
                return { activity: { ...plan.activityRules, isRemove: false, isClosed: null }, rows: structuredClone(rows) };
            },
            async sign() { return { expires: item.closes, maxSize: 30, policy: 'p', signature: 's', OSSAccessKeyId: 'k' }; },
            async upload() {},
            async register() {},
            async submit(slot) {
                submissions++;
                rows = [{ _id: 'receipt', isPassSecurity: true, isRemove: false, formVal: slot.input.formVal, createdAt: clock }];
                return { id: 'receipt', approved: true };
            },
            async records() { return structuredClone(rows); },
        };
        const result = await runJob({
            plan,
            api,
            photoBytes: 285,
            now: () => clock,
            wait: async (ms) => { clock += ms; },
            log: () => {},
        });
        assert.equal(result.status, 'submitted');
        assert.equal(submissions, 1);
    }
});

test('handles overlapping classroom (18:20) and evening self-study (18:30) back-to-back in a single job', async () => {
    const combinedPlan = {
        version: 2,
        activities: {
            class: {
                activitySelection: 'tongji(_id: $activity) { _id }',
                activityRules: { needLocation: false, needSubmitLocation: false, locations: [] },
                payload: { tongjiId: 'class-id', userId: 'u1', formVal: [{ id: 'p-class', value: '' }], infoVal: [''] },
                photoIndex: 0,
                photoInfoIndex: 0,
            },
            self_study: {
                activitySelection: 'tongji(_id: $activity) { _id }',
                activityRules: { needLocation: false, needSubmitLocation: false, locations: [] },
                payload: { tongjiId: 'study-id', userId: 'u1', formVal: [{ id: 'p-study', value: '' }], infoVal: [''] },
                photoIndex: 0,
                photoInfoIndex: 0,
            },
        },
        offsetMinutes: [1, 5, 9],
        occurrences: [
            {
                activity: 'class',
                day: '2026-12-06',
                slot: 4,
                targetCount: 1,
                opens: Date.parse('2026-12-06T18:20:00+08:00'),
                closes: Date.parse('2026-12-06T18:40:00+08:00'),
                key: 'k-class',
                photo: 'class.jpg',
            },
            {
                activity: 'self_study',
                day: '2026-12-06',
                slot: 0,
                targetCount: 1,
                opens: Date.parse('2026-12-06T18:30:00+08:00'),
                closes: Date.parse('2026-12-06T19:00:00+08:00'),
                key: 'k-study',
                photo: 'study.jpg',
            },
        ],
    };

    let clock = Date.parse('2026-12-06T18:15:00+08:00');
    assert.equal(selectSlots(combinedPlan, clock).length, 2);

    const rowsByActivity = { class: [], self_study: [] };
    const submitted = [];
    const apiFor = (slot) => ({
        async snapshot() {
            return { activity: { needLocation: false, needSubmitLocation: false, locations: [], isRemove: false, isClosed: null }, rows: structuredClone(rowsByActivity[slot.activity]) };
        },
        async sign() { return { expires: slot.closes, maxSize: 30, policy: 'p', signature: 's', OSSAccessKeyId: 'k' }; },
        async upload() {},
        async register() {},
        async submit(s) {
            submitted.push(s.activity);
            rowsByActivity[s.activity].push({ _id: 'r-' + s.activity, isPassSecurity: true, isRemove: false, formVal: s.input.formVal, createdAt: clock });
            return { id: 'r-' + s.activity, approved: true };
        },
        async records() { return structuredClone(rowsByActivity[slot.activity]); },
    });

    const result = await runJob({
        plan: combinedPlan,
        apiFor,
        photoBytes: 285,
        now: () => clock,
        wait: async (ms) => { clock += ms; },
        log: () => {},
    });
    assert.equal(result.status, 'submitted');
    assert.deepEqual(submitted, ['class', 'self_study']);
});

test('retries transient failure across attempts and reconciles without duplicate submit', async () => {
    const plan = structuredClone(fixture);
    const item = plan.occurrences[0];
    let clock = item.opens + 60000;
    let rows = [];
    let submissions = 0;
    let failFirst = true;
    const api = {
        async snapshot() {
            if (failFirst) {
                failFirst = false;
                throw new JobError('AttendanceSnapshot_unavailable', { retryable: true });
            }
            return { activity: { ...plan.activityRules, isRemove: false, isClosed: null }, rows: structuredClone(rows) };
        },
        async sign() { return { expires: item.closes, maxSize: 30, policy: 'p', signature: 's', OSSAccessKeyId: 'k' }; },
        async upload() {},
        async register() {},
        async submit(slot) {
            submissions++;
            rows = [{ _id: 'receipt', isPassSecurity: true, isRemove: false, formVal: slot.input.formVal, createdAt: clock }];
            return { id: 'receipt', approved: true };
        },
        async records() { return structuredClone(rows); },
    };
    const result = await runJob({
        plan,
        api,
        photoBytes: 285,
        now: () => clock,
        wait: async (ms) => { clock += ms; },
        log: () => {},
    });
    assert.equal(result.status, 'submitted');
    assert.equal(submissions, 1);
});
