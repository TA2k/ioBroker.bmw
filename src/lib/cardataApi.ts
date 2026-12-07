/**
 * BMW CarData REST requests with daily quota tracking and the CU-429 cooldown.
 */
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import type { BmwAdapterHost } from './adapterHost';
import { asRequestError } from './errors';

// BMW CarData API quota limit (calls per 24 hours)
export const API_QUOTA_LIMIT = 50;
// BMW does not expose the exact rolling reset time after CU-429. Avoid hammering
// the REST API for one hour; MQTT and OAuth token refresh remain unaffected.
export const BMW_QUOTA_COOLDOWN_MS = 60 * 60 * 1000;

/** Adapter members used for CarData requests and quota tracking. */
export type CarDataApiHost = Pick<
  BmwAdapterHost,
  'apiCalls' | 'carDataQuotaBlockedUntil' | 'checkQuota' | 'log' | 'requestClient' | 'setState' | 'setStateAsync' | 'updateQuotaStates'
>;

/**
 * Drop expired API call timestamps and return the current quota usage.
 *
 * @param adapter - The adapter instance.
 * @returns Current quota usage.
 */
export function updateQuotaStates(adapter: CarDataApiHost): { used: number; remaining: number } {
  const now = Date.now();
  if (!adapter.apiCalls) {
    adapter.apiCalls = [];
  }

  // Remove calls older than 24h
  const originalLength = adapter.apiCalls.length;
  adapter.apiCalls = adapter.apiCalls.filter(time => now - time < 24 * 60 * 60 * 1000);

  // Save history if calls were removed due to expiration
  if (adapter.apiCalls.length !== originalLength) {
    void adapter.setState('info.apiCallsHistory', JSON.stringify(adapter.apiCalls), true);
  }

  const used = adapter.apiCalls.length;
  const remaining = API_QUOTA_LIMIT - used;
  // Quota states removed - using only apiCallsHistory for persistence

  return { used, remaining };
}

/**
 * Record a successful or HTTP-error API call against the daily quota.
 *
 * @param adapter - The adapter instance.
 * @returns True if the call was recorded, false if the quota is already exhausted.
 */
export function checkQuota(adapter: CarDataApiHost): boolean {
  const { used, remaining } = adapter.updateQuotaStates();

  if (remaining > 0) {
    adapter.apiCalls.push(Date.now());

    // Keep only the last API_QUOTA_LIMIT API calls (or 24h, whichever is more restrictive)
    if (adapter.apiCalls.length > API_QUOTA_LIMIT) {
      adapter.apiCalls = adapter.apiCalls.slice(-API_QUOTA_LIMIT);
    }

    // Save API calls history for persistence
    void adapter.setState('info.apiCallsHistory', JSON.stringify(adapter.apiCalls), true);
    return true;
  }

  adapter.log.warn(`API quota for api data exhausted: ${used}/${API_QUOTA_LIMIT} calls used in last 24h. Stream data still working.`);
  return false;
}

/**
 * Make a CarData API request with automatic quota tracking and warning
 *
 * @param adapter - The adapter instance.
 * @param requestConfig - Axios request configuration
 * @param [operationName] - Name of the operation for logging
 * @returns The axios response for the CarData call.
 */
export async function makeCarDataApiRequest<T = unknown>(
  adapter: CarDataApiHost,
  requestConfig: AxiosRequestConfig,
  operationName = 'API request',
): Promise<AxiosResponse<T>> {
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
    // Check quota and warn if exhausted, but continue anyway.
    // Only record the call once an HTTP response (success or error response) arrives
    // so offline/DNS errors (e.g. EAI_AGAIN, ECONNREFUSED) do not burn quota.
    const { remaining } = adapter.updateQuotaStates();
    const quotaAvailable = remaining > 0;
    if (!quotaAvailable) {
      adapter.log.warn(`API quota exhausted for ${operationName} - continuing anyway`);
    }

    // Make the API request
    const response = await adapter.requestClient<T>(requestConfig);
    adapter.checkQuota();

    if (quotaAvailable) {
      adapter.log.debug(`✓ ${operationName} completed successfully`);
    } else {
      adapter.log.debug(`✓ ${operationName} completed successfully (over quota)`);
    }

    return response;
  } catch (caught) {
    const error = asRequestError(caught);
    if (error.response) {
      adapter.checkQuota();
    }
    const responseData = error.response?.data;
    if (responseData?.exveErrorId === 'CU-429') {
      adapter.carDataQuotaBlockedUntil = Date.now() + BMW_QUOTA_COOLDOWN_MS;
      await adapter.setStateAsync('info.carDataQuotaBlockedUntil', new Date(adapter.carDataQuotaBlockedUntil).toISOString(), true);
      adapter.log.warn('BMW CarData reported CU-429. Further REST requests are paused for one hour; MQTT streaming continues.');
    }
    adapter.log.error(`${operationName} failed: ${error.message}`);
    if (error.response) {
      adapter.log.error(`Response status: ${error.response.status}`);
      adapter.log.error(`Response data: ${JSON.stringify(error.response.data)}`);
    }
    throw error; // Re-throw to maintain existing error handling
  }
}
