/**
 * BMW CarData OAuth: device-code login (RFC 8628 with PKCE) and token refresh.
 */
import * as crypto from 'node:crypto';
import type { BmwAdapterHost } from './adapterHost';
import type { BmwSession, DeviceCodeResponse } from './types';
import { asRequestError } from './errors';
import { isDebugLogEnabled } from './logLevel';

/** Adapter members used by the OAuth flows. */
export type AuthHost = Pick<
  BmwAdapterHost,
  'authApiBase' | 'config' | 'extendObject' | 'initialLogin' | 'log' | 'login' | 'mqtt' | 'requestClient' | 'session' | 'setState' | 'sleep'
>;

/**
 * Run the BMW CarData device-code authorization flow (PKCE) and store the received tokens.
 *
 * @param adapter - The adapter instance.
 */
export async function login(adapter: AuthHost): Promise<boolean> {
  if (!adapter.config.clientId) {
    adapter.log.error(`BMW CarData Client ID not configured! Please set up in adapter settings.`);
    return false;
  }

  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

  try {
    // Step 1: Get device code
    adapter.log.debug(`Starting BMW CarData device authorization flow`);
    adapter.log.debug(`Auth API Base: ${adapter.authApiBase}`);
    adapter.log.debug(`Client ID: ${adapter.config.clientId}`);
    adapter.log.debug(`Code Challenge: ${codeChallenge}`);

    // Request the CarData scopes explicitly. Omitting 'scope' does NOT grant the full
    // registered set as the swagger implies - BMW then returns a token without
    // 'cardata:api:read', so every CarData call fails with CU-103 ("The token-scope is
    // not CarData"). These four scopes match the BMW CarData portal registration and
    // the evcc reference implementation. The granted scope is logged after the token
    // exchange for diagnostics.
    const requestData = {
      client_id: adapter.config.clientId,
      response_type: 'device_code',
      scope: 'authenticate_user openid cardata:streaming:read cardata:api:read',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    };
    if (isDebugLogEnabled(adapter.log)) {
      adapter.log.debug(`Device code request data: ${JSON.stringify(requestData)}`);
    }

    const deviceResponse = await adapter
      .requestClient<DeviceCodeResponse>({
        method: 'post',
        url: `${adapter.authApiBase}/device/code`,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        data: requestData,
      })
      .then(res => {
        if (isDebugLogEnabled(adapter.log)) {
          adapter.log.debug(`Device code response: ${JSON.stringify(res.data)}`);
        }
        return res;
      })
      .catch((caught: unknown) => {
        const error = asRequestError(caught);
        adapter.log.error(`Device code request failed: ${error.message}`);
        adapter.log.debug(`Error stack: ${error.stack}`);
        if (error.response) {
          adapter.log.error(`Response status: ${error.response.status}`);
          adapter.log.error(`Response headers: ${JSON.stringify(error.response.headers)}`);
          adapter.log.error(`Response data: ${JSON.stringify(error.response.data)}`);

          // Special handling for 400 Bad Request - likely client configuration issue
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
          adapter.log.error(
            `Request details: ${JSON.stringify({
              method: error.request.method,
              url: error.request.url,
              headers: error.request._headers,
            })}`,
          );
        }
        return false; // Return false instead of throwing
      });

    if (!deviceResponse || typeof deviceResponse !== 'object') {
      return false; // Exit if device code request failed
    }

    const { user_code, device_code, verification_uri_complete, verification_uri, expires_in, interval } = deviceResponse.data;
    // BMW only returns verification_uri (per Device Code Flow swagger v1.6); verification_uri_complete
    // is optional (RFC 8628) and not sent. Fall back so all cases are covered.
    const verificationUrl = verification_uri_complete || verification_uri;
    adapter.log.debug(`Device code: ${device_code}, User code: ${user_code}, Expires in: ${expires_in}s, Interval: ${interval}s`);

    // Show user instructions
    adapter.log.info('='.repeat(80));
    adapter.log.info(`BMW CARDATA AUTHORIZATION REQUIRED`);
    adapter.log.info('='.repeat(80));
    adapter.log.info(`1. Visit: ${verificationUrl}`);
    adapter.log.info(`2. Or visit: ${verification_uri} and enter code: ${user_code}`);
    adapter.log.info(`3. Login with your BMW account and authorize`);
    adapter.log.info(`4. Code expires in ${Math.floor(expires_in / 60)} minutes`);
    adapter.log.info(`The adapter will automatically continue after authorization`);
    adapter.log.info('='.repeat(80));

    // Step 2: Poll for tokens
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
        if (isDebugLogEnabled(adapter.log)) {
          adapter.log.debug(`Token request data: ${JSON.stringify(tokenRequestData)}`);
        }

        const tokenResponse = await adapter.requestClient<BmwSession>({
          method: 'post',
          url: `${adapter.authApiBase}/token`,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          data: new URLSearchParams(tokenRequestData).toString(),
        });

        // Success! Store tokens in existing session structure
        adapter.session = tokenResponse.data;

        // Dump the same token fields evcc extracts (gcid, id_token) plus the standard
        // OAuth fields, so a user can diff this log line against an evcc setup. evcc logs
        // gcid + id_token + expiry in its MQTT debug line; here we log all of them once at
        // token exchange. Tokens are shortened to avoid leaking full credentials.
        /**
         * @param value - Token or field value to shorten for logs.
         * @returns Shortened token, the original non-string value, or 'MISSING'.
         */
        const shorten = (value: string | number | undefined): string =>
          typeof value === 'string' && value.length > 12 ? `${value.slice(0, 8)}...${value.slice(-4)} (len ${value.length})` : String(value || 'MISSING');
        adapter.log.debug(
          `Token (evcc-comparable): scope=${adapter.session.scope || 'MISSING'} token_type=${adapter.session.token_type || 'MISSING'} expires_in=${adapter.session.expires_in || 'MISSING'} gcid=${adapter.session.gcid || 'MISSING'} id_token=${shorten(adapter.session.id_token)} access_token=${shorten(adapter.session.access_token)} refresh_token=${shorten(adapter.session.refresh_token)}`,
        );

        // Log the effective granted scope. We request cardata:api:read explicitly; if
        // BMW still does not grant it, the Client ID is not subscribed to the CarData API.
        adapter.log.debug(`Token scope granted: ${adapter.session.scope || 'MISSING'} (token_type: ${adapter.session.token_type})`);
        if (adapter.session.scope && !adapter.session.scope.includes('cardata:api:read')) {
          adapter.log.warn(
            `Token is missing the 'cardata:api:read' scope - CarData API calls (e.g. creating the telematic container) will fail. Subscribe to CarData API in the BMW portal, then delete the Client ID and re-authorize.`,
          );
        }
        // MQTT streaming uses the id_token as its password; it only exists when the
        // 'openid' scope is granted. Warn if it is missing so a broken stream is diagnosable.
        if (!adapter.session.id_token) {
          adapter.log.warn(`No id_token in the token response ('openid' scope not granted) - MQTT streaming will not be able to authenticate.`);
        }

        // Create BMW CarData auth objects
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

        // Mark this as an initial login so basicData will be fetched
        adapter.initialLogin = true;

        return true;
      } catch (caught) {
        const error = asRequestError(caught);
        const errorCode = error.response?.data?.error;
        const status = error.response?.status;
        adapter.log.debug(`Token polling error (status ${status ?? 'n/a'}): ${errorCode || error.message}`);

        // Terminal OAuth errors (RFC 8628): stop polling.
        if (errorCode === 'expired_token') {
          adapter.log.error(`Authorization code expired, please restart adapter`);
          return false;
        } else if (errorCode === 'access_denied') {
          // access_denied is also returned when the CarData services are not
          // subscribed to the Client ID, so do not blame the user exclusively.
          adapter.log.error(
            `Authorization denied by BMW (access_denied). Either you declined/cancelled the consent in the BMW portal, or the CarData services are not subscribed to this Client ID. Fix: in the BMW portal subscribe to CarData API AND CarData Streaming, then delete and recreate the Client ID and re-authorize within 5 minutes.`,
          );
          return false;
        }

        // Still-waiting states: keep polling. BMW returns HTTP 403 while the
        // user has not yet completed authorization (Device Code Flow swagger v1.6),
        // so a 403 without a terminal error code is treated as "still pending".
        if (errorCode === 'authorization_pending' || (status === 403 && !errorCode)) {
          adapter.log.debug(`Authorization still pending, continuing to poll...`);
          continue;
        } else if (errorCode === 'slow_down') {
          adapter.log.debug(`Rate limit hit, slowing down polling...`);
          await adapter.sleep(5000); // Additional delay
          continue;
        }

        // Transient errors (5xx backend hiccups or network errors with no
        // response) should NOT abort the flow - keep polling until the deadline.
        // This prevents the adapter from restarting the whole device flow on a
        // temporary BMW backend error (e.g. HTTP 500 invalid_access_token).
        if (!error.response || (status ?? 0) >= 500) {
          adapter.log.warn(
            `Transient token polling error (status ${status ?? 'n/a'}): ${JSON.stringify(error.response?.data) || error.message} - continuing to poll`,
          );
          continue;
        }

        // Unknown client error (4xx): log full details and stop.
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
  } catch (caught) {
    const error = asRequestError(caught);
    adapter.log.error(`Device flow failed: ${error.message}`);
    adapter.log.error(`Error stack: ${error.stack}`);
    if (error.response) {
      adapter.log.error(`Response status: ${error.response.status}`);
      adapter.log.error(`Response headers: ${JSON.stringify(error.response.headers)}`);
      adapter.log.error(`Response data: ${JSON.stringify(error.response.data)}`);
    }
    if (error.request) {
      adapter.log.error(
        `Request details: ${JSON.stringify({
          method: error.request.method,
          url: error.request.url,
          headers: error.request._headers,
        })}`,
      );
    }
    return false;
  }
}

/**
 * Refresh the BMW CarData tokens; starts a new device-code login on missing refresh token or HTTP 4xx.
 *
 * @param adapter - The adapter instance.
 */
export async function refreshToken(adapter: AuthHost): Promise<boolean | undefined> {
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
    .requestClient<BmwSession>({
      method: 'post',
      url: `${adapter.authApiBase}/token`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      data: new URLSearchParams(refreshData).toString(),
    })
    .then(res => {
      // Store refreshed tokens (keep existing session structure). Preserve the gcid if the
      // refresh response omits it - MQTT needs it as the username on auto-reconnect.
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
    .catch(async (caught: unknown) => {
      const error = asRequestError(caught);
      // Log complete error object first (passed unchanged, the logger stringifies it)
      adapter.log.error(error as unknown as string);

      // HTTP response errors - check status code
      if (error.response) {
        adapter.log.error(`Response status: ${JSON.stringify(error.response.data)}`);
        const status = error.response.status;
        if (status >= 400 && status < 500) {
          // 4xx errors indicate authentication problems - reset needed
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
