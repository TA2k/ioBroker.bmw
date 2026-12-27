"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.parentObjectType = parentObjectType;
exports.ensureParentsOf = ensureParentsOf;
exports.installParentObjectHooks = installParentObjectHooks;
exports.repairMissingParentObjects = repairMissingParentObjects;
const errors_1 = require("./errors");
const TOP_LEVEL_CHANNELS = new Set(['info', 'cardataauth', 'containerInfo']);
const VEHICLE_CHANNELS = new Set(['api', 'stream', 'remote', 'abrp', 'spritmonitor', 'position']);
const STATE_KEY = Symbol.for('iobroker.bmw.parentObjects');
function stateOf(adapter) {
    const holder = adapter;
    let state = holder[STATE_KEY];
    if (!state) {
        state = { ensured: new Set(), pending: new Map() };
        Object.defineProperty(adapter, STATE_KEY, { value: state, enumerable: false, configurable: true });
    }
    return state;
}
function toFullId(adapter, id) {
    const namespace = adapter.namespace || 'bmw.0';
    return id === namespace || id.startsWith(`${namespace}.`) ? id : `${namespace}.${id}`;
}
function parentObjectType(adapter, fullId) {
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
async function ensureParent(adapter, fullId) {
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
    const task = (async () => {
        await adapter.setObjectNotExistsAsync(relativeId, {
            type: parentObjectType(adapter, fullId),
            common: { name: relativeId.split('.').pop() || relativeId },
            native: {},
        });
        state.ensured.add(fullId);
    })();
    state.pending.set(fullId, task);
    try {
        await task;
    }
    catch (error) {
        adapter.log.warn(`Could not create missing parent object ${relativeId}: ${(0, errors_1.errorMessage)(error)}`);
    }
    finally {
        state.pending.delete(fullId);
    }
}
async function ensureParentsOf(adapter, id) {
    if (!id || typeof adapter.setObjectNotExistsAsync !== 'function') {
        return;
    }
    const namespace = adapter.namespace || 'bmw.0';
    const fullId = toFullId(adapter, id);
    for (let end = fullId.lastIndexOf('.'); end > namespace.length; end = fullId.lastIndexOf('.', end - 1)) {
        await ensureParent(adapter, fullId.slice(0, end));
    }
}
function installParentObjectHooks(adapter) {
    if (typeof adapter.setObjectNotExistsAsync !== 'function') {
        return;
    }
    const state = stateOf(adapter);
    const target = adapter;
    const currentAsync = target.extendObjectAsync;
    if (typeof currentAsync === 'function' && currentAsync !== state.hookedExtendAsync) {
        const original = currentAsync.bind(adapter);
        const wrapped = async (id, obj, options) => {
            const result = await original(id, obj, options);
            await ensureParentsOf(adapter, id);
            return result;
        };
        target.extendObjectAsync = wrapped;
        state.hookedExtendAsync = wrapped;
    }
    const current = target.extendObject;
    if (typeof current === 'function' && current !== state.hookedExtend) {
        const original = current.bind(adapter);
        const wrapped = (id, obj, options, callback) => {
            if (typeof options === 'function') {
                callback = options;
                options = undefined;
            }
            const promise = Promise.resolve(original(id, obj, options)).then(async (result) => {
                await ensureParentsOf(adapter, id);
                return result;
            });
            if (typeof callback === 'function') {
                const cb = callback;
                promise.then(result => cb(null, result), (error) => cb(error));
            }
            return promise;
        };
        target.extendObject = wrapped;
        state.hookedExtend = wrapped;
    }
}
async function repairMissingParentObjects(adapter) {
    if (typeof adapter.getAdapterObjectsAsync !== 'function' || typeof adapter.setObjectNotExistsAsync !== 'function') {
        return 0;
    }
    const namespace = adapter.namespace || 'bmw.0';
    let objects;
    try {
        objects = await adapter.getAdapterObjectsAsync();
    }
    catch (error) {
        adapter.log.warn(`Could not read adapter objects to repair missing parent objects: ${(0, errors_1.errorMessage)(error)}`);
        return 0;
    }
    const state = stateOf(adapter);
    const existing = new Set(Object.keys(objects ?? {})
        .filter(id => objects[id])
        .map(id => toFullId(adapter, id)));
    for (const id of existing) {
        state.ensured.add(id);
    }
    const missing = new Set();
    for (const id of existing) {
        if (!id.startsWith(`${namespace}.`)) {
            continue;
        }
        for (let end = id.lastIndexOf('.'); end > namespace.length; end = id.lastIndexOf('.', end - 1)) {
            const parent = id.slice(0, end);
            if (existing.has(parent)) {
                break;
            }
            missing.add(parent);
        }
    }
    const ordered = [...missing].sort((a, b) => a.split('.').length - b.split('.').length || a.localeCompare(b));
    for (const parent of ordered) {
        await ensureParent(adapter, parent);
    }
    if (ordered.length > 0) {
        adapter.log.info(`Created ${ordered.length} missing parent folder(s)/channel(s)/device(s)`);
    }
    return ordered.length;
}
//# sourceMappingURL=parentObjects.js.map