/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A call the command ring carries is made on the context exactly as its
 * entry point would make it: for every call in the table, the same arguments
 * through the export's handler and through a record give the same calls on
 * the context, with the same values -- and the record takes the words the
 * export pops.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOpengl } from './exports.js';
import { GL_COMMANDS, RING_HANDED, playRing } from './commands.js';
import { GL } from './constants.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { argBytesOf } from '../../../system/signature.js';
import { glRun } from './run.fixture.js';
import { ByteWindow, GuestSpan } from '../internal/guest-span.js';
import { createGlContext } from './context.js';
import { bytesAllocatedBy } from './allocation.fixture.js';
import { roomy } from '../../cache/testing.fixture.js';

const DATA = 0x2000;
/** Where a ring's records are put in guest memory, past what the scratch hands out. */
const RING = 0x3c000;

/** Context methods that serve a family of entry points under a name of their own. */
const ENTRY_METHODS = new Set(['uniform', 'uniformMatrix', 'bindFramebuffer']);

/**
 * A call's argument as it is when made: a part of the records read then, since the next
 * call fills the window again.
 *
 * @param {unknown} value
 */
const plain = value=>(value instanceof ByteWindow ? [...(value.source instanceof GuestSpan
    ? value.source.guest.snapshot(value.source.address + value.from, value.length)
    : value.source.subarray(value.from, value.from + value.length))]
    : ArrayBuffer.isView(value) ? [...(/** @type {any} */ (value))]
        : Array.isArray(value) ? [...value] : value);

/** The vector forms the ring makes, by the scalar form an entry point makes. */
const VECTOR_FORMS = /** @type {Record<string, string>} */ ({ glVertex4fv: 'glVertex4f',
    glColor4fv: 'glColor4f', glTexCoord4fv: 'glTexCoord4f', glNormal3fv: 'glNormal3f' });

/** A library whose context logs every gl* call made on it. */
function logged(){
    const bytes = new Uint8Array(0x40000);
    let next = 0x8000;
    /** @type {any[][]} */
    const log = [];
    /** @type {any} */
    let context = null;
    const opengl = createOpengl({
        run: glRun,
        guest: portOver(bytes),
        screen: ()=>({ width: 4, height: 4 }),
        scratch: { allocate: size=>{
            const at = next;
            next += size + 16 & ~15;
            return at;
        } },
        remote: (factory, services)=>{
            const root = factory(services);
            const create = root.CreateContext.bind(root);
            root.CreateContext = (/** @type {any} */ options)=>{
                const made = create(options);
                context = new Proxy(made, {
                    get(target, key){
                        const value = /** @type {any} */ (target)[key];
                        if (typeof value !== 'function' || typeof key !== 'string'
                            || !(key.startsWith('gl') || ENTRY_METHODS.has(key)))
                        {
                            return value;
                        }
                        return (/** @type {any[]} */ ...args)=>{
                            // A vector form is its scalar form (`glColor4fv` is `glColor4f`).
                            const scalar = VECTOR_FORMS[key];
                            log.push(scalar ? [scalar, ...[...args[0]].slice(0,
                                scalar.endsWith('3f') ? 3 : 4)] : [key, ...args.map(plain)]);
                            return value.apply(target, args);
                        };
                    },
                });
                return context;
            };
            return root;
        },
    });
    const table = /** @type {Record<string, { argBytes?: number, sig?: string, handler: Function }>} */ (
        opengl.table);
    const hdc = 0x900d;
    assert.equal(table.wglSetPixelFormat.handler([hdc, 1, 0]), 1);
    assert.equal(table.wglMakeCurrent.handler([hdc, table.wglCreateContext.handler([hdc])]), 1);
    return { bytes, log, table, context: ()=>context };
}

/** Words that decode as ordinary values whatever they are taken for. @param {number} i */
const WORDS = [GL.TEXTURE_2D, 0xfffffffd, 0x3f800000, 1, 0x40000000, GL.LESS, 0xbf000000, 7];
/** @param {number} i */
const word = i=>WORDS[i % WORDS.length];

test('every call the ring carries is made as its entry point makes it', ()=>{
    const { bytes, log, table, context } = logged();
    const guest = portOver(bytes);
    const floats = new Float32Array(160).map((unused, i)=>i * 0.5 + 0.25);
    bytes.set(new Uint8Array(floats.buffer), DATA);
    for (const [name, entry] of Object.entries(GL_COMMANDS.COMMANDS))
    {
        assert.ok(table[name], `${name} is an export`);
        assert.equal(argBytesOf(table[name]), entry.args * 4, `${name} pops what its record holds`);
        // A parameter vector is tried with a parameter of each size it takes,
        // and data counted in bytes with a count that is not whole dwords --
        // and, where the pointer may be null, with none.
        const { choose, count } = entry;
        const choices = choose
            ? [...choose.cases.map(([value])=>value), GL.OBJECT_PLANE]
            : entry.nullable ? [DATA, 0] : [undefined];
        for (const choice of choices)
        {
            const args = Array.from({ length: entry.args }, (unused, i)=>(i === entry.pointer
                ? (entry.nullable ? /** @type {number} */ (choice) : DATA)
                : choose && i === choose.arg ? /** @type {number} */ (choice)
                    : count && i === count.arg ? 10 : word(i)));
            const copied = choose
                ? choose.cases.find(([value])=>value === choice)?.[1] ?? choose.otherwise
                : count ? (args[entry.pointer ?? 0] === 0 ? 0 : args[count.arg] << count.shift)
                    : entry.bytes ?? 0;
            log.length = 0;
            table[name].handler(args);
            // The entry point hands the context the program's address, the
            // record its bytes: the same bytes.
            const direct = log.splice(0).map(made=>(count
                ? made.map(arg=>(arg === DATA ? [...bytes.subarray(DATA, DATA + copied)] : arg))
                : made));

            const record = new Uint32Array(2 + entry.args + Math.ceil(copied / 4));
            record.set([GL_COMMANDS.commandSlot(name), record.byteLength, ...args]);
            new Uint8Array(record.buffer).set(bytes.subarray(DATA, DATA + copied),
                (2 + entry.args) * 4);
            assert.equal(GL_COMMANDS.runCommands(context(), new Uint8Array(record.buffer), [],
                ()=>{}), 1);
            assert.deepEqual(log.splice(0), direct, `${name}${choice ? ` (${choice})` : ''}`);
            assert.ok(direct.length > 0, `${name} reached the context`);
            // The same record past the start of a larger buffer, as a batch carries it.
            const batch = new Uint8Array(record.byteLength + 24);
            batch.set(new Uint8Array(record.buffer), 16);
            assert.equal(GL_COMMANDS.runCommands(context(),
                batch.subarray(16, 16 + record.byteLength), [], ()=>{}), 1);
            assert.deepEqual(log.splice(0), direct,
                `${name}${choice ? ` (${choice})` : ''} within a batch`);
            // The same record where a ring leaves it, in guest memory: the same calls.
            bytes.set(new Uint8Array(record.buffer), RING);
            assert.equal(GL_COMMANDS.runCommands(context(),
                new GuestSpan(guest, RING, record.byteLength), [], ()=>{}), 1);
            assert.deepEqual(log.splice(0).map(made=>made.map(arg=>(arg instanceof GuestSpan
                ? [...guest.snapshot(arg.address, arg.length)] : arg))), direct,
            `${name}${choice ? ` (${choice})` : ''} from guest memory`);
        }
    }
});

test('a parameter vector reaches the context as the record\'s floats; a list keeps a copy',
    ()=>{
        /** @param {number[]} values */
        const recordOf = values=>{
            const record = new Uint32Array(2 + 3 + values.length);
            record.set([GL_COMMANDS.commandSlot('glLightfv'), record.byteLength, GL.LIGHT0,
                GL.DIFFUSE]);
            new Float32Array(record.buffer, (2 + 3) * 4).set(values);
            return record;
        };
        const ring = recordOf([0.25, 0.5, 0.75, 1]);
        /** @type {any[]} */
        const seen = [];
        assert.equal(GL_COMMANDS.runCommands(/** @type {any} */ ({
            glLightfv: (/** @type {any[]} */ ...args)=>seen.push(args[2]),
        }), new Uint8Array(ring.buffer), [], ()=>{}), 1);
        assert.ok(seen[0] instanceof Float32Array, 'the floats as they were read, no array');
        assert.deepEqual([...seen[0]], [0.25, 0.5, 0.75, 1]);

        // Compiled into a list, the values are the list's: the next record,
        // read into the same floats, does not reach what the list plays.
        const { context } = logged();
        const made = context();
        made.glNewList(1, GL.COMPILE);
        GL_COMMANDS.runCommands(made, new Uint8Array(ring.buffer), [], ()=>{});
        made.glEndList();
        GL_COMMANDS.runCommands(made, new Uint8Array(recordOf([0, 0, 0, 0]).buffer), [], ()=>{});
        assert.deepEqual(made.glGetLightfv(GL.LIGHT0, GL.DIFFUSE), [0, 0, 0, 0]);
        made.glCallList(1);
        assert.deepEqual(made.glGetLightfv(GL.LIGHT0, GL.DIFFUSE), [0.25, 0.5, 0.75, 1]);
    });

test('a scalar parameter reaches the context as one value; a list keeps its own', ()=>{
    /** @param {number} value */
    const recordOf = value=>{
        const record = new Uint32Array(2 + 3);
        record.set([GL_COMMANDS.commandSlot('glLightf'), record.byteLength, GL.LIGHT0,
            GL.SPOT_EXPONENT]);
        new Float32Array(record.buffer, 4 * 4, 1)[0] = value;
        return new Uint8Array(record.buffer);
    };
    const { context } = logged();
    const made = context();
    made.glNewList(1, GL.COMPILE);
    GL_COMMANDS.runCommands(made, recordOf(5), [], ()=>{});
    made.glEndList();
    GL_COMMANDS.runCommands(made, recordOf(9), [], ()=>{});
    assert.deepEqual(made.glGetLightfv(GL.LIGHT0, GL.SPOT_EXPONENT), [9]);
    made.glCallList(1);
    assert.deepEqual(made.glGetLightfv(GL.LIGHT0, GL.SPOT_EXPONENT), [5],
        'the list plays the value it was given, not the next call\'s');
});

test('a ring run\'s pieces are its records while the run is played, a run inside it included',
    ()=>{
        const bytes = new Uint8Array(0x1000);
        const guest = portOver(bytes);
        /**
     * Three records at `at`, the middle one a draw: three pieces.
     *
     * @param {number} at @param {number} value
     */
        const ring = (at, value)=>{
            const words = new Uint32Array(bytes.buffer, at, 24);
            for (let k = 0; k < 3; k++)
            {
                words.set([GL_COMMANDS.commandSlot('glColor4f'), 24, value, value + 1, value + 2,
                    value + 3], k * 6);
            }
            return new GuestSpan(guest, at, 72);
        };
        /** @param {import('../internal/guest-span.js').BytePieces} pieces */
        const read = pieces=>Array.from({ length: pieces.count }, (_, k)=>[...guest.snapshot(
            /** @type {GuestSpan} */ (pieces.records).address + pieces.cuts[k * 2],
            pieces.cuts[k * 2 + 1] - pieces.cuts[k * 2])]);
        /** @type {number[][][]} */
        const played = [];
        let inner = /** @type {GuestSpan | null} */ (null);
        const context = {
            ringMarks: ()=>({ draws: [6, RING_HANDED], count: 2, written: 0 }),
            /** @param {import('../internal/guest-span.js').BytePieces} pieces */
            commands(pieces){
                const before = read(pieces);
                if (inner)
                {
                    const records = inner;
                    inner = null;
                    playRing(context, records, 0, { kept: 0, handed: 0, written: 0 });
                }
                assert.deepEqual(read(pieces), before,
                    'a run inside it leaves its pieces as they were');
                played.push(before);
                return pieces.count;
            },
        };
        const first = ring(0x100, 1);
        const second = ring(0x200, 9);
        const third = ring(0x300, 20);
        /** The pieces a run would be cut into, read off its bytes. @param {GuestSpan} records */
        const cut = records=>[[0, 24], [24, 48], [48, 72]].map(([from, to])=>
            [...guest.snapshot(records.address + from, to - from)]);
        inner = second;
        playRing(context, first, 0, { kept: 0, handed: 0, written: 0 });
        playRing(context, third, 0, { kept: 0, handed: 0, written: 0 });
        assert.deepEqual(played, [cut(second), cut(first), cut(third)],
            'each run played its own records, in the order they ran');
    });

test('a run of colour and vertex vectors reaches the context with no number boxed a call',
    async()=>{
        const context = /** @type {any} */ (createGlContext({ run: glRun,
            holds: roomy.api.hold }));
        context.attach({ width: 4, height: 4, doubleBuffered: false, depthBits: 24 });
        const names = ['glColor4fv', 'glNormal3fv', 'glTexCoord2fv', 'glColor3fv'];
        const records = new Uint32Array(names.length * 250 * 7);
        const floats = new Float32Array(records.buffer);
        let at = 0;
        for (let n = 0; n < 250; n++)
        {
            for (const name of names)
            {
                records[at] = GL_COMMANDS.commandSlot(name);
                records[at + 1] = 28;
                records[at + 2] = 0;
                floats.set([0.1 + n / 1000, 0.3, 0.7, 0.9], at + 3);
                at += 7;
            }
        }
        const bytes = new Uint8Array(records.buffer);
        const runs = ()=>GL_COMMANDS.runCommands(context, bytes, [], ()=>{});
        // Warm: what compiling and tiering the run makes is not the calls'.
        for (let round = 0; round < 5; round++)
        {
            assert.equal(runs(), 1000);
        }
        const made = await bytesAllocatedBy(runs, { within: 'opengl/commands.js', windows: 5 });
        // Three or four floats handed to a method found by its name, each boxed: 60 KB here.
        assert.ok(made < 4096, `${made} bytes for 1000 calls`);
        assert.deepEqual([...context.glGetFloatv(GL.CURRENT_COLOR)].map(v=>Math.round(v * 1000)),
            [349, 300, 700, 1000]);
    });
