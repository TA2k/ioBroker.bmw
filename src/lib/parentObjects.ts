/**
 * Missing parent objects (device / channel / folder) above the adapter's objects.
 *
 * json2iob creates an object only for the path it is given. BMW CarData telemetry is a flat map whose
 * keys are dotted technical identifiers (e.g. vehicle.cabin.door.row1.driver.isOpen), and because each
 * value is an object ({ value, timestamp, unit }) json2iob keeps the dots. It therefore creates the
 * channel <vin>.stream.vehicle.cabin.door.row1.driver.isOpen, but none of the intermediate objects
 * <vin>.stream.vehicle, <vin>.stream.vehicle.cabin, ... The reverse geocoding writes
 * <vin>.position.address.* without creating <vin>.position. The ioBroker Admin health check
 * ("missingParents") reports every such missing folder, channel or device.
 *
 * The fix hooks the adapter's object creation (extendObject / extendObjectAsync, which json2iob and
 * all adapter modules use) and creates the missing parents with setObjectNotExistsAsync, so existing
 * objects are never overwritten. An in-memory cache makes sure every parent id is checked at most once
 * per adapter lifetime, so telemetry updates cause no additional object DB calls. A one-time pass over
 * the stored objects at startup repairs objects from earlier adapter versions that may not be updated
 * again soon.
 */

import { errorMessage } from './errors';

/** Adapter members used to create missing parent objects. */
export interface ParentObjectHost {
  /** Adapter namespace, e.g. bmw.0. */
  namespace?: string;
  /** Adapter log. */
  log: ioBroker.Logger;
  /** Creates an object only if it does not exist yet. */
  setObjectNotExistsAsync?: (id: string, obj: ioBroker.SettableObject) => Promise<unknown>;
  /** Reads all objects of this adapter instance. */
  getAdapterObjectsAsync?: () => Promise<Record<string, ioBroker.AnyObject | undefined>>;
}

/** Top-level objects of the instance that are channels, not vehicle devices. */
const TOP_LEVEL_CHANNELS = new Set(['info', 'cardataauth', 'containerInfo']);

/** Channels directly below a vehicle device. */
const VEHICLE_CHANNELS = new Set(['api', 'stream', 'remote', 'abrp', 'spritmonitor', 'position']);

interface HookState {
  /** Full ids of parents that exist (already checked or created). */
  ensured: Set<string>;
  /** Parent creations currently in progress, so concurrent creations share one DB call. */
  pending: Map<string, Promise<void>>;
  /** The hooked functions, to detect if a caller replaced them again. */
  hookedExtend?: unknown;
  hookedExtendAsync?: unknown;
}

// Stored on the adapter instance (global symbol), so the cache is shared even if this module is loaded twice.
const STATE_KEY = Symbol.for('iobroker.bmw.parentObjects');

type AnyFunction = (...args: unknown[]) => unknown;

/**
 * Get (or create) the per-adapter hook state.
 *
 * @param adapter - The adapter instance.
 * @returns The hook state of this adapter.
 */
function stateOf(adapter: object): HookState {
  const holder = adapter as unknown as Record<symbol, HookState | undefined>;
  let state = holder[STATE_KEY];
  if (!state) {
    state = { ensured: new Set(), pending: new Map() };
    Object.defineProperty(adapter, STATE_KEY, { value: state, enumerable: false, configurable: true });
  }
  return state;
}

/**
 * Convert a relative or full object id to the full id including the namespace.
 *
 * @param adapter - The adapter instance.
 * @param id - Relative id (e.g. <vin>.stream) or full id (e.g. bmw.0.<vin>.stream).
 * @returns The full object id.
 */
function toFullId(adapter: ParentObjectHost, id: string): string {
  const namespace = adapter.namespace || 'bmw.0';
  return id === namespace || id.startsWith(`${namespace}.`) ? id : `${namespace}.${id}`;
}

/**
 * Object type for a missing parent object.
 *
 * @param adapter - The adapter instance.
 * @param fullId - Full id of the missing parent.
 * @returns device for a vehicle, channel for the known grouping channels, otherwise folder.
 */
export function parentObjectType(adapter: ParentObjectHost, fullId: string): 'device' | 'channel' | 'folder' {
  const namespace = adapter.namespace || 'bmw.0';
  const parts = fullId.slice(namespace.length + 1).split('.');
  if (parts.length === 1) {
    return TOP_LEVEL_CHANNELS.has(parts[0]) ? 'channel' : 'device';
  }
  if (parts.length === 2 && VEHICLE_CHANNELS.has(parts[1])) {
    return 'channel';
  }
  return 'folder';
}

/**
 * Create one missing parent object unless it was already checked.
 *
 * @param adapter - The adapter instance.
 * @param fullId - Full id of the parent object.
 */
async function ensureParent(adapter: ParentObjectHost, fullId: string): Promise<void> {
  const state = stateOf(adapter);
  if (state.ensured.has(fullId)) {
    return;
  }
  const running = state.pending.get(fullId);
  if (running) {
    await running;
    return;
  }
  const namespace = adapter.namespace || 'bmw.0';
  const relativeId = fullId.slice(namespace.length + 1);
  const task = (async (): Promise<void> => {
    await adapter.setObjectNotExistsAsync!(relativeId, {
      type: parentObjectType(adapter, fullId),
      common: { name: relativeId.split('.').pop() || relativeId },
      native: {},
    });
    state.ensured.add(fullId);
  })();
  state.pending.set(fullId, task);
  try {
    await task;
  } catch (error) {
    adapter.log.warn(`Could not create missing parent object ${relativeId}: ${errorMessage(error)}`);
  } finally {
    state.pending.delete(fullId);
  }
}

/**
 * Create all missing parent objects above an object id (not the object itself).
 *
 * @param adapter - The adapter instance.
 * @param id - Relative or full id of the object whose parents are ensured.
 */
export async function ensureParentsOf(adapter: ParentObjectHost, id: string): Promise<void> {
  if (!id || typeof adapter.setObjectNotExistsAsync !== 'function') {
    return;
  }
  const namespace = adapter.namespace || 'bmw.0';
  const fullId = toFullId(adapter, id);
  // From the direct parent up to (excluding) the instance namespace.
  for (let end = fullId.lastIndexOf('.'); end > namespace.length; end = fullId.lastIndexOf('.', end - 1)) {
    await ensureParent(adapter, fullId.slice(0, end));
  }
}

/**
 * Hook extendObject and extendObjectAsync so every created object gets its parent objects.
 * Safe to call repeatedly; re-hooks if the functions were replaced in between.
 *
 * @param adapter - The adapter instance.
 */
export function installParentObjectHooks(adapter: ParentObjectHost): void {
  if (typeof adapter.setObjectNotExistsAsync !== 'function') {
    return;
  }
  const state = stateOf(adapter);
  const target = adapter as unknown as Record<string, unknown>;

  const currentAsync = target.extendObjectAsync;
  if (typeof currentAsync === 'function' && currentAsync !== state.hookedExtendAsync) {
    const original = (currentAsync as AnyFunction).bind(adapter);
    const wrapped = async (id: string, obj: unknown, options?: unknown): Promise<unknown> => {
      const result = await original(id, obj, options);
      await ensureParentsOf(adapter, id);
      return result;
    };
    target.extendObjectAsync = wrapped;
    state.hookedExtendAsync = wrapped;
  }

  const current = target.extendObject;
  if (typeof current === 'function' && current !== state.hookedExtend) {
    const original = (current as AnyFunction).bind(adapter);
    const wrapped = (id: string, obj: unknown, options?: unknown, callback?: (err?: unknown, result?: unknown) => void): Promise<unknown> => {
      if (typeof options === 'function') {
        callback = options as (err?: unknown, result?: unknown) => void;
        options = undefined;
      }
      const promise = Promise.resolve(original(id, obj, options)).then(async result => {
        await ensureParentsOf(adapter, id);
        return result;
      });
      if (typeof callback === 'function') {
        const cb = callback;
        promise.then(
          result => cb(null, result),
          (error: unknown) => cb(error),
        );
      }
      return promise;
    };
    target.extendObject = wrapped;
    state.hookedExtend = wrapped;
  }
}

/**
 * One-time startup repair: create every missing parent object above the objects already stored for
 * this instance, so objects from earlier adapter versions are fixed even if they are not updated soon.
 *
 * @param adapter - The adapter instance.
 * @returns The number of parent objects that were missing.
 */
export async function repairMissingParentObjects(adapter: ParentObjectHost): Promise<number> {
  if (typeof adapter.getAdapterObjectsAsync !== 'function' || typeof adapter.setObjectNotExistsAsync !== 'function') {
    return 0;
  }
  const namespace = adapter.namespace || 'bmw.0';
  let objects: Record<string, ioBroker.AnyObject | undefined>;
  try {
    objects = await adapter.getAdapterObjectsAsync();
  } catch (error) {
    adapter.log.warn(`Could not read adapter objects to repair missing parent objects: ${errorMessage(error)}`);
    return 0;
  }
  const state = stateOf(adapter);
  // getAdapterObjectsAsync returns full ids; normalize anyway so relative ids are handled as well.
  const existing = new Set(
    Object.keys(objects ?? {})
      .filter(id => objects[id])
      .map(id => toFullId(adapter, id)),
  );
  // Existing objects never need to be created as parents.
  for (const id of existing) {
    state.ensured.add(id);
  }

  const missing = new Set<string>();
  for (const id of existing) {
    if (!id.startsWith(`${namespace}.`)) {
      continue;
    }
    // Same walk as the Admin health check: up to the next existing object.
    for (let end = id.lastIndexOf('.'); end > namespace.length; end = id.lastIndexOf('.', end - 1)) {
      const parent = id.slice(0, end);
      if (existing.has(parent)) {
        break;
      }
      missing.add(parent);
    }
  }

  // Top-down, so a parent exists before the objects below it are created.
  const ordered = [...missing].sort((a, b) => a.split('.').length - b.split('.').length || a.localeCompare(b));
  for (const parent of ordered) {
    await ensureParent(adapter, parent);
  }
  if (ordered.length > 0) {
    adapter.log.info(`Created ${ordered.length} missing parent folder(s)/channel(s)/device(s)`);
  }
  return ordered.length;
}
