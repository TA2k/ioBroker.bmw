"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.BMW_QUOTA_COOLDOWN_MS = exports.API_QUOTA_LIMIT = void 0;
exports.updateQuotaStates = updateQuotaStates;
exports.checkQuota = checkQuota;
exports.makeCarDataApiRequest = makeCarDataApiRequest;
const errors_1 = require("./errors");
exports.API_QUOTA_LIMIT = 50;
exports.BMW_QUOTA_COOLDOWN_MS = 60 * 60 * 1000;
function updateQuotaStates(adapter) {
    const now = Date.now();
    if (!adapter.apiCalls) {
        adapter.apiCalls = [];
    }
    const originalLength = adapter.apiCalls.length;
    adapter.apiCalls = adapter.apiCalls.filter(time => now - time < 24 * 60 * 60 * 1000);
    if (adapter.apiCalls.length !== originalLength) {
        void adapter.setState('info.apiCallsHistory', JSON.stringify(adapter.apiCalls), true);
    }
    const used = adapter.apiCalls.length;
    const remaining = exports.API_QUOTA_LIMIT - used;
    return { used, remaining };
}
function checkQuota(adapter) {
    const { used, remaining } = adapter.updateQuotaStates();
    if (remaining > 0) {
        adapter.apiCalls.push(Date.now());
        if (adapter.apiCalls.length > exports.API_QUOTA_LIMIT) {
            adapter.apiCalls = adapter.apiCalls.slice(-exports.API_QUOTA_LIMIT);
        }
        void adapter.setState('info.apiCallsHistory', JSON.stringify(adapter.apiCalls), true);
        return true;
    }
    adapter.log.warn(`API quota for api data exhausted: ${used}/${exports.API_QUOTA_LIMIT} calls used in last 24h. Stream data still working.`);
    return false;
}
async function makeCarDataApiRequest(adapter, requestConfig, operationName = 'API request') {
    const now = Date.now();
    if (adapter.carDataQuotaBlockedUntil > now) {
        const remainingMinutes = Math.max(1, Math.ceil((adapter.carDataQuotaBlockedUntil - now) / 60000));
        adapter.log.debug(`Skipping ${operationName}: BMW reported CU-429; retry allowed in about ${remainingMinutes} minute(s)`);
        const blockedError = Object.assign(new Error('BMW CarData quota exhausted (CU-429)'), {
            code: 'BMW_CU_429_COOLDOWN',
        });
        throw blockedError;
    }
    try {
        const { remaining } = adapter.updateQuotaStates();
        const quotaAvailable = remaining > 0;
        if (!quotaAvailable) {
            adapter.log.warn(`API quota exhausted for ${operationName} - continuing anyway`);
        }
        const response = await adapter.requestClient(requestConfig);
        adapter.checkQuota();
        if (quotaAvailable) {
            adapter.log.debug(`✓ ${operationName} completed successfully`);
        }
        else {
            adapter.log.debug(`✓ ${operationName} completed successfully (over quota)`);
        }
        return response;
    }
    catch (caught) {
        const error = (0, errors_1.asRequestError)(caught);
        if (error.response) {
            adapter.checkQuota();
        }
        const responseData = error.response?.data;
        if (responseData?.exveErrorId === 'CU-429') {
            adapter.carDataQuotaBlockedUntil = Date.now() + exports.BMW_QUOTA_COOLDOWN_MS;
            await adapter.setStateAsync('info.carDataQuotaBlockedUntil', new Date(adapter.carDataQuotaBlockedUntil).toISOString(), true);
            adapter.log.warn('BMW CarData reported CU-429. Further REST requests are paused for one hour; MQTT streaming continues.');
        }
        adapter.log.error(`${operationName} failed: ${error.message}`);
        if (error.response) {
            adapter.log.error(`Response status: ${error.response.status}`);
            adapter.log.error(`Response data: ${JSON.stringify(error.response.data)}`);
        }
        throw error;
    }
}
//# sourceMappingURL=cardataApi.js.map