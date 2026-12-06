'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runJob, selectSlot } = require('./runner');
const { JobError } = require('../function/miaoying');
const fixture = require('../tests/plan.example.json');

test('selects the current or upcoming window within 15 min lead / grace', () => {
    const slot = fixture.occurrences[0];
    assert.equal(selectSlot(fixture, slot.opens - 16 * 60000), undefined);
    assert.equal(selectSlot(fixture, slot.opens - 15 * 60000).day, slot.day);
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
                rows = [{ _id: 'receipt', isPassSecurity: true, formVal: slot.input.formVal, createdAt: clock }];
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
            rows = [{ _id: 'receipt', isPassSecurity: true, formVal: slot.input.formVal, createdAt: clock }];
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
