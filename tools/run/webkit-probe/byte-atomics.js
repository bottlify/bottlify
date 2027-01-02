/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a JavaScript engine's last compiler leaves out of the atomic operations: each one made in
 * a loop that grows hot, over arrays of every width, shared and not, its answer read or not, and
 * the array looked at after. One run a minute; it ends in one line, `lost: N of M`, with 0 the
 * right number, and names what was lost before it.
 *
 * A plain script, for a shell or a page (byte-atomics.html), of no engine's kind:
 *
 *     /System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc \
 *         tools/run/webkit-probe/byte-atomics.js
 *     bun tools/run/webkit-probe/byte-atomics.js        node tools/run/webkit-probe/byte-atomics.js
 *
 * JavaScriptCore on x64 (Bun 1.4.5, WebKitGTK 2.52.6) leaves out `or`, `and`, `xor` and `sub` of
 * a byte whose answer is not read; tools/checks/check-byte-atomics.mjs keeps them out of the tree.
 */

(async()=>{
    const say = /** @type {any} */ (globalThis).probeSays ?? (typeof console === 'object' ? console.log : print);
    const COUNT = 1 << 18;
    const ROUNDS = 12;
    /** @type {any[]} */
    const ARRAYS = [Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array,
        BigInt64Array, BigUint64Array];
    // The operation on element p, by v; what the elements hold before, v, and what they hold after.
    /** @type {Record<string, [string, number, number, number]>} */
    const OPERATIONS = {
        or: ['Atomics.or(t, p, v)', 0, 1, 1],
        and: ['Atomics.and(t, p, v)', 3, 2, 2],
        xor: ['Atomics.xor(t, p, v)', 0, 1, 1],
        add: ['Atomics.add(t, p, v)', 0, 1, 1],
        sub: ['Atomics.sub(t, p, v)', 1, 1, 0],
        exchange: ['Atomics.exchange(t, p, v)', 0, 1, 1],
        compareExchange: ['Atomics.compareExchange(t, p, zero, v)', 0, 1, 1],
        store: ['Atomics.store(t, p, v)', 0, 1, 1],
        'store twice': ['(Atomics.store(t, p, zero), Atomics.store(t, p, v))', 1, 1, 1],
        'load, then store': ['Atomics.store(t, p, Atomics.load(t, p) | v)', 0, 1, 1],
    };
    /** Time for the engine to finish compiling. */
    const pause = ()=>(typeof setTimeout === 'function'
        ? new Promise(next=>setTimeout(next, 10))
        : new Promise(next=>{
            const until = Date.now() + 10;
            while (Date.now() < until);
            next(undefined);
        }));
    let lost = 0;
    let tried = 0;
    for (const array of ARRAYS)
    {
        const big = array.name.startsWith('Big');
        const number = (/** @type {number} */ value)=>(big ? BigInt(value) : value);
        // A page that is not isolated has no shared arrays: the others are lost alike.
        for (const shared of typeof SharedArrayBuffer === 'function' ? [true, false] : [false])
        {
            for (const [name, [operation, before, by, after]] of Object.entries(OPERATIONS))
            {
                for (const read of [false, true])
                {
                    // The shape that loses: the array got by a call that may make it anew, after
                    // the first index is worked out, over a buffer of its own. With the array at
                    // hand, or a constant for `v`, the same operations were all kept.
                    const make = new Function('renewed', 'zero', `
                        let array = renewed(true);
                        const renew = ()=>{ array = renewed(false); };
                        const current = ()=>{
                            if (array.length === 0) renew();
                            return array;
                        };
                        let seen = zero;
                        return (first, v)=>{
                            const last = first + 15;
                            const t = current();
                            for (let p = first; p <= last; p++)
                            {
                                ${read ? 'seen = ' : ''}${operation};
                            }
                            return seen;
                        };`);
                    const bytes = 4 * COUNT * array.BYTES_PER_ELEMENT;
                    const buffer = shared ? new SharedArrayBuffer(bytes) : new ArrayBuffer(bytes);
                    let wrong = 0;
                    for (let round = 0; round < ROUNDS; round++)
                    {
                        const all = new array(buffer,
                            round % 4 * COUNT * array.BYTES_PER_ELEMENT, COUNT);
                        all.fill(number(before));
                        const change = make((/** @type {boolean} */ empty)=>(empty ? new array(0)
                            : new array(buffer, all.byteOffset, COUNT)), number(0));
                        const v = number(by);
                        for (let p = 0; p < COUNT; p += 16)
                        {
                            change(p, v);
                        }
                        const want = number(after);
                        wrong += all.every((/** @type {number | bigint} */ value)=>value === want) ? 0 : 1;
                        await pause();
                    }
                    tried++;
                    if (wrong > 0)
                    {
                        lost++;
                        say(`${name} of ${array.name}, ${shared ? 'shared' : 'not shared'},`
                            + ` answer ${read ? 'read' : 'not read'}: wrong in ${wrong} of`
                            + ` ${ROUNDS} rounds`);
                    }
                }
            }
        }
    }
    say(`lost: ${lost} of ${tried}`);
})().catch(e=>(typeof console === 'object' ? console.log : print)(`did not finish: ${e}`));
