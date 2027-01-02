/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Node takes shared memory in three calls where a browser throws a TypeError: TextDecoder's
 * `decode`, TextEncoder's `encodeInto` and `new Blob`. The engine's bytes are all shared, so a
 * test run refuses them too: a decoder handed them as they lie passed every test and failed in
 * every browser. Of the others a browser refuses, node refuses them as well.
 */

/** @param {any} input */
const isShared = input=>typeof SharedArrayBuffer === 'function'
    && (input?.buffer ?? input) instanceof SharedArrayBuffer;
/** @param {string} call */
const refused = call=>new TypeError(`Failed to execute ${call}: The provided ArrayBufferView value`
    + ' must not be shared.');

/** Has this thread's calls answer shared memory as a browser's do. */
export function refuseSharedBytes(){
    const { decode } = TextDecoder.prototype;
    const { encodeInto } = TextEncoder.prototype;
    Object.defineProperty(TextDecoder.prototype, 'decode', { configurable: true, writable: true,
        /** @this {TextDecoder} @param {any} [input] @param {any} [options] */
        value: function(input, options){
            if (isShared(input))
            {
                throw refused('\'decode\' on \'TextDecoder\'');
            }
            return decode.call(this, input, options);
        } });
    Object.defineProperty(TextEncoder.prototype, 'encodeInto', { configurable: true,
        writable: true,
        /** @this {TextEncoder} @param {string} text @param {any} into */
        value: function(text, into){
            if (isShared(into))
            {
                throw refused('\'encodeInto\' on \'TextEncoder\'');
            }
            return encodeInto.call(this, text, into);
        } });
    // A proxy: the class itself stays the one its instances and their methods belong to.
    globalThis.Blob = new Proxy(Blob, {
        construct(blob, args, target){
            if (Array.isArray(args[0]) && args[0].some(isShared))
            {
                throw refused('\'Blob\'');
            }
            return Reflect.construct(blob, args, target);
        },
    });
}
