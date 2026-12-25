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
import { createOpengl, declarationOf } from './exports.js';
import { GL_COMMANDS, PASSED, RING_HANDED, RING_KEPT, playPieces, playRing } from './commands.js';
import { GL } from './constants.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { argBytesOf } from '../../../system/signature.js';
import { glRun } from './run.fixture.js';
import { ByteWindow, GuestSpan } from '../internal/guest-span.js';
import { createGlContext } from './context.js';
import { createOpenglRoot } from './root.js';
import { LEFT_UNMADE } from '../d3d8/commands.js';
import { createModelRenderer } from './gpu-model.js';
import { createPort, observed } from '../../../system/port.js';
import { settledBytes } from './allocation.fixture.js';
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

/** The list forms the ring makes, by the scalar form an entry point makes, and how many it lists. */
const LIST_FORMS = /** @type {Record<string, [string, number]>} */ (Object.fromEntries(
    Object.entries({ glVertex4f: 4, glColor4f: 4, glTexCoord4f: 4, glNormal3f: 3,
        glClearColor: 4, glClearDepth: 1, glDepthRange: 2, glPolygonOffset: 2,
        glPolygonOffsetClamp: 3, glLineWidth: 1, glPointSize: 1, glTranslatef: 3, glRotatef: 4,
        glScalef: 3, glOrtho: 6, glFrustum: 6, glAlphaFunc: 1, glBlendColor: 4 })
        .map(([name, count])=>[`${name}v`, [name, count]])
        .concat([['glMultiTexCoord4fvARB', ['glMultiTexCoord4fARB', 4]]])));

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
                            // A list form is its scalar form (`glColor4fv` is `glColor4f`),
                            // and one that hands on to it is one call.
                            const [scalar, count] = LIST_FORMS[key] ?? [key, 0];
                            const list = args.at(-1);
                            log.push(count ? [scalar, ...args.slice(0, -1),
                                ...[...list].slice(0, count)] : [key, ...args.map(plain)]);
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

/**
 * Each call `named` picks, made by its export's handler and by a record with the same words:
 * the same calls on the context, with the same values.
 *
 * @param {ReturnType<typeof logged>} library @param {(name: string) => boolean} named
 * @param {(i: number) => number} wordAt  an argument that is no pointer, count or choice
 */
function compared({ bytes, log, table, context }, named, wordAt){
    const held = new Int32Array(bytes.buffer);
    // The records lying together in the memory, and in frames apart, copied to be read.
    const guests = [portOver(bytes), portOver(bytes, { placedWords: (address, count, into)=>{
        into.words = held;
        into.at = address / 4;
        return address / 4 + count <= held.length;
    } })];
    assert.deepEqual(guests.map(one=>one.placedWords(RING, 4, { words: held, at: 0 })),
        [false, true]);
    for (const [name, entry] of Object.entries(GL_COMMANDS.COMMANDS)
        .filter(([call])=>named(call)))
    {
        assert.ok(table[name], `${name} is an export`);
        assert.equal(argBytesOf({ sig: declarationOf(name) }), entry.args * 4,
            `${name} pops what its record holds`);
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
                    : count && i === count.arg ? 10
                        : count && i === entry.second ? DATA + (10 << count.shift - 1)
                            : wordAt(i)));
            const copied = choose
                ? choose.cases.find(([value])=>value === choice)?.[1] ?? choose.otherwise
                : count ? (args[entry.pointer ?? 0] === 0 ? 0 : args[count.arg] * (count.times ?? 1)
                    << count.shift)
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
            for (const guest of guests)
            {
                assert.equal(GL_COMMANDS.runCommands(context(),
                    new GuestSpan(guest, RING, record.byteLength), [], ()=>{}), 1);
                assert.deepEqual(log.splice(0).map(made=>made.map(arg=>(arg instanceof GuestSpan
                    ? [...guest.snapshot(arg.address, arg.length)] : arg))), direct,
                `${name}${choice ? ` (${choice})` : ''} from guest memory`);
            }
        }
    }
}

test('every call the ring carries is made as its entry point makes it', ()=>{
    const library = logged();
    const floats = new Float32Array(160).map((unused, i)=>i * 0.5 + 0.25);
    library.bytes.set(new Uint8Array(floats.buffer), DATA);
    compared(library, ()=>true, word);
    compared(library, name=>name === 'glTexEnvi',
        i=>[GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, 0x7ffffff0][i]);
    compared(library, name=>name === 'glTexParameteri',
        i=>[GL.TEXTURE_2D, GL.TEXTURE_BORDER_COLOR, 0x80000003][i]);
});

test('calls of fractions, bytes and vectors with seeded words are made as their entry points make'
    + ' them, not-a-number and a zero of either sign included', ()=>{
    let seed = 0x2f6e2b1;
    const next = ()=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 4 ^ seed << 13) >>> 0;
    };
    const SPECIAL = [0x7fc00000, 0x7f800001, 0xffc12345, 0x80000000, 0, 0x7f800000, 0xff800000, 1,
        0x3f800000, 0xffffffff];
    const any = ()=>(next() % 4 === 0 ? SPECIAL[next() % SPECIAL.length] : next());
    const library = logged();
    const view = new DataView(library.bytes.buffer);
    // What takes numbers rather than names of things and counts of them.
    const numbers = new RegExp('^gl(Color|Vertex[234]|TexCoord[234]|MultiTexCoord|Normal|Rotate'
        + '|Translate|Scale|Ortho|Frustum|ClearColor|ClearDepth|DepthRange|PolygonOffset|LineWidth'
        + '|PointSize|BlendColor|AlphaFunc|Uniform[1234][fi]$|Light|Fog|TexEnv|TexGen|LoadMatrix'
        + '|TexParameter|MultMatrix|Program(Env|Local))');
    for (let round = 0; round < 60; round++)
    {
        for (let k = 0; k < 160; k++)
        {
            view.setUint32(DATA + k * 4, any(), true);
        }
        compared(library, name=>numbers.test(name) && name !== 'glColorPointer'
            && name !== 'glColorMask', any);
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
    assert.equal(GL_COMMANDS.runCommands({
        glLightfv(/** @type {number} */ light, /** @type {number} */ name,
            /** @type {Float32Array} */ values)
        {
            assert.ok(values instanceof Float32Array);
            assert.deepEqual([light, name, ...values], [GL.LIGHT0, GL.SPOT_EXPONENT, 5.25]);
        },
    }, recordOf(5.25), [], ()=>assert.fail()), 1);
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
            ringMarks: ()=>({ draws: [6, RING_HANDED], count: 2, written: 0, writes: 0 }),
            leaves: ()=>{},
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

test('a call is left out for what the block keeps only where its routine keeps it', ()=>{
    const known = Object.entries(GL_COMMANDS.COMMANDS).filter(([, entry])=>entry.knownFrom);
    assert.deepEqual(known.filter(([, entry])=>entry.knownFrom !== 'twin' && !entry.mirror)
        .map(([name])=>name), []);
    // A name the table gained since says nothing, and is made.
    const silent = Object.entries(GL_COMMANDS.COMMANDS).filter(([, entry])=>!entry.knownFrom);
    for (const passed of [PASSED.unread, ...PASSED.bound])
    {
        assert.deepEqual(silent.filter(([name])=>passed[GL_COMMANDS.commandSlot(name)] !== 0), []);
    }
    // A run that writes into the buffer bound makes the binds of buffers, and of textures likewise.
    const bind = GL_COMMANDS.commandSlot('glBindBuffer');
    assert.deepEqual(PASSED.bound.map(passed=>passed[bind]), [1, 0, 1, 0]);
    assert.deepEqual(PASSED.bound.map(passed=>passed[GL_COMMANDS.commandSlot('glBindTexture')]),
        [1, 1, 0, 0]);
});

test('of the calls that choose a unit a run makes the last before each call that is made', ()=>{
    /** @param {string} name @param {number[]} args */
    const record = (name, ...args)=>[GL_COMMANDS.commandSlot(name), 8 + args.length * 4, ...args];
    const run = Uint32Array.from([
        ...record('glActiveTexture', 1), ...record('glDisable', 10),
        ...record('glActiveTexture', 2), ...record('glBindTexture', 20, 21),
        ...record('glActiveTexture', 3), ...record('glBindTexture', 20, 22),
        ...record('glDisable', 11), ...record('glDisable', 12),
        ...record('glActiveTexture', 4), ...record('glBindTexture', 20, 23),
    ]);
    /** @type {string[]} */
    const made = [];
    const context = {
        /** @param {number} unit */
        glActiveTextureARB: unit=>void made.push(`unit ${unit}`),
        /** @param {number} what */
        glDisable: what=>void made.push(`disable ${what}`),
    };
    assert.equal(GL_COMMANDS.runCommands(context, new Uint8Array(run.buffer), [],
        name=>assert.fail(name), 0, run.byteLength, PASSED.bound[0]), 10, 'each call counted once');
    assert.deepEqual(made, ['unit 1', 'disable 10', 'unit 3', 'disable 11', 'disable 12']);
});

/** The records a garbage test plays a run, and the runs it measures. */
const RECORDS = 64;
const ROUNDS = 100;

/**
 * A ring's run of `RECORDS` records of one call in guest memory, each with fractions of its
 * own where the call takes any; `head` its first arguments.
 *
 * @param {Uint8Array} bytes @param {ReturnType<typeof portOver>} guest
 * @param {string} name @param {readonly number[]} head
 */
function runOf(bytes, guest, name, head){
    const entry = GL_COMMANDS.COMMANDS[name];
    const doubles = /^gl(Ortho|Frustum|ClearDepth|DepthRange)$/.test(name);
    const copied = entry.bytes ?? entry.choose?.otherwise ?? (entry.count || entry.elements
        ? 64 : 0);
    const length = 8 + entry.args * 4 + copied;
    const view = new DataView(bytes.buffer);
    for (let n = 0, at = RING; n < RECORDS; n++, at += length)
    {
        /** @param {number} k */
        const value = k=>0.3 + k + n * 0.01;
        view.setUint32(at, GL_COMMANDS.commandSlot(name), true);
        view.setUint32(at + 4, length, true);
        for (let k = 0; k < entry.args + copied / 4; k++)
        {
            const place = at + 8 + k * 4;
            if (doubles)
            {
                view.setFloat64(place, value(k), true);
                k++;
            }
            else if (k < head.length)
            {
                view.setUint32(place, head[k], true);
            }
            else
            {
                view.setFloat32(place, value(k), true);
            }
        }
    }
    return new GuestSpan(guest, RING, length * RECORDS);
}

/**
 * The bytes a record of `span` leaves for the collector, played on `context` once warm.
 *
 * @param {any} context @param {GuestSpan} span
 */
async function garbageOf(context, span){
    const refused = ()=>{};
    const play = ()=>{
        for (let round = 0; round < ROUNDS; round++)
        {
            GL_COMMANDS.runCommands(context, span, [], refused);
        }
    };
    play();
    play();
    return await settledBytes(play, 4 * ROUNDS * RECORDS) / (ROUNDS * RECORDS);
}

test('no call the ring carries leaves anything for the collector on its way to the context',
    async()=>{
        const bytes = new Uint8Array(new SharedArrayBuffer(0x80000));
        const guest = portOver(bytes);
        /** @type {any} */
        const context = {};
        const any = new Proxy({}, { get: (_, key)=>{
            context[key] ??= ()=>0;
            return context[key];
        } });
        const names = Object.keys(GL_COMMANDS.COMMANDS);
        const heads = new Map(names.map(name=>{
            const { count, elements } = GL_COMMANDS.COMMANDS[name];
            // As many elements as the copy above holds.
            return [name, count ? Array.from({ length: count.arg + 1 },
                ()=>64 / (count.times ?? 1) >> count.shift)
                : elements ? Array.from({ length: elements.count + 1 }, ()=>8) : []];
        }));
        // Every call first, so its sites have met every method, as a game's have.
        for (let round = 0; round < 30; round++)
        {
            for (const name of names)
            {
                GL_COMMANDS.runCommands(round === 0 ? any : context,
                    runOf(bytes, guest, name, heads.get(name) ?? []), [], ()=>{});
            }
        }
        const left = [];
        for (const name of names)
        {
            const made = await garbageOf(context, runOf(bytes, guest, name,
                heads.get(name) ?? []));
            if (made > 4)
            {
                left.push(`${name} ${made.toFixed(0)}`);
            }
        }
        // glRotatef's four fractions each made a number (64 bytes), glLightfv's vector a view
        // and two lists (411), glUniform4f a list (250).
        assert.deepEqual(left, [], 'bytes a call');
    });

test('a call of fractions that moves the state it sets leaves nothing in the context', async()=>{
    const bytes = new Uint8Array(new SharedArrayBuffer(0x80000));
    const guest = portOver(bytes);
    const context = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold }));
    context.attach({ width: 4, height: 4, doubleBuffered: false, depthBits: 24 });
    const heads = /** @type {Record<string, number[]>} */ ({ glAlphaFunc: [GL.GREATER],
        glClearColor: [], glClearDepth: [], glDepthRange: [], glPolygonOffset: [],
        glPolygonOffsetClamp: [], glLineWidth: [], glPointSize: [], glTranslatef: [],
        glRotatef: [], glScalef: [], glOrtho: [], glFrustum: [], glLoadMatrixf: [],
        glMultMatrixf: [], glVertex3fv: [], glColor3f: [], glColor4f: [], glColor4fv: [],
        glNormal3f: [], glNormal3fv: [], glTexCoord2f: [], glTexCoord2fv: [] });
    const left = [];
    for (const [name, head] of Object.entries(heads))
    {
        const made = await garbageOf(context, runOf(bytes, guest, name, head));
        if (made > 8)
        {
            left.push(`${name} ${made.toFixed(0)}`);
        }
    }
    assert.deepEqual(left, [], 'bytes a call');
    assert.equal(context.glGetError(), GL.NO_ERROR);
    context.destroy();
});

test('a call of fractions in a display list, between glBegin and glEnd and in a core profile'
    + ' is what its entry point makes there', ()=>{
    /** @param {(context: any) => void} before @param {(context: any) => void} after */
    const state = (before, after, core = false)=>{
        /** @type {any[]} */
        const answers = [];
        for (const [form, [scalar, count]] of Object.entries(LIST_FORMS))
        {
            const answer = [true, false].map(listed=>{
                const context = /** @type {any} */ (createGlContext({ run: glRun,
                    holds: roomy.api.hold, ...(core
                        ? { version: { major: 3, minor: 2, flags: 0,
                            profile: GL.CONTEXT_CORE_PROFILE_BIT } } : {}) }));
                context.attach({ width: 4, height: 4, doubleBuffered: false, depthBits: 24 });
                before(context);
                const values = Array.from({ length: count }, (_, i)=>0.25 + i * 0.125);
                const head = scalar === 'glAlphaFunc' ? [GL.GREATER]
                    : scalar === 'glMultiTexCoord4fARB' ? [GL.TEXTURE0] : [];
                if (listed)
                {
                    const list = new Float64Array(8);
                    list.set(values);
                    context[form](...head, list);
                    // The list is filled again by the next call.
                    list.fill(9);
                }
                else
                {
                    context[scalar](...head, ...values);
                }
                after(context);
                const seen = [context.glGetError(), ...[GL.CURRENT_COLOR, GL.CURRENT_NORMAL,
                    GL.CURRENT_TEXTURE_COORDS, GL.COLOR_CLEAR_VALUE, GL.DEPTH_CLEAR_VALUE,
                    GL.DEPTH_RANGE, GL.POLYGON_OFFSET_FACTOR, GL.POLYGON_OFFSET_UNITS,
                    GL.POLYGON_OFFSET_CLAMP, GL.LINE_WIDTH, GL.POINT_SIZE, GL.ALPHA_TEST_REF,
                    GL.BLEND_COLOR, GL.ALPHA_TEST_FUNC, GL.MODELVIEW_MATRIX].map(query=>
                    [...context.glGetFloatv(query) ?? []])];
                context.destroy();
                return seen;
            });
            assert.deepEqual(answer[0], answer[1], form);
            answers.push(answer[0]);
        }
        return answers;
    };
    const plainly = state(()=>{}, ()=>{});
    const compiled = state(context=>context.glNewList(1, GL.COMPILE), context=>{
        context.glEndList();
        context.glCallList(1);
    });
    assert.deepEqual(compiled, plainly, 'a list plays what the call would have done');
    // A matrix call is refused between glBegin and glEnd and in a core profile; a colour is
    // taken between them.
    const forms = Object.keys(LIST_FORMS);
    const inBegin = state(context=>context.glBegin(GL.TRIANGLES), context=>context.glEnd());
    assert.equal(inBegin[forms.indexOf('glRotatefv')][0], GL.INVALID_OPERATION);
    assert.equal(inBegin[forms.indexOf('glColor4fv')][0], GL.NO_ERROR);
    const inCore = state(()=>{}, ()=>{}, true);
    assert.equal(inCore[forms.indexOf('glRotatefv')][0], GL.INVALID_OPERATION);
    assert.equal(inCore[forms.indexOf('glClearColorv')][0], GL.NO_ERROR);
});

test('a draw of the ring passed on to a twin leaves what one made here would: seeded state, errors,'
    + ' selection, lists, maps and what is read of the program\'s memory', ()=>{
    let seed = 0x51f0;
    const random = (/** @type {number} */ below)=>{
        seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x6d2b79f5 | 0;
        return ((seed ^ seed >>> 14) >>> 0) % below;
    };
    const slotOf = (/** @type {string} */ name)=>GL_COMMANDS.commandSlot(name);
    /** @param {string} name @param {number[]} args @param {number[]} [copied] */
    const record = (name, args, copied = [])=>Uint8Array.from(new Uint8Array(Uint32Array.of(
        slotOf(name), (2 + args.length + copied.length) * 4, ...args, ...copied).buffer));
    let passed = 0;
    const errors = new Set();
    for (let program = 0; program < 150; program++)
    {
        /** A side that draws elsewhere, and what it reads. @param {boolean} passes */
        const side = passes=>{
            const bytes = new Uint8Array(0x20000);
            /** @type {string[]} */
            const reads = [];
            const guest = createPort(observed(portOver(bytes), {
                read: (address, length)=>void reads.push(`${address}+${length}`) }));
            let next = 0x10000;
            const context = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold,
                gpu: /** @type {any} */ (createModelRenderer()), memory: { guest,
                    allocate: (/** @type {number} */ size)=>(next += size + 64) - size,
                    free: ()=>{} } }));
            context.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
            const { passedOn } = context;
            context.passedOn = (/** @type {any[]} */ ...args)=>{
                const elsewhere = passes && passedOn(...args);
                passed += elsewhere ? 1 : 0;
                return elsewhere;
            };
            const [vertices, indices, mapped, colours] = context.glGenBuffersARB(4);
            context.glBindBufferARB(GL.ARRAY_BUFFER, vertices);
            context.glBufferDataARB(GL.ARRAY_BUFFER, 4096, new Uint8Array(4096), GL.STATIC_DRAW);
            context.glVertexPointer(3, GL.FLOAT, 12, 0);
            context.glEnableClientState(GL.VERTEX_ARRAY);
            context.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, indices);
            context.glBufferDataARB(GL.ELEMENT_ARRAY_BUFFER, 64, new Uint8Array(64),
                GL.STATIC_DRAW);
            context.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, 0);
            const [framebuffer] = context.glGenFramebuffers(1);
            return { context, reads, bytes, mapped, indices, colours, framebuffer };
        };
        const sides = [side(true), side(false)];
        /** @param {(one: ReturnType<typeof side>) => any} does */
        const both = does=>{
            const [here, there] = sides.map(does);
            assert.deepEqual(here, there, `program ${program}`);
            return here;
        };
        let bound = false;
        for (let step = 0; step < 40; step++)
        {
            const roll = random(22);
            const mode = random(8) ? GL.TRIANGLES : 0x7777;
            const count = random(8) ? 3 : -1;
            /** @type {Uint8Array | null} */
            let made = null;
            if (roll < 5)
            {
                made = record('glDrawArrays', [mode, random(10) ? 0 : -1 >>> 0, count >>> 0]);
            }
            else if (roll < 12)
            {
                const type = random(8) ? GL.UNSIGNED_INT : GL.FLOAT;
                const copied = bound || count < 0 ? [] : [0, 1, 2];
                made = random(3) ? record('glDrawElements', [mode, count >>> 0, type,
                    bound ? 0 : 0x4000], copied)
                    : record('glDrawRangeElementsEXT', [mode, random(6) ? 0 : 9, 5, count >>> 0,
                        type, bound ? 0 : 0x4000], copied);
            }
            else if (roll === 12)
            {
                // Refused between glBegin and glEnd: the routines go by what is bound.
                bound = both(({ context, indices })=>{
                    context.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, bound ? 0 : indices);
                    return context.drawSources[1] !== 0;
                });
            }
            else if (roll === 13)
            {
                made = random(2) ? record('glBegin', [GL.TRIANGLES]) : record('glEnd', []);
            }
            else if (roll === 14)
            {
                const selecting = random(2) === 1;
                both(({ context })=>context.glRenderMode(selecting ? GL.SELECT : GL.RENDER));
            }
            else if (roll === 15)
            {
                const list = random(2) === 1;
                both(({ context })=>(list ? context.glNewList(1, GL.COMPILE)
                    : context.glEndList()));
            }
            else if (roll === 16)
            {
                const map = random(2) === 1;
                both(({ context, mapped })=>{
                    context.glBindBufferARB(GL.ARRAY_BUFFER, mapped);
                    if (map)
                    {
                        context.glBufferStorage(GL.ARRAY_BUFFER, 64, null, GL.MAP_WRITE_BIT
                            | GL.MAP_PERSISTENT_BIT);
                        context.glMapBufferRange(GL.ARRAY_BUFFER, 0, 64, GL.MAP_WRITE_BIT
                            | GL.MAP_PERSISTENT_BIT);
                    }
                    else
                    {
                        context.glUnmapBufferARB(GL.ARRAY_BUFFER);
                    }
                });
            }
            else if (roll === 17)
            {
                // One with nothing attached is incomplete, and a draw into it an error.
                const incomplete = random(2) === 1;
                both(({ context, framebuffer })=>context.bindFramebuffer(GL.FRAMEBUFFER,
                    incomplete ? framebuffer : 0, false));
            }
            else if (roll === 18)
            {
                // Six bytes apart, a colour array is one no renderer can bind.
                const stride = random(2) ? 6 : 4;
                both(({ context, colours })=>{
                    context.glBindBufferARB(GL.ARRAY_BUFFER, colours);
                    context.glBufferDataARB(GL.ARRAY_BUFFER, 4096, new Uint8Array(4096),
                        GL.STATIC_DRAW);
                    context.glColorPointer(4, GL.UNSIGNED_BYTE, stride, 0);
                    context.glEnableClientState(GL.COLOR_ARRAY);
                });
            }
            else
            {
                errors.add(both(({ context })=>context.glGetError()));
            }
            if (made)
            {
                const run = made;
                both(({ context })=>GL_COMMANDS.runCommands(context, run, [], ()=>{}));
            }
        }
        both(({ context })=>context.glGetError());
        both(({ context })=>context.glRenderMode(GL.RENDER));
        both(({ reads })=>reads);
        both(({ bytes })=>Buffer.from(bytes).toString('base64'));
        const asked = [GL.ARRAY_BUFFER_BINDING, GL.ELEMENT_ARRAY_BUFFER_BINDING,
            GL.CURRENT_COLOR, GL.LIST_INDEX, GL.RENDER_MODE];
        both(({ context })=>asked.map(name=>context.glGetIntegerv(name)));
    }
    assert.ok(passed > 300, `${passed} passed on`);
    assert.deepEqual([...errors].sort(), [GL.NO_ERROR, GL.INVALID_ENUM, GL.INVALID_VALUE,
        GL.INVALID_OPERATION, GL.INVALID_FRAMEBUFFER_OPERATION].sort());
});

/** A context that draws elsewhere, with a triangle's buffer bound and enabled. @param {any} [gpu] */
function drawingContext(gpu = createModelRenderer()){
    let next = 0x10000;
    const context = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold, gpu,
        memory: { guest: portOver(new Uint8Array(0x20000)),
            allocate: (/** @type {number} */ size)=>(next += size + 64) - size, free: ()=>{} } }));
    context.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    context.glBindBufferARB(GL.ARRAY_BUFFER, context.glGenBuffersARB(1)[0]);
    context.glBufferDataARB(GL.ARRAY_BUFFER, 64, new Uint8Array(64), GL.STATIC_DRAW);
    context.glVertexPointer(3, GL.FLOAT, 12, 0);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    return context;
}

/** @type {[string, (context: any)=>void, (context: any)=>void][]} */
const MADE_HERE = [
    ['while a display list is compiled', context=>context.glNewList(1, GL.COMPILE),
        context=>context.glEndList()],
    ['between glBegin and glEnd', context=>context.glBegin(GL.TRIANGLES),
        context=>context.glEnd()],
    ['while a buffer is mapped persistently', context=>{
        const bits = GL.MAP_WRITE_BIT | GL.MAP_PERSISTENT_BIT;
        context.glBindBufferARB(GL.ARRAY_BUFFER, context.glGenBuffersARB(1)[0]);
        context.glBufferStorage(GL.ARRAY_BUFFER, 64, null, bits);
        context.glMapBufferRange(GL.ARRAY_BUFFER, 0, 64, bits);
    }, context=>context.glUnmapBufferARB(GL.ARRAY_BUFFER)],
    ['into an incomplete framebuffer', context=>context.bindFramebuffer(GL.FRAMEBUFFER,
        context.glGenFramebuffers(1)[0], false),
    context=>context.bindFramebuffer(GL.FRAMEBUFFER, 0, false)],
];

for (const [when, enters, leaves] of MADE_HERE)
{
    test(`a draw of the ring is made on the engine's context ${when}, and passed on after`, ()=>{
        const context = drawingContext();
        assert.equal(context.passedOn(GL.TRIANGLES, 3), true);
        enters(context);
        assert.equal(context.passedOn(GL.TRIANGLES, 3), false);
        leaves(context);
        assert.equal(context.passedOn(GL.TRIANGLES, 3), true);
    });
}

test('a draw of the ring is made on the context of a run with no graphics worker', ()=>{
    assert.equal(drawingContext(null).passedOn(GL.TRIANGLES, 3), false);
});

test('selection and feedback record nothing, so a draw under them is passed on as any', ()=>{
    const context = drawingContext();
    for (const mode of [GL.SELECT, GL.FEEDBACK, GL.RENDER])
    {
        assert.equal(context.glRenderMode(mode), 0);
        assert.equal(context.passedOn(GL.TRIANGLES, 3), true);
        context.glDrawArrays(GL.TRIANGLES, 0, 3);
    }
    assert.equal(context.glRenderMode(GL.RENDER), 0, 'no hit was recorded');
});

test('a run with a long draw named by its address makes every call after it, however its records'
    + ' are lent: a view of them, a span of the program\'s memory, and one read by its place in the'
    + ' ring\'s', ()=>{
    const bytes = new Uint8Array(0x8000);
    const guest = portOver(bytes);
    const RING_AT = 0x1000;
    // Read before what the span has: a run is seldom the ring's first.
    const PLACE = 0x340;
    const indices = Array.from({ length: 600 }, (_, k)=>k % 7);
    /** @param {string} name @param {number[]} args @param {number[]} [copied] */
    const record = (name, args, copied = [])=>[GL_COMMANDS.commandSlot(name),
        (2 + args.length + copied.length) * 4, ...args, ...copied];
    const before = record('glBindBufferARB', [GL.ARRAY_BUFFER, 3]);
    const draw = record('glDrawElements', [GL.TRIANGLES, 600, GL.UNSIGNED_INT, 0x4000], indices);
    const words = [...before, ...draw, ...record('glBindBufferARB', [GL.ARRAY_BUFFER, 4]),
        ...record('glDrawElements', [GL.TRIANGLES, 600, GL.UNSIGNED_INT, 0x5000], indices),
        ...record('glBindBufferARB', [GL.ARRAY_BUFFER, 5])];
    new Uint32Array(bytes.buffer, RING_AT + PLACE, words.length).set(words);
    const second = before.length + draw.length + before.length;
    const ring = bytes.subarray(RING_AT);
    const lent = {
        'a view': ()=>ring.subarray(PLACE, PLACE + words.length * 4),
        'a span': ()=>new GuestSpan(guest, RING_AT + PLACE, words.length * 4),
        'a span by its place': ()=>new GuestSpan(guest, RING_AT + PLACE, words.length * 4, ring,
            PLACE),
    };
    for (const how of [RING_KEPT, RING_HANDED])
    {
        for (const byAddress of [true, false])
        {
            for (const [name, records] of Object.entries(lent))
            {
                /** @type {any[]} */
                const log = [];
                /** @type {string[]} */
                const refused = [];
                const context = /** @type {any} */ ({
                    ringMarks: ()=>({ draws: [before.length, how, second, how], count: 4,
                        written: 0, writes: 0 }),
                    leaves: ()=>{},
                    passedOn: ()=>false,
                    ringIndices: ()=>0,
                    ringByAddress: ()=>byAddress,
                    keepRing: ()=>null,
                    glBindBufferARB: (/** @type {number[]} */ ...args)=>void log.push(args),
                    glDrawElements: (/** @type {number[]} */ ...args)=>void log.push(
                        ['draw', ...args.slice(0, 3)]),
                    commands: (/** @type {any} */ pieces, /** @type {any} */ copies)=>playPieces(
                        context, pieces, copies, call=>void refused.push(call)),
                });
                const made = playRing(context, records(), 0, { kept: 0, handed: 0, written: 0 });
                const drawn = ['draw', GL.TRIANGLES, 600, GL.UNSIGNED_INT];
                assert.deepEqual([made, refused, log], [5, [], [[GL.ARRAY_BUFFER, 3],
                    drawn, [GL.ARRAY_BUFFER, 4], drawn,
                    [GL.ARRAY_BUFFER, 5]]], `${name}, ${how === RING_KEPT ? 'kept' : 'handed'}`);
            }
        }
    }
});

test('a run whose rest is left unmade is a loss, said by a root whose twin draws as well', ()=>{
    for (const model of [false, true])
    {
        /** @type {any[]} */
        const said = [];
        const tell = (/** @type {any[]} */ ...what)=>void said.push(what);
        const root = createOpenglRoot({ run: glRun, holds: roomy.api.hold, model,
            ...model ? { refusedRun: tell } : { divergence: tell } });
        const context = root.CreateContext({});
        const clear = [GL_COMMANDS.commandSlot('glClearStencil'), 12, 7];
        const words = Uint32Array.from([...clear, 0xffff, 12, 0, ...clear]);
        playRing(context, new Uint8Array(words.buffer), 0, { kept: 0, handed: 0, written: 0 });
        assert.deepEqual([...context.glGetIntegerv(GL.STENCIL_CLEAR_VALUE) ?? []], [7]);
        assert.deepEqual(said, [[LEFT_UNMADE, 'loss']]);
        root.close();
    }
});
