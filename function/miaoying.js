'use strict';

const https = require('node:https');
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');

const GRAPHQL = 'https://www.aiphoto8.cn/api/graphql';
const SIGNER = 'https://miaoying.hui51.cn/api/file/getOssSign';
const STORAGE = 'https://hui51.oss-cn-beijing.aliyuncs.com/';
const SIGNING_FIELDS = ['policy', 'signature', 'OSSAccessKeyId'];
const RECORDS = 'baomingsWithCount(tongjiId: $activity, userId: $user, submitDayStr: $day, submitDayIndex: $slot, limit: "5") { total baomings { _id tongjiId createdBy isRemove isPassSecurity submitDayStr submitDayIndex createdAt formVal { id value } locationInfo { longtitude lattitude } } }';
const VARIABLES = '($activity: String, $user: String, $day: String, $slot: Int)';
const REGISTER = 'mutation createMediaFileByInput($input: createMediaFileInput!) { createMediaFileByInput(input: $input) { _id } }';
const SUBMIT = 'mutation createBaomingByInput($input: createBaomingInput!) { createBaomingByInput(input: $input) { _id isPassSecurity } }';

class JobError extends Error {
    constructor(status, { retryable = false } = {}) {
        super(status);
        this.status = status;
        this.retryable = retryable;
    }
}

function isRetryable(error) {
    return error instanceof JobError && error.retryable === true;
}

async function retryTransient(action, budget, { attempts = 3, baseDelayMs = 250, wait = sleep } = {}) {
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            return await action();
        } catch (error) {
            lastError = error;
            if (!isRetryable(error) || attempt === attempts) throw error;
            const delay = Math.min(baseDelayMs * attempt, 1000);
            if (budget.ms() <= delay + 400) throw error;
            await wait(delay);
        }
    }
    throw lastError;
}

function post(url, data, headers, limit, operation, agent, abort) {
    return new Promise((resolve, reject) => {
        const unavailable = () => reject(new JobError(operation + '_unavailable', { retryable: true }));
        const timeout = AbortSignal.timeout(limit);
        const signal = abort ? AbortSignal.any([timeout, abort]) : timeout;
        const request = https.request(url, {
            method: 'POST', agent, signal,
            headers: { ...headers, 'Content-Length': data.length },
        }, (response) => {
            const parts = [];
            let size = 0;
            response.on('data', (chunk) => {
                size += chunk.length;
                if (size > 524288) {
                    reject(new JobError(operation + '_response_too_large'));
                    response.destroy();
                    return;
                }
                parts.push(chunk);
            });
            response.on('error', unavailable);
            response.on('aborted', unavailable);
            response.on('end', () => resolve({
                status: response.statusCode,
                text: Buffer.concat(parts).toString('utf8'),
            }));
        });
        request.on('error', unavailable);
        request.end(data);
    });
}

function parse(response, operation) {
    if (response.status === 401) throw new JobError('reauthorization_required');
    if (response.status === 429 || response.status >= 500) {
        throw new JobError(operation + '_unavailable', { retryable: true });
    }
    if (response.status !== 200) throw new JobError(operation + '_rejected');
    try {
        const doc = JSON.parse(response.text);
        if (doc && typeof doc === 'object' && !Array.isArray(doc)) return doc;
    } catch (_) {
        // Ignore raw response body to avoid leaking account fields in logs.
    }
    throw new JobError(operation + '_invalid_response');
}

function authError(error) {
    return ['UNAUTHENTICATED', 'INVALID_TOKEN', 'TOKEN_EXPIRED'].includes(error?.extensions?.code)
        || /未登录|请(先|重新)登录|登录.{0,8}(过期|失效)|jwt expired|invalid token|unauthenticated/i.test(error?.message || '');
}

function multipart(boundary, textFields, photo) {
    const parts = Object.entries(textFields).map(([name, value]) => Buffer.from(
        '--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + value + '\r\n',
    ));
    if (photo) {
        parts.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="'
            + photo.name + '"\r\nContent-Type: image/jpeg\r\n\r\n'), photo.bytes, Buffer.from('\r\n'));
    }
    parts.push(Buffer.from('--' + boundary + '--\r\n'));
    return Buffer.concat(parts);
}

function validSigning(signing, bytes, at = Date.now()) {
    return Boolean(signing && Number.isFinite(signing.expires) && signing.expires > at + 5000
        && Number.isFinite(signing.maxSize) && bytes <= signing.maxSize * 1048576
        && SIGNING_FIELDS.every((field) => typeof signing[field] === 'string'
            && signing[field].length > 0 && signing[field].length < 16384 && !/[\r\n]/.test(signing[field])));
}

function validateRecords(snapshot, plan, slot) {
    const ledger = snapshot.baomingsWithCount;
    const rows = ledger?.baomings;
    if (!Number.isInteger(ledger?.total) || ledger.total < 0 || !Array.isArray(rows)
        || rows.length !== Math.min(5, ledger.total) || rows.some((r) => !r || typeof r._id !== 'string' || !r._id
            || r.tongjiId !== plan.payload.tongjiId || r.createdBy !== plan.payload.userId
            || r.submitDayStr !== slot.day || r.submitDayIndex !== slot.slot)) {
        throw new JobError('records_invalid_response');
    }
    return rows;
}

function makeAgent() {
    return new https.Agent({
        keepAlive: true,
        maxSockets: 4,
        maxFreeSockets: 2,
        timeout: 12000,
        proxyEnv: process.env,
    });
}

function createApi(plan, token, agent, photo, { wait = sleep } = {}) {
    if (typeof token !== 'string' || !token.trim() || /[\r\n]/.test(token)) {
        throw new JobError('session_token_missing');
    }
    const authorization = { Authorization: 'Bearer ' + token.trim(), Accept: 'application/json' };
    const snapshotQuery = 'query AttendanceSnapshot' + VARIABLES + ' { me { _id } ' + plan.activitySelection + ' ' + RECORDS + ' }';
    const recordsQuery = 'query AttendanceReceipt' + VARIABLES + ' { me { _id } ' + RECORDS + ' }';

    async function graphql(operation, query, variables, budget, abort) {
        const response = await post(
            GRAPHQL,
            Buffer.from(JSON.stringify({ operationName: operation, query, variables })),
            { ...authorization, 'Content-Type': 'application/json' },
            budget.ms(6000),
            operation,
            agent,
            abort,
        );
        const doc = parse(response, operation);
        if (Array.isArray(doc.errors) && doc.errors.length) {
            if (doc.errors.every(authError)) throw new JobError('reauthorization_required');
            throw new JobError(operation + '_rejected');
        }
        if (!doc.data || typeof doc.data !== 'object') throw new JobError(operation + '_invalid_response');
        return doc.data;
    }

    async function readOnce(slot, withActivity, budget, abort) {
        const variables = { activity: plan.payload.tongjiId, user: plan.payload.userId, day: slot.day, slot: slot.slot };
        const data = withActivity
            ? await graphql('AttendanceSnapshot', snapshotQuery, variables, budget, abort)
            : await graphql('AttendanceReceipt', recordsQuery, variables, budget, abort);
        if (!data.me?._id) throw new JobError('reauthorization_required');
        if (data.me._id !== variables.user) throw new JobError('account_mismatch');
        return { activity: data.tongji, rows: validateRecords(data, plan, slot) };
    }

    async function signOnce(budget) {
        const boundary = randomUUID();
        const response = await post(
            SIGNER,
            multipart(boundary, {}),
            { ...authorization, 'Content-Type': 'multipart/form-data; boundary=' + boundary },
            budget.ms(5000),
            'signer',
            agent,
        );
        const doc = parse(response, 'signer');
        if (doc.statusCode === 401) throw new JobError('reauthorization_required');
        const data = doc.data;
        if (doc.statusCode !== 200 || !data || ![STORAGE, STORAGE.slice(0, -1)].includes(data.uploadImageUrl)) {
            throw new JobError('upload_destination_unverified');
        }
        const signing = Object.fromEntries(SIGNING_FIELDS.map((field) => [field, data[field]]));
        try {
            signing.expires = Date.parse(JSON.parse(Buffer.from(signing.policy, 'base64').toString('utf8')).expiration);
        } catch (_) {
            throw new JobError('upload_policy_invalid');
        }
        signing.maxSize = data.maxSize;
        if (!validSigning(signing, photo.length)) throw new JobError('upload_policy_invalid');
        return signing;
    }

    async function uploadOnce(slot, signing, budget) {
        if (!validSigning(signing, photo.length)) throw new JobError('upload_policy_expired');
        const boundary = randomUUID();
        const fields = Object.fromEntries(SIGNING_FIELDS.map((field) => [field, signing[field]]));
        Object.assign(fields, { key: 'uploads/' + slot.photo, success_action_status: '200' });
        const response = await post(
            STORAGE,
            multipart(boundary, fields, { name: slot.photo, bytes: photo }),
            { 'Content-Type': 'multipart/form-data; boundary=' + boundary },
            budget.ms(6000),
            'storage',
            agent,
        );
        if (response.status === 429 || response.status >= 500) {
            throw new JobError('storage_unavailable', { retryable: true });
        }
        if (response.status !== 200) throw new JobError('storage_rejected');
    }

    async function registerOnce(slot, budget) {
        const result = await graphql('createMediaFileByInput', REGISTER, {
            input: {
                ossPath: 'uploads/' + slot.photo,
                bucket: 'hui51',
                fileSize: photo.length,
                entity: 'tongji',
                entityId: plan.payload.tongjiId,
            },
        }, budget);
        const id = result.createMediaFileByInput?._id;
        if (typeof id !== 'string' || !id) throw new JobError('media_registration_unconfirmed');
    }

    return {
        snapshot: (slot, budget, abort) => retryTransient(() => readOnce(slot, true, budget, abort), budget, { wait }),
        records: async (slot, budget) => (await retryTransient(() => readOnce(slot, false, budget), budget, { wait })).rows,
        sign: (budget) => retryTransient(() => signOnce(budget), budget, { wait }),
        upload: (slot, signing, budget) => retryTransient(() => uploadOnce(slot, signing, budget), budget, { wait }),
        register: (slot, budget) => retryTransient(() => registerOnce(slot, budget), budget, { wait }),
        async submit(slot, budget) {
            // Write call is strictly single-attempt; recovery always reads back records() first.
            const result = await graphql('createBaomingByInput', SUBMIT, { input: slot.input }, budget);
            const record = result.createBaomingByInput;
            if (!record || typeof record._id !== 'string' || !record._id) return null;
            return { id: record._id, approved: record.isPassSecurity === true };
        },
    };
}

module.exports = { JobError, createApi, isRetryable, makeAgent, retryTransient, validSigning };
