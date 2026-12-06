/**
 * Shared typings for the BMW adapter. These describe the session, quota,
 * map and API shapes used on the adapter instance (type-only module).
 */

/** OAuth/session tokens returned by the BMW identity service. */
export interface BmwSession {
  /** Bearer access token for the CarData REST API. */
  access_token?: string;
  /** Refresh token used to renew the session. */
  refresh_token?: string;
  /** OpenID id_token used as the MQTT password. */
  id_token?: string;
  /** Account identifier used as the MQTT username and topic prefix. */
  gcid?: string;
  /** Space-separated OAuth scopes granted with the token. */
  scope?: string;
  /** OAuth token type, typically Bearer. */
  token_type?: string;
  /** Access-token lifetime as reported by the identity service. */
  expires_in?: number | string;
}

/** Last known vehicle coordinates used to debounce reverse geocoding. */
export interface LastPosition {
  /** Latitude in decimal degrees. */
  lat: number;
  /** Longitude in decimal degrees. */
  lon: number;
  /** Optional epoch timestamp of the last geocode. */
  timestamp?: number;
}

/** Coordinates of the last reverse-geocoded position, keyed by VIN. */
export type LastPositionMap = { [vin: string]: LastPosition };

/** Pending reverse-geocode debounce timers, keyed by VIN. */
export type ReverseGeocodeTimerMap = { [vin: string]: ioBroker.Timeout | undefined };

/** Human-readable descriptions from telematic.json, keyed by technical identifier. */
export type DescriptionMap = { [technicalIdentifier: string]: string };

/** Typical value ranges from telematic.json, keyed by technical identifier. */
export type StatesMap = { [technicalIdentifier: string]: unknown[] };

/** One entry from the telematic.json catalogue. */
export interface TelematicCatalogueItem {
  /** BMW technical identifier of the data point. */
  technical_identifier?: string;
  /** Human-readable name from the CarData catalogue. */
  cardata_element?: string;
  /** Typical value range for state objects, when provided. */
  typical_value_range?: unknown[];
  /** Whether the identifier can be delivered via the MQTT stream. */
  streaming_capable?: boolean;
  /** Additional catalogue fields used only for inspection. */
  [key: string]: unknown;
}

/** A single telematic data point as returned by BMW (stream or container). */
export interface TelematicDataPoint {
  /** Current value, if BMW reported one. */
  value?: unknown;
  /** ISO timestamp of the measurement, or null when not applicable. */
  timestamp?: string | null;
  /** Additional fields sometimes present on a data point. */
  [key: string]: unknown;
}

/** Map of technical identifiers to telematic data points. */
export type TelematicDataMap = { [technicalIdentifier: string]: TelematicDataPoint };

/** A stored ioBroker stream value used to seed ABRP after a restart. */
export interface StoredTelematicValue {
  /** Persisted ioBroker state value. */
  value: ioBroker.StateValue;
  /** Persisted measurement timestamp. */
  timestamp: string;
}

/** Stored stream values keyed by technical identifier. */
export type StoredTelematicMap = { [technicalIdentifier: string]: StoredTelematicValue };

/** A BMW CarData container as returned by the container list API. */
export interface BmwContainer {
  /** Container identifier assigned by BMW. */
  containerId?: string;
  /** Display name of the container. */
  name?: string;
  /** Lifecycle state such as ACTIVE or DELETED. */
  state?: string;
  /** Purpose string, including the adapter version marker. */
  purpose?: string;
  /** Additional list-endpoint fields used only for inspection. */
  [key: string]: unknown;
}

/** Structured error recorded when a telematic container fetch fails. */
export interface TelematicFetchError {
  /** HTTP status, if the API responded. */
  status: number | null;
  /** BMW exveErrorId such as CU-105 or CU-400, if present. */
  exveErrorId: string | null;
}

/** Query parameters for the charging history endpoint. */
export interface ChargingHistoryParams {
  /** Inclusive start of the history window (ISO date). */
  from: string;
  /** Inclusive end of the history window (ISO date). */
  to: string;
  /** Pagination token from the previous page, if any. */
  nextToken?: string;
}

/** Response of the OAuth device code endpoint (RFC 8628). */
export interface DeviceCodeResponse {
  /** Code the user enters on the verification page. */
  user_code: string;
  /** Code used to poll the token endpoint. */
  device_code: string;
  /** Verification URL including the user code (optional, not sent by BMW). */
  verification_uri_complete?: string;
  /** Verification URL. */
  verification_uri: string;
  /** Lifetime of the device code in seconds. */
  expires_in: number;
  /** Minimum polling interval in seconds. */
  interval: number;
}

/** One entry of the CarData vehicle mappings list. */
export interface VehicleMapping {
  /** Vehicle identification number. */
  vin?: string;
  /** Further mapping fields (mapping type, dates) used only for logging. */
  [key: string]: unknown;
}

/** Response of the container list endpoint. */
export interface ContainerListResponse {
  /** Containers of the account. */
  containers?: BmwContainer[];
}

/** Response of the container create endpoint. */
export interface ContainerCreateResponse {
  /** Identifier of the new container. */
  containerId: string;
  /** Further fields used only for logging. */
  [key: string]: unknown;
}

/** Response of the telematicData endpoint. */
export interface TelematicContainerResponse {
  /** Telematic data points keyed by technical identifier. */
  telematicData?: TelematicDataMap;
  /** Further fields are stored unchanged. */
  [key: string]: unknown;
}

/** One page of the charging history endpoint. */
export interface ChargingHistoryResponse {
  /** Charging sessions of this page. */
  data?: unknown[];
  /** Token of the next page, if any. */
  next_token?: string;
}

/** Response of the basicData endpoint (only the fields the adapter reads are typed). */
export interface BasicDataResponse {
  /** Brand, e.g. BMW or MINI. */
  brand?: string;
  /** Model name. */
  modelName?: string;
  /** Model series. */
  series?: string;
  /** Further fields are stored unchanged via json2iob. */
  [key: string]: unknown;
}

/** Message received on the BMW CarData MQTT stream. */
export interface StreamMessage {
  /** Vehicle identification number. */
  vin?: string;
  /** Telematic data points keyed by technical identifier. */
  data?: TelematicDataMap;
  /** Further fields (entityId, topic, timestamp) used only for logging. */
  [key: string]: unknown;
}

/** Address part of a Nominatim reverse geocoding response. */
export interface NominatimAddress {
  /** Road name. */
  road?: string;
  /** Street name (fallback for road). */
  street?: string;
  /** House number. */
  house_number?: string;
  /** Postal code. */
  postcode?: string;
  /** City name. */
  city?: string;
  /** Town name (fallback for city). */
  town?: string;
  /** Village name (fallback for city). */
  village?: string;
  /** Municipality name (fallback for city). */
  municipality?: string;
  /** Country name. */
  country?: string;
}

/** Nominatim reverse geocoding response (only the fields the adapter reads). */
export interface NominatimReverseResponse {
  /** Full display name of the location. */
  display_name?: string;
  /** Structured address. */
  address?: NominatimAddress;
}
