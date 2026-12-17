/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** @param {any} target @param {string} name @param {any} data */
function put(target, name, data){
    if (name === '__proto__')
    {
        Object.defineProperty(target, name, { value: data, enumerable: true, writable: true,
            configurable: true });
        return;
    }
    target[name] = data;
}

/**
 * Keep a live report's data in place until the link encodes it. Only a
 * branch with a non-data field needs a replacement. Final diagnostics must
 * instead capture every field before application disposal clears the counters.
 * Both paths preserve the journal's previous JSON representation.
 *
 * @param {any} value @param {string | number} key
 * @param {Set<object>} path @param {boolean} snapshot
 * @returns {any}
 */
function field(value, key, path, snapshot){
    if (value && (typeof value === 'object' || typeof value === 'function')
        && typeof value.toJSON === 'function')
    {
        value = value.toJSON(String(key));
    }
    if (value === null || typeof value === 'string' || typeof value === 'boolean')
    {
        return value;
    }
    if (typeof value === 'number')
    {
        return Number.isFinite(value) ? value || 0 : null;
    }
    if (typeof value === 'bigint' || path.has(value))
    {
        throw new TypeError('a report contains a bigint or a cycle');
    }
    if (typeof value !== 'object')
    {
        return undefined;
    }
    if (value instanceof Number || value instanceof String || value instanceof Boolean)
    {
        return field(value.valueOf(), key, path, snapshot);
    }
    path.add(value);
    /** @type {any} */
    let out = null;
    if (Array.isArray(value))
    {
        out = snapshot ? new Array(value.length) : null;
        for (let i = 0; i < value.length; i++)
        {
            const before = value[i];
            const next = field(before, i, path, snapshot) ?? null;
            if (!out && !Object.is(next, before))
            {
                out = value.slice(0, i);
            }
            if (out)
            {
                out[i] = next;
            }
        }
    }
    else
    {
        if (snapshot || Object.getPrototypeOf(value) !== Object.prototype)
        {
            out = {};
        }
        for (const name in value)
        {
            if (!Object.hasOwn(value, name))
            {
                continue;
            }
            const before = value[name];
            const next = field(before, name, path, snapshot);
            if (!out && (next === undefined || !Object.is(next, before)
                || Object.getOwnPropertyDescriptor(value, name)?.get))
            {
                // Earlier fields were ordinary data, unchanged by the walk.
                out = {};
                for (const previous in value)
                {
                    if (previous === name)
                    {
                        break;
                    }
                    if (Object.hasOwn(value, previous))
                    {
                        put(out, previous, value[previous]);
                    }
                }
            }
            if (out && next !== undefined)
            {
                put(out, name, next);
            }
        }
    }
    path.delete(value);
    return out ?? value;
}

/**
 * @param {() => any} read @param {(message: string) => any} [failed]
 * @param {boolean} [snapshot]
 * @returns {any}
 */
export function plainOf(read, failed = ()=>null, snapshot = false){
    try
    {
        const data = field(read(), '', new Set(), snapshot);
        if (data === undefined)
        {
            return failed('the report has no data');
        }
        return data;
    }
    catch (e){
        return failed(e instanceof Error ? e.message : String(e));
    }
}
