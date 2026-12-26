"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isDebugLogEnabled = isDebugLogEnabled;
function isDebugLogEnabled(log) {
    const level = log?.level;
    return level === 'debug' || level === 'silly';
}
//# sourceMappingURL=logLevel.js.map