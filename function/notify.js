'use strict';

const https = require('node:https');
const http = require('node:http');

const SUCCESS_STATUSES = new Set(['submitted', 'existing_submitted']);

function buildPayload(url, title, body, details) {
    const host = url.hostname.toLowerCase();
    if (host.includes('open.feishu.cn') || host.includes('open.larksuite.com')) {
        return { msg_type: 'text', content: { text: `${title}\n${body}` } };
    }
    if (host.includes('oapi.dingtalk.com') || host.includes('qyapi.weixin.qq.com')) {
        return { msgtype: 'text', text: { content: `${title}\n${body}` } };
    }
    if (host.includes('sctapi.ftqq.com') || host.includes('sc.ftqq.com')) {
        return { title, desp: body };
    }
    if (host.includes('pushplus.plus')) {
        return { title, content: body };
    }
    if (host.includes('api.day.app')) {
        return { title, body, group: 'fxxkmiaoying' };
    }
    return { title, body, ...details };
}

function sendWebhook(webhookUrl, payload, timeoutMs = 2500) {
    return new Promise((resolve) => {
        let parsed;
        try {
            parsed = new URL(webhookUrl);
        } catch (_) {
            resolve(false);
            return;
        }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            resolve(false);
            return;
        }
        const transport = parsed.protocol === 'https:' ? https : http;
        const data = Buffer.from(JSON.stringify(payload), 'utf8');
        const request = transport.request(parsed, {
            method: 'POST',
            timeout: timeoutMs,
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': data.length,
            },
        }, (response) => {
            response.resume();
            response.on('end', () => resolve(response.statusCode >= 200 && response.statusCode < 300));
        });
        request.on('timeout', () => {
            request.destroy();
            resolve(false);
        });
        request.on('error', () => resolve(false));
        request.end(data);
    });
}

async function notifyResult(result, { webhook = process.env.MIAOYING_NOTIFY_WEBHOOK, notifyOnSuccess = process.env.MIAOYING_NOTIFY_ON_SUCCESS === '1', sender = sendWebhook } = {}) {
    if (!webhook || !result || !result.status) return false;
    const ok = SUCCESS_STATUSES.has(result.status);
    if (ok && !notifyOnSuccess) return false;
    if (result.status === 'no_scheduled_class' || result.status === 'timer_observed' || result.status === 'no_matching_window') {
        return false;
    }
    const label = [result.day, result.slot !== undefined ? `时段${result.slot}` : null].filter(Boolean).join(' ');
    const title = ok ? `秒应签到成功${label ? ' · ' + label : ''}` : `秒应签到异常 · ${result.status}`;
    const body = [
        label ? `场次: ${label}` : null,
        `状态: ${result.status}`,
        result.total_ms !== undefined ? `耗时: ${result.total_ms}ms` : null,
    ].filter(Boolean).join('\n');
    let parsed;
    try {
        parsed = new URL(webhook);
    } catch (_) {
        return false;
    }
    return sender(webhook, buildPayload(parsed, title, body, result));
}

module.exports = { buildPayload, notifyResult, sendWebhook };
