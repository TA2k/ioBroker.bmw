"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.login = login;
exports.refreshToken = refreshToken;
const crypto = __importStar(require("node:crypto"));
const qs = __importStar(require("qs"));
const errors_1 = require("./errors");
const logLevel_1 = require("./logLevel");
async function login(adapter) {
    if (!adapter.config.clientId) {
        adapter.log.error(`BMW CarData Client ID not configured! Please set up in adapter settings.`);
        return false;
    }
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    try {
        adapter.log.debug(`Starting BMW CarData device authorization flow`);
        adapter.log.debug(`Auth API Base: ${adapter.authApiBase}`);
        adapter.log.debug(`Client ID: ${adapter.config.clientId}`);
        adapter.log.debug(`Code Challenge: ${codeChallenge}`);
        const requestData = {
            client_id: adapter.config.clientId,
            response_type: 'device_code',
            scope: 'authenticate_user openid cardata:streaming:read cardata:api:read',
            code_challenge: codeChallenge,
            code_challenge_method: 'S256',
        };
        if ((0, logLevel_1.isDebugLogEnabled)(adapter.log)) {
            adapter.log.debug(`Device code request data: ${JSON.stringify(requestData)}`);
        }
        const deviceResponse = await adapter
            .requestClient({
            method: 'post',
            url: `${adapter.authApiBase}/device/code`,
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                Accept: 'application/json',
            },
            data: requestData,
        })
            .then(res => {
            if ((0, logLevel_1.isDebugLogEnabled)(adapter.log)) {
                adapter.log.debug(`Device code response: ${JSON.stringify(res.data)}`);
            }
            return res;
        })
            .catch((caught) => {
            const error = (0, errors_1.asRequestError)(caught);
            adapter.log.error(`Device code request failed: ${error.message}`);
            adapter.log.debug(`Error stack: ${error.stack}`);
            if (error.response) {
                adapter.log.error(`Response status: ${error.response.status}`);
                adapter.log.error(`Response headers: ${JSON.stringify(error.response.headers)}`);
                adapter.log.error(`Response data: ${JSON.stringify(error.response.data)}`);
                if (error.response.status === 400) {
                    adapter.log.error(`===================================================`);
                    adapter.log.error(`BMW CLIENT ID CONFIGURATION ERROR (400 Bad Request)`);
                    adapter.log.error(`===================================================`);
                    adapter.log.error(`This error usually means:`);
                    adapter.log.error(`1. CarData API access is not activated for your Client ID`);
                    adapter.log.error(`2. CarData Streaming is not enabled for your Client ID`);
                    adapter.log.error(`3. Your Client ID is invalid or has been revoked`);
                    adapter.log.error('');
                    adapter.log.error(`To fix this issue:`);
                    adapter.log.error(`1. Visit BMW ConnectedDrive portal: https://www.bmw.de/de-de/mybmw/vehicle-overview`);
                    adapter.log.error(`2. Go to CarData section`);
                    adapter.log.error(`3. Check if CarData API and CarData Streaming are both activated. Sometimes it needs 30s to save the selection!`);
                    adapter.log.error(`4. If not activated, enable both services`);
                    adapter.log.error(`5. If already activated, delete and recreate your Client ID`);
                    adapter.log.error(`6. Update the adapter configuration with the new Client ID`);
                    adapter.log.error(`===================================================`);
                }
            }
            if (error.request) {
                adapter.log.error(`Request details: ${JSON.stringify({
                    method: error.request.method,
                    url: error.request.url,
                    headers: error.request._headers,
                })}`);
            }
            return false;
        });
        if (!deviceResponse || typeof deviceResponse !== 'object') {
            return false;
        }
        const { user_code, device_code, verification_uri_complete, verification_uri, expires_in, interval } = deviceResponse.data;
        const verificationUrl = verification_uri_complete || verification_uri;
        adapter.log.debug(`Device code: ${device_code}, User code: ${user_code}, Expires in: ${expires_in}s, Interval: ${interval}s`);
        adapter.log.info('='.repeat(80));
        adapter.log.info(`BMW CARDATA AUTHORIZATION REQUIRED`);
        adapter.log.info('='.repeat(80));
        adapter.log.info(`1. Visit: ${verificationUrl}`);
        adapter.log.info(`2. Or visit: ${verification_uri} and enter code: ${user_code}`);
        adapter.log.info(`3. Login with your BMW account and authorize`);
        adapter.log.info(`4. Code expires in ${Math.floor(expires_in / 60)} minutes`);
        adapter.log.info(`The adapter will automatically continue after authorization`);
        adapter.log.info('='.repeat(80));
        const startTime = Date.now();
        adapter.log.debug(`Starting token polling, will timeout in ${expires_in}s`);
        while (Date.now() - startTime < expires_in * 1000) {
            adapter.log.debug(`Waiting ${interval}s before next token poll...`);
            await adapter.sleep(interval * 1000);
            try {
                const tokenRequestData = {
                    client_id: adapter.config.clientId,
                    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                    device_code: device_code,
                    code_verifier: codeVerifier,
                };
                if ((0, logLevel_1.isDebugLogEnabled)(adapter.log)) {
                    adapter.log.debug(`Token request data: ${JSON.stringify(tokenRequestData)}`);
                }
                const tokenResponse = await adapter.requestClient({
                    method: 'post',
                    url: `${adapter.authApiBase}/token`,
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    data: qs.stringify(tokenRequestData),
                });
                adapter.session = tokenResponse.data;
                const shorten = (value) => typeof value === 'string' && value.length > 12 ? `${value.slice(0, 8)}...${value.slice(-4)} (len ${value.length})` : String(value || 'MISSING');
                adapter.log.debug(`Token (evcc-comparable): scope=${adapter.session.scope || 'MISSING'} token_type=${adapter.session.token_type || 'MISSING'} expires_in=${adapter.session.expires_in || 'MISSING'} gcid=${adapter.session.gcid || 'MISSING'} id_token=${shorten(adapter.session.id_token)} access_token=${shorten(adapter.session.access_token)} refresh_token=${shorten(adapter.session.refresh_token)}`);
                adapter.log.debug(`Token scope granted: ${adapter.session.scope || 'MISSING'} (token_type: ${adapter.session.token_type})`);
                if (adapter.session.scope && !adapter.session.scope.includes('cardata:api:read')) {
                    adapter.log.warn(`Token is missing the 'cardata:api:read' scope - CarData API calls (e.g. creating the telematic container) will fail. Subscribe to CarData API in the BMW portal, then delete the Client ID and re-authorize.`);
                }
                if (!adapter.session.id_token) {
                    adapter.log.warn(`No id_token in the token response ('openid' scope not granted) - MQTT streaming will not be able to authenticate.`);
                }
                await adapter.extendObject('cardataauth', {
                    type: 'channel',
                    common: {
                        name: 'BMW CarData OAuth2',
                    },
                    native: {},
                });
                await adapter.extendObject('cardataauth.session', {
                    type: 'state',
                    common: {
                        name: 'OAuth2 Session',
                        type: 'string',
                        role: 'value',
                        read: true,
                        write: false,
                    },
                    native: {},
                });
                await adapter.setState('cardataauth.session', JSON.stringify(adapter.session), true);
                void adapter.setState('info.connection', true, true);
                adapter.log.info(`BMW CarData authorization successful!`);
                adapter.initialLogin = true;
                return true;
            }
            catch (caught) {
                const error = (0, errors_1.asRequestError)(caught);
                const errorCode = error.response?.data?.error;
                const status = error.response?.status;
                adapter.log.debug(`Token polling error (status ${status ?? 'n/a'}): ${errorCode || error.message}`);
                if (errorCode === 'expired_token') {
                    adapter.log.error(`Authorization code expired, please restart adapter`);
                    return false;
                }
                else if (errorCode === 'access_denied') {
                    adapter.log.error(`Authorization denied by BMW (access_denied). Either you declined/cancelled the consent in the BMW portal, or the CarData services are not subscribed to this Client ID. Fix: in the BMW portal subscribe to CarData API AND CarData Streaming, then delete and recreate the Client ID and re-authorize within 5 minutes.`);
                    return false;
                }
                if (errorCode === 'authorization_pending' || (status === 403 && !errorCode)) {
                    adapter.log.debug(`Authorization still pending, continuing to poll...`);
                    continue;
                }
                else if (errorCode === 'slow_down') {
                    adapter.log.debug(`Rate limit hit, slowing down polling...`);
                    await adapter.sleep(5000);
                    continue;
                }
                if (!error.response || (status ?? 0) >= 500) {
                    adapter.log.warn(`Transient token polling error (status ${status ?? 'n/a'}): ${JSON.stringify(error.response?.data) || error.message} - continuing to poll`);
                    continue;
                }
                adapter.log.error(`Token request failed: ${errorCode || error.message}`);
                if (error.response) {
                    adapter.log.error(`Token response status: ${status}`);
                    adapter.log.error(`Token response data: ${JSON.stringify(error.response.data)}`);
                }
                return false;
            }
        }
        adapter.log.error('Authorization timed out');
        return false;
    }
    catch (caught) {
        const error = (0, errors_1.asRequestError)(caught);
        adapter.log.error(`Device flow failed: ${error.message}`);
        adapter.log.error(`Error stack: ${error.stack}`);
        if (error.response) {
            adapter.log.error(`Response status: ${error.response.status}`);
            adapter.log.error(`Response headers: ${JSON.stringify(error.response.headers)}`);
            adapter.log.error(`Response data: ${JSON.stringify(error.response.data)}`);
        }
        if (error.request) {
            adapter.log.error(`Request details: ${JSON.stringify({
                method: error.request.method,
                url: error.request.url,
                headers: error.request._headers,
            })}`);
        }
        return false;
    }
}
async function refreshToken(adapter) {
    if (!adapter.session.refresh_token) {
        adapter.log.error('No refresh token available, starting new device flow');
        return await adapter.login();
    }
    adapter.log.debug(`Refreshing BMW CarData tokens`);
    adapter.log.debug(`Refresh token URL: ${adapter.authApiBase}/token`);
    adapter.log.debug(`Client ID: ${adapter.config.clientId}`);
    const refreshData = {
        grant_type: 'refresh_token',
        refresh_token: adapter.session.refresh_token,
        client_id: adapter.config.clientId,
    };
    adapter.log.debug(`Refresh request prepared (grant_type=refresh_token; credentials omitted)`);
    await adapter
        .requestClient({
        method: 'post',
        url: `${adapter.authApiBase}/token`,
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        data: qs.stringify(refreshData),
    })
        .then(res => {
        const previousGcid = adapter.session?.gcid;
        adapter.session = res.data;
        if (!adapter.session.gcid && previousGcid) {
            adapter.session.gcid = previousGcid;
        }
        void adapter.setState(`cardataauth.session`, JSON.stringify(adapter.session), true);
        void adapter.setState(`info.connection`, true, true);
        adapter.log.debug(`Tokens refreshed successfully - MQTT will auto-reconnect with new credentials`);
        adapter.mqtt?.options && (adapter.mqtt.options.password = adapter.session.id_token);
        return res.data;
    })
        .catch(async (caught) => {
        const error = (0, errors_1.asRequestError)(caught);
        adapter.log.error(error);
        if (error.response) {
            adapter.log.error(`Response status: ${JSON.stringify(error.response.data)}`);
            const status = error.response.status;
            if (status >= 400 && status < 500) {
                adapter.log.error(`Token refresh failed with HTTP ${status} auth error - starting new device flow`);
                void adapter.setState(`info.connection`, false, true);
                return await adapter.login();
            }
        }
        adapter.log.warn(`Token refresh failed, will retry on next refresh cycle. You can also delete bmw.0.cardataauth.session state to force re-login.`);
        void adapter.setState(`info.connection`, false, true);
        return;
    });
}
//# sourceMappingURL=auth.js.map