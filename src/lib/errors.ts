/**
 * Helpers to read caught errors under `useUnknownInCatchVariables`.
 *
 * They only narrow or describe the caught value; they never change control flow.
 */

/** Error body returned by the BMW CarData and identity APIs. */
export interface BmwErrorBody {
  /** OAuth error code, e.g. `authorization_pending`. */
  error?: string;
  /** BMW CarData error identifier, e.g. `CU-429`. */
  exveErrorId?: string;
  /** Further fields are only logged. */
  [key: string]: unknown;
}

/** The parts of an axios (or other request) error the adapter reads. */
export interface RequestErrorView extends Error {
  /** Error code such as `ECONNRESET` or `EAI_AGAIN`. */
  code?: string;
  /** HTTP response, if the server answered. */
  response?: {
    /** HTTP status code. */
    status: number;
    /** Response headers. */
    headers?: unknown;
    /** Parsed response body. */
    data?: BmwErrorBody;
  };
  /** Underlying request, if it was sent. */
  request?: {
    /** HTTP method. */
    method?: string;
    /** Request URL. */
    url?: string;
    /** Raw request headers (Node http.ClientRequest). */
    _headers?: unknown;
  };
}

/**
 * Message of a caught value: `Error.message`, a `message` property, or the value as string.
 *
 * @param error - Caught value.
 * @returns Human-readable message.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (error && typeof error === 'object' && 'message' in error) {
    return String(error.message);
  }
  return String(error);
}

/**
 * Typed view of a caught axios/request error. The adapter's existing guards
 * (`if (error.response)`, optional chaining) stay responsible for missing parts.
 *
 * @param error - Caught value, in practice an `AxiosError` or `Error`.
 * @returns The same object, typed as {@link RequestErrorView}.
 */
export function asRequestError(error: unknown): RequestErrorView {
  return error as RequestErrorView;
}
