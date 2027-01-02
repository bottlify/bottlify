/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ringStateOf } from '../seam/ring-state.fixture.js';
import { test } from 'node:test';
import { GuestSpan } from '../internal/guest-span.js';
import { portOver } from '../../memory/pointers.fixture.js';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { loopbackDirect3D } from './loopback.js';
import { SWEEP_SLICE, createPlayer } from './replay.js';
import { bytesMadeIn } from '../opengl/allocation-by-file.fixture.js';
import { OP, SECTION, WAIT, createReader } from './wire.js';
import { answeredByRenderer, playedDirect3D, recordedDirect3D } from './direct3d.js';
import { createReceiver, createSender } from './channel.js';
import { CALLS_BYTES, REPLIES_BYTES, createRingMemory } from './ring.js';
import { carriedTo, nothingWrittenBack } from './ring-fixtures.js';
import { writerOverRing } from './wire.fixture.js';
import { sharedGuest } from './lending.fixture.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK } from '../d3d9/constants.js';
import { D3DCLEAR, D3DFMT_INDEX, D3DLOCK, D3DPT, D3DRS, D3DSBT, D3DTS } from '../d3d8/constants.js';
import { D3DQUERYTYPE, createDirect3D9 } from '../d3d9/device.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { commandSlot } from '../d3d9/commands.js';
import { D3D8_COMMANDS } from '../d3d8/commands.js';
import { createReferenceCount } from '../d3d9/resources.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import v8 from 'node:v8';
import vm from 'node:vm';

const RAM_BASE = 0x40000000;

/**
 * A Direct3D root recorded on this side and played across a root's rings, both
 * over one program memory in a run's memory (`sharedGuest`): what a call hands
 * the played side is lent where it lies.
 *
 * @param {(services: any) => any} factory  the recorded side's
 * @param {Object} [options]
 * @param {(services: any) => any} [options.played]  the played side's factory
 * @param {boolean} [options.held]  Hold the calls until pump.
 * @param {object} [options.services]  what the recorded root is given besides
 * @param {(played: any) => any} [options.wrap]  the played root as the rings see it
 * @param {(...said: any[]) => void} [options.divergence]  what the played side says
 */
async function carried(factory, options = {}){
    const shared = await sharedGuest({ ramBytes: 4 << 20, base: RAM_BASE });
    let next = RAM_BASE + (1 << 20);
    const memory = { guest: shared.guest, allocate: (/** @type {number} */ bytes)=>{
        const at = next;
        next += bytes + 0x100;
        return at;
    } };
    const played = playedDirect3D(options.played ?? factory, { ...deviceRooms(), ...memory,
        writeBack: nothingWrittenBack, borrower: shared.borrower,
        divergence: options.divergence });
    const { sender, pump } = carriedTo(options.wrap ? options.wrap(played) : played,
        { lending: shared.lent, held: options.held });
    const d3d = recordedDirect3D(factory, { ...deviceRooms(), ...memory, watchWrites: null,
        ...options.services,
        holdPages: shared.holdPages }, sender);
    return { d3d, sender, shared, ram: shared.ram, pump };
}

/**
 * A root of a device's shape, small enough to see through: each side's
 * services and what its objects saw are kept in `sides`, which side each is
 * by `played` (the played one is made first).
 *
 * @param {any[]} sides
 */
function toy(sides){
    return (/** @type {any} */ services)=>{
        const side = { services, played: services.backend !== undefined,
            seen: /** @type {any[]} */ ([]), counted: /** @type {WeakRef<any>[]} */ ([]), looks: 0,
            fills: /** @type {(() => void)[]} */ ([]) };
        sides.push(side);
        return {
            /** @param {GuestSpan | Uint8Array} shader @param {{ thing?: any }} out */
            CreateVertexShader(shader, out){
                const bytes = shader instanceof GuestSpan
                    ? shader.guest.u32(shader.address) : new DataView(shader.buffer,
                        shader.byteOffset, shader.length).getUint32(0, true);
                out.thing = {
                    Touch(){
                        side.seen.push(bytes);
                        return D3D_OK;
                    },
                };
                return D3D_OK;
            },
            /** @param {{ thing?: any }} out */
            CreateThing(out){
                const base = services.allocate(16);
                out.thing = {
                    base,
                    /** @param {{ pBits?: number }} locked */
                    Lock(locked){
                        locked.pBits = base;
                        return D3D_OK;
                    },
                    Unlock(){
                        side.seen.push([...services.guest.snapshot(base, 4)]);
                        return D3D_OK;
                    },
                    /** @param {{ pBits?: number }} locked @param {any} rect @param {number} flags */
                    LockRect(locked, rect, flags){
                        void rect;
                        void flags;
                        locked.pBits = base;
                        return D3D_OK;
                    },
                    UnlockRect: ()=>D3D_OK,
                    /** @param {number} level @param {{ surface?: any }} handed */
                    GetSurfaceLevel(level, handed){
                        void level;
                        handed.surface = null;
                        return D3D_OK;
                    },
                    release: ()=>0,
                    // A lock whose address the played device answers later, as
                    // a render target's does: none is known when it is recorded.
                    /** @param {{ pBits?: number }} locked @param {any} rect @param {number} flags */
                    LockRectAnswered(locked, rect, flags){
                        void locked;
                        void rect;
                        void flags;
                        return D3D_OK;
                    },
                    // What the played device holds there; the recorded one
                    // reads nothing, which would send the bytes itself.
                    Peek(){
                        if (side.played)
                        {
                            side.seen.push([...services.guest.snapshot(base, 4)]);
                        }
                        return D3D_OK;
                    },
                    /** @param {{ create: () => number }} gdi */
                    MakeDc(gdi){
                        side.seen.push(gdi.create());
                        return D3D_OK;
                    },
                };
                return D3D_OK;
            },
            /** One that hands out an object and asks a service. @param {{ create: () => number }} gdi @param {{ dc?: number }} out */
            GetContext(gdi, out){
                out.dc = gdi.create();
                return D3D_OK;
            },
            /** @param {{ thing?: any }} out */
            CreateCounted(out, owned = false){
                // One its device owns starts at zero and lives on there, as an
                // implicit swap chain does.
                const count = createReferenceCount({ implicit: owned,
                    onLastRef: ()=>side.seen.push('gone') });
                // Watched, never held: what keeps one alive is the test's question.
                side.counted.push(new WeakRef(count));
                out.thing = {
                    counter: count,
                    get refCount(){
                        return count.value;
                    },
                    get destroyed(){
                        side.looks++;
                        return count.destroyed;
                    },
                    Touch: ()=>D3D_OK,
                    reachable: ()=>!count.destroyed,
                    diagnostics: ()=>({ played: side.played }),
                    addRef: ()=>count.addRef(),
                    release: ()=>count.release(),
                };
                return D3D_OK;
            },
            /** Two of one count, as a texture and a level of it. @param {{ thing?: any }} out */
            CreateWhole(out){
                const count = Object.assign(createReferenceCount(), { shared: true });
                const shared = { counter: count, addRef: ()=>count.addRef(),
                    release: ()=>count.release(), get refCount(){
                        return count.value;
                    }, get destroyed(){
                        return count.destroyed;
                    } };
                const thing = Object.create(shared);
                const part = Object.create(shared);
                /** @param {{ part?: any }} handed */
                thing.GetPart = handed=>{
                    count.addRef();
                    handed.part = part;
                    return D3D_OK;
                };
                side.counted.push(new WeakRef(thing), new WeakRef(part));
                out.thing = thing;
                return D3D_OK;
            },
            /** One with no count, which a call of its own ends, as an OpenGL context is. */
            CreateUncounted(/** @type {{ thing?: any }} */ out){
                let destroyed = false;
                out.thing = {
                    get destroyed(){
                        return destroyed;
                    },
                    Touch: ()=>D3D_OK,
                    destroy(){
                        destroyed = true;
                    },
                };
                side.counted.push(new WeakRef(out.thing));
                return D3D_OK;
            },
            /** @param {number} from @param {number} to */
            Copy(from, to){
                services.guest.setBytes(to, services.guest.snapshot(from, 4));
                return D3D_OK;
            },
            /** @param {{ value?: number }} out */
            GetData(out){
                out.value = side.played ? 7 : 1;
                return side.played ? 'played' : 'recorded';
            },
            Present(){
                return side.played ? Promise.resolve(D3D_OK) : D3D_OK;
            },
            /**
             * Fills what it is given later, when the test settles it: an
             * answer still to come that keeps a view of its batch.
             *
             * @param {Uint8Array} bytes
             */
            Fill(bytes){
                if (!side.played)
                {
                    return D3D_OK;
                }
                return new Promise(resolve=>side.fills.push(()=>{
                    bytes.fill(9);
                    resolve(bytes.length);
                }));
            },
        };
    };
}

/**
 * The program's memory as a toy test writes it: a store waits on the holds over
 * it first, as the program's does.
 *
 * @param {Awaited<ReturnType<typeof sharedGuest>>} shared
 */
const programRam = shared=>({
    /** @param {ArrayLike<number>} values @param {number} at */
    set(values, at){
        shared.writing(at, values.length);
        shared.ram.set(values, at);
    },
    /** @param {number} from @param {number} to */
    subarray: (from, to)=>shared.ram.subarray(from, to),
});

/** A toy root through the loopback, over a guest memory of its own. */
async function toyLoop(){
    /** @type {any[]} */
    const sides = [];
    const shared = await sharedGuest({ ramBytes: 1 << 16 });
    let next = 0x100;
    const root = loopbackDirect3D(toy(sides), { ...deviceRooms(), backend: {}, watchWrites: null,
        allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += bytes;
            return at;
        },
        guest: shared.guest,
    }, shared);
    return { root, ram: programRam(shared), recorded: sides.find(side=>!side.played),
        played: sides.find(side=>side.played) };
}

/**
 * A toy root whose calls cross a port the test empties itself, over a shared
 * guest memory: what its calls hand the played side is lent where it lies.
 */
async function toyAcross(){
    /** @type {any[]} */
    const sides = [];
    const shared = await sharedGuest({ ramBytes: 1 << 16 });
    let next = 0x100;
    const services = {
        backend: {},
        allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += bytes;
            return at;
        },
        guest: shared.guest,
    };
    const played = playedDirect3D(toy(sides), { ...deviceRooms(), ...services,
        writeBack: nothingWrittenBack, borrower: shared.borrower });
    /** What the played side said back. @type {any[]} */
    const said = [];
    /** What each batch's read answered: the look at objects at zero it made, if it made one. */
    const swept = /** @type {(number | undefined)[]} */ ([]);
    /**
     * @param {ArrayBufferLike} buffer
     * @param {(call: any) => boolean | void} each @param {number} [length] @param {number} [start]
     */
    const read = (buffer, each, length, start)=>{
        const answered = played.read(buffer, each, length, start);
        swept.push(answered);
        return answered;
    };
    const reading = { ...played, read };
    const { sender, pump } = carriedTo(reading, { later: ()=>{}, held: true,
        lending: shared.lent,
        on: { failed: message=>said.push({ type: 'failed', message }) } });
    let views = 0;
    const root = recordedDirect3D(toy(sides), { ...deviceRooms(), ...services, watchWrites: null,
        guest: { ...services.guest,
            /** @param {number} address @param {number} length */
            view(address, length){
                views++;
                return services.guest.view(address, length);
            },
        },
        holdPages: shared.holdPages }, sender);
    return {
        root, ram: programRam(shared), sender, said, swept, views: ()=>views,
        played: sides.find(side=>side.played),
        /** The played side plays what was sent. */
        play(){
            sender.flush();
            pump();
        },
    };
}

test('a lend made ahead of the call that reads it is only noted: nothing of the root is reached'
    + ' and nothing is begun while the program\'s thread may wait on the read', ()=>{
    // The program's thread waits on the played side only for a lend being
    // read (`lending.js`), and the keeper may be on that thread: a read that
    // reached the device - its scratches, its holds, its texels - could ask
    // the keeper for room and wait on the thread waiting on it.
    const root = new Proxy({}, { get: (_, key)=>{
        throw new Error(`the root reached for ${String(key)} while a lend was noted`);
    } });
    /** @type {number[][]} */
    const ahead = [];
    const unbegun = ()=>assert.fail('begun before a read reached it');
    const player = createPlayer({ root, lend: { take: unbegun, inPlace: unbegun,
        owed: unbegun, takeUpOwed: ()=>{},
        ahead: (slot, address, length)=>void ahead.push([slot, address, length]) } });
    const writer = writerOverRing();
    writer.u8(OP.LENT);
    writer.u32(1);
    writer.address(0x100);
    writer.u32(4);
    writer.whole(3);
    const { buffer, length } = writer.give();
    createReader({ ref: unbegun, service: unbegun }).read(buffer, player.play, length);
    assert.deepEqual(ahead, [[3, 0x100, 4]]);
});

test('bytes lent to the played side are what the program wrote before the unlock, though it'
    + ' locks and writes them again before they are played', async()=>{
    const { root, ram, sender, played, play } = await toyAcross();
    /** @type {{ thing?: any }} */
    const out = {};
    root.CreateThing(out);
    const thing = out.thing;
    /** @type {{ pBits?: number }} */
    const locked = {};
    thing.LockRect(locked, null, 0);
    const at = /** @type {number} */ (locked.pBits);
    ram.set([1, 2, 3, 4], at);
    thing.UnlockRect();
    thing.Peek();
    thing.LockRect(locked, null, 0);
    ram.set([5, 6, 7, 8], at);
    thing.UnlockRect();
    thing.Peek();
    play();
    assert.deepEqual(played.seen, [[1, 2, 3, 4], [5, 6, 7, 8]]);
    const figures = sender.lender?.diagnostics();
    assert.deepEqual({ lent: figures?.lent, lentBytes: sender.lentBy().unlocked,
        stashed: figures?.stashed, waited: figures?.waited },
    { lent: 2, lentBytes: 32, stashed: 1, waited: 0 });
});

test('the bytes lent to the played side are counted by what lent them: an unlock, what the device'
    + ' wrote in guest memory', async()=>{
    const { root, ram, sender, play, views } = await toyAcross();
    /** @type {{ thing?: any }} */
    const out = {};
    root.CreateThing(out);
    /** @type {{ thing?: any }} */
    const source = {};
    root.CreateThing(source);
    /** @type {{ pBits?: number }} */
    const locked = {};
    out.thing.Lock(locked);
    ram.set([1, 2, 3, 4], /** @type {number} */ (locked.pBits));
    out.thing.Unlock();
    source.thing.LockRect(locked, null, 0);
    ram.set([5, 6, 7, 8], /** @type {number} */ (locked.pBits));
    source.thing.UnlockRect();
    source.thing.Peek();
    root.Copy(source.thing.base, out.thing.base);
    play();
    // Two unlocks of 16 bytes each, and the four bytes the copy wrote.
    assert.deepEqual(sender.lentBy(), { unlocked: 32, writes: 4 });
    assert.equal(views(), 0, 'lending an address and length needs no view of the bytes');
});

test('a played object the program no longer counts is not held by the player', async()=>{
    // A program that makes and drops buffers by the ten thousand while it
    // loads had every one held by the played side for the rest of the run.
    const { root, played, play } = await toyAcross();
    for (let made = 0; made < 32; made++)
    {
        /** @type {{ thing?: any }} */
        const out = {};
        root.CreateCounted(out);
        assert.equal(out.thing.release(), 0);
    }
    /** @type {{ thing?: any }} */
    const kept = {};
    root.CreateCounted(kept);
    // At a count of zero and not destroyed -- a level its texture owns -- the
    // program may still call it through the pointer it kept.
    /** @type {{ thing?: any }} */
    const owned = {};
    root.CreateCounted(owned, true);
    owned.thing.Touch();
    play();
    await new Promise(resolve=>setImmediate(resolve));
    v8.setFlagsFromString('--expose-gc');
    /** @type {() => void} */ (vm.runInNewContext('gc'))();
    const alive = played.counted.filter((/** @type {WeakRef<object>} */ one)=>one.deref());
    assert.equal(alive.length, 2, 'only the one still counted and the one still owned');
    kept.thing.addRef();
    owned.thing.addRef();
    play();
    assert.deepEqual(alive.map((/** @type {WeakRef<any>} */ one)=>one.deref().value), [2, 1], 'and calls still reach them');
});

test('a texture and its level are let go of by the player together, whichever goes last', async()=>{
    // The call that ends the count names one of them, and none names the other again: every
    // texture whose level a program took stayed on the graphics thread for the rest of the run.
    const { root, played, play } = await toyAcross();
    for (let made = 0; made < 32; made++)
    {
        /** @type {{ thing?: any }} */
        const out = {};
        /** @type {{ part?: any }} */
        const handed = {};
        root.CreateWhole(out);
        out.thing.GetPart(handed);
        const [first, last] = made % 2 ? [out.thing, handed.part] : [handed.part, out.thing];
        assert.equal(first.release(), 1);
        assert.equal(last.release(), 0);
    }
    // The reader holds the last call's arguments.
    root.CreateCounted({});
    play();
    played.counted.pop();
    await new Promise(resolve=>setImmediate(resolve));
    v8.setFlagsFromString('--expose-gc');
    /** @type {() => void} */ (vm.runInNewContext('gc'))();
    assert.equal(played.counted.length, 64);
    assert.equal(played.counted.filter((/** @type {WeakRef<object>} */ one)=>one.deref()).length, 0);
});

test('a frame\'s look at the objects at a count of zero takes up a slice of them, the next '
    + 'going on where it stopped', async()=>{
    // A texture's levels sit at zero for as long as it lives: a program
    // holding thousands had the worker look at every one, every frame.
    const { root, played, play } = await toyAcross();
    for (let made = 0; made < 3 * SWEEP_SLICE; made++)
    {
        /** @type {{ thing?: any }} */
        const out = {};
        root.CreateCounted(out, true);
        out.thing.Touch();
    }
    play();
    played.looks = 0;
    root.Present();
    play();
    assert.ok(played.looks <= SWEEP_SLICE + 1,
        `one look took up ${played.looks} of ${3 * SWEEP_SLICE}`);
    assert.ok(played.looks >= SWEEP_SLICE, 'and a whole slice');
});

test('a played call does not look at its object\'s count again until a reference is taken or'
    + ' given back', async()=>{
    // A setter played alone spent a quarter of its time asking its object for its count.
    const { root, played, play } = await toyAcross();
    for (const owned of [false, true])
    {
        /** @type {{ thing?: any }} */
        const out = {};
        root.CreateCounted(out, owned);
        out.thing.Touch();
        play();
        played.looks = 0;
        for (let call = 0; call < 100; call++)
        {
            out.thing.Touch();
        }
        play();
        // One batch in 64 looks at the objects at zero, whatever was called.
        assert.ok(played.looks <= 1, `${played.looks} looks in 100 calls`);
        out.thing.addRef();
        play();
        assert.ok(played.looks > 0, 'a reference taken is looked at');
    }
});

test('a played object with no count is let go of by the call that ends it', async()=>{
    const { root, played, play } = await toyAcross();
    // The one ended first: the reader holds the last call's arguments.
    for (const ended of [true, false])
    {
        /** @type {{ thing?: any }} */
        const out = {};
        root.CreateUncounted(out);
        out.thing.Touch();
        play();
        if (ended)
        {
            out.thing.destroy();
            play();
        }
    }
    await new Promise(resolve=>setImmediate(resolve));
    v8.setFlagsFromString('--expose-gc');
    /** @type {() => void} */ (vm.runInNewContext('gc'))();
    assert.deepEqual(played.counted.map((/** @type {WeakRef<object>} */ one)=>
        one.deref() !== undefined), [false, true], 'the one that lives, and not the one ended');
});

test('a played object collected after it was destroyed is answered as unreachable', async()=>{
    // The bridge asks again whether an interface it held at a count of zero
    // can still be called; asked of a slot the player had emptied, the call
    // stopped the played device.
    const { root, played, play, said } = await toyAcross();
    /** @type {{ thing?: any }} */
    const out = {};
    root.CreateCounted(out);
    assert.equal(out.thing.release(), 0);
    play();
    await new Promise(resolve=>setImmediate(resolve));
    v8.setFlagsFromString('--expose-gc');
    /** @type {() => void} */ (vm.runInNewContext('gc'))();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(played.counted[0].deref(), undefined, 'collected on the played side');
    out.thing.reachable();
    play();
    assert.deepEqual(said.filter(message=>message.type === 'failed'), []);
});

test('a played object collected after it was destroyed reports no diagnostics', async()=>{
    // A layer reports on the last device it made; a program that made one
    // only to ask what it can do and released it stopped the played device.
    const { root, played, play, said } = await toyAcross();
    /** @type {{ thing?: any }} */
    const out = {};
    root.CreateCounted(out);
    assert.equal(out.thing.release(), 0);
    play();
    await new Promise(resolve=>setImmediate(resolve));
    v8.setFlagsFromString('--expose-gc');
    /** @type {() => void} */ (vm.runInNewContext('gc'))();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(played.counted[0].deref(), undefined, 'collected on the played side');
    out.thing.diagnostics();
    play();
    assert.deepEqual(said.filter(message=>message.type === 'failed'), [],
        'stopped the played device before');
});

test('one method called on many objects of a kind defines its structures\' shapes once', async()=>{
    // Kept per object, every buffer a level made sent its Lock's shape again,
    // and both sides' tables of shapes grew with every buffer.
    const { root, sender, play } = await toyAcross();
    const make = ()=>{
        /** @type {{ thing?: any }} */
        const out = {};
        root.CreateThing(out);
        play();
        return out.thing;
    };
    /** @param {any} thing */
    const lockCost = thing=>{
        // A structure with members, as the seam's are when they cross.
        /** @type {{ pBits?: number }} */
        const locked = { pBits: 0 };
        const before = sender.sent().bytes;
        thing.Lock(locked);
        play();
        return sender.sent().bytes - before;
    };
    const first = make();
    lockCost(first);
    const again = lockCost(first);
    assert.equal(lockCost(make()), again, 'a new object\'s lock costs what a known one\'s does');
});

test('the bytes of the batches are counted by the method whose record they are', async()=>{
    const { root, ram, sender, play } = await toyAcross();
    /** @type {{ thing?: any }} */
    const out = {};
    root.CreateThing(out);
    /** @type {{ pBits?: number }} */
    const locked = {};
    for (let round = 0; round < 3; round++)
    {
        out.thing.Lock(locked);
        ram.set([1, 2, 3, 4], /** @type {number} */ (locked.pBits));
        out.thing.Unlock();
    }
    play();
    const counted = Object.fromEntries(sender.methodBytes().map(({ name, count, bytes })=>[name,
        { count, carries: bytes > 0 }]));
    assert.deepEqual(counted.Unlock, { count: 3, carries: true });
    assert.deepEqual(counted.Lock, { count: 3, carries: true });
    const unlock = /** @type {any} */ (sender.methodBytes().find(entry=>entry.name === 'Unlock'));
    assert.ok(unlock.bytes < 3 * 64,
        `its records hold where the bytes lie, not them: ${unlock.bytes}`);
});

test('a draw lends a texture named twice and also bound once, leaving the others pending',
    async()=>{
        const { d3d, sender } = await carried(services=>{
            /** @type {any[]} */
            const boundTextures = [];
            return {
                boundTextures,
                appliesStateBlocks: D3D8_COMMANDS.appliesBlocks,
                commands: ()=>1,
                /** @param {{ texture?: any }} out */
                CreateTexture(out){
                    const base = services.allocate(16);
                    out.texture = {
                        /** @param {{ pBits?: number }} locked */
                        LockRect(locked){
                            locked.pBits = base;
                            return D3D_OK;
                        },
                        UnlockRect: ()=>D3D_OK,
                        release: ()=>0,
                    };
                    return D3D_OK;
                },
                /** @param {{ block?: any }} out */
                CreateStateBlock(out){
                    out.block = { Apply: ()=>D3D_OK, release: ()=>0 };
                    return D3D_OK;
                },
                /** @param {any} texture */
                SetTexture(texture){
                    boundTextures[0] = texture;
                    return D3D_OK;
                },
                Draw: ()=>D3D_OK,
            };
        });
        const make = ()=>{
            /** @type {{ texture?: any }} */
            const out = {};
            d3d.CreateTexture(out);
            out.texture.LockRect({}, null, 0);
            out.texture.UnlockRect();
            return out.texture;
        };
        const first = make();
        const second = make();
        d3d.SetTexture(first);
        d3d.Draw([first, first]);
        assert.equal(sender.lentBy().unlocked, 16);
        d3d.Draw([]);
        assert.equal(sender.lentBy().unlocked, 16);
        d3d.SetTexture(second);
        d3d.Draw([]);
        assert.equal(sender.lentBy().unlocked, 32);

        // A D3D8 block can bind a third texture by token alone. The upload
        // must precede the run even if a command straddles physical frames.
        make();
        const guest = portOver(new Uint8Array(0x2000));
        guest.contiguous = ()=>null;
        guest.set32(0xffe, D3D8_COMMANDS.commandSlot('ApplyStateBlock'));
        guest.set32(0x1002, 12);
        guest.set32(0x1006, 7);
        const run = new GuestSpan(guest, 0xffe, 12);
        assert.equal(d3d.commands(run), 1);
        assert.equal(sender.lentBy().unlocked, 48);

        // A D3D9 run names its block among its objects: one that names a texture sends that
        // one's bytes, and with a block among them whatever waits goes.
        const third = make();
        make();
        make();
        assert.equal(d3d.commands(new Uint8Array(0), [null, third, third]), 1);
        assert.equal(sender.lentBy().unlocked, 64);
        /** @type {{ block?: any }} */
        const out = {};
        d3d.CreateStateBlock(out);
        assert.equal(d3d.commands(new Uint8Array(0), [first, out.block]), 1);
        assert.equal(sender.lentBy().unlocked, 96);
    });

test('a pending lock keeps its widest extent before and after a second address', async()=>{
    const { d3d, sender } = await carried(services=>{
        let base = 0;
        return {
            SetStorage(){
                base = services.allocate(64);
                return D3D_OK;
            },
            /** @param {{ pBits?: number, Pitch?: number }} out @param {number} offset */
            LockRect(out, offset){
                out.pBits = base + offset;
                out.Pitch = 4;
                return D3D_OK;
            },
            UnlockRect: ()=>D3D_OK,
            Draw: ()=>D3D_OK,
        };
    });
    d3d.SetStorage();
    /** @param {number} at @param {number} rows */
    const write = (at, rows)=>{
        d3d.LockRect({}, at, { top: 0, bottom: rows }, 0);
        d3d.UnlockRect();
    };
    write(0, 3);
    write(0, 1);
    write(32, 2);
    write(32, 3);
    write(0, 2);
    d3d.Draw();
    assert.equal(sender.lentBy().unlocked, 24);
    write(32, 1);
    d3d.Draw();
    assert.equal(sender.lentBy().unlocked, 28);
});

test('reusing a freed block does not lend old unlocks at its base or inside it', async()=>{
    const base = RAM_BASE + 0x100;
    const { d3d, sender } = await carried(services=>{
        let storage = 0;
        return {
            SetStorage(){
                if (storage)
                {
                    services.free?.(storage);
                }
                storage = services.allocate(16);
                return D3D_OK;
            },
            /** @param {{ pBits?: number }} out @param {number} offset */
            LockRect(out, offset){
                out.pBits = storage + offset;
                return D3D_OK;
            },
            UnlockRect: ()=>D3D_OK,
            Draw: ()=>D3D_OK,
        };
    }, { services: { allocate: ()=>base } });
    d3d.SetStorage();
    for (const offset of [0, 4, 8])
    {
        d3d.LockRect({}, offset, 0);
        d3d.UnlockRect();
    }
    d3d.SetStorage();
    d3d.Draw();
    assert.equal(sender.lentBy().unlocked ?? 0, 0);
    d3d.LockRect({}, 4, 0);
    d3d.UnlockRect();
    d3d.Draw();
    assert.equal(sender.lentBy().unlocked, 12, 'only a new unlock lends the reused bytes');
});

test('a lend the played side read before the program locks again is not stashed', async()=>{
    const { root, ram, sender, played, play } = await toyAcross();
    /** @type {{ thing?: any }} */
    const out = {};
    root.CreateThing(out);
    /** @type {{ pBits?: number }} */
    const locked = {};
    out.thing.LockRect(locked, null, 0);
    ram.set([1, 2, 3, 4], /** @type {number} */ (locked.pBits));
    out.thing.UnlockRect();
    out.thing.Peek();
    play();
    out.thing.LockRect(locked, null, 0);
    assert.deepEqual(played.seen, [[1, 2, 3, 4]]);
    assert.equal(sender.lender?.diagnostics().stashed, 0);
    assert.equal(sender.lender?.diagnostics().lent, 1);
});

test('a level handed out or a reference given back reads nothing: what was unlocked is lent at'
    + ' the call that reads it, and no lend waits unread', async()=>{
    for (const call of [(/** @type {any} */ thing)=>thing.GetSurfaceLevel(0, {}),
        (/** @type {any} */ thing)=>thing.release()])
    {
        const { root, ram, sender, played, play } = await toyAcross();
        /** @type {{ thing?: any }} */
        const out = {};
        root.CreateThing(out);
        /** @type {{ pBits?: number }} */
        const locked = {};
        out.thing.LockRect(locked, null, 0);
        ram.set([1, 2, 3, 4], /** @type {number} */ (locked.pBits));
        out.thing.UnlockRect();
        call(out.thing);
        play();
        // A lend no call reads holds its slot and its room in the stash for good.
        assert.deepEqual({ lent: sender.lender?.diagnostics().lent,
            outstanding: sender.lender?.diagnostics().outstanding }, { lent: 0, outstanding: 0 });
        out.thing.Peek();
        play();
        assert.deepEqual(played.seen, [[1, 2, 3, 4]]);
        assert.deepEqual({ lent: sender.lender?.diagnostics().lent,
            outstanding: sender.lender?.diagnostics().outstanding }, { lent: 1, outstanding: 0 });
    }
});

test('what the recorded device writes over lent bytes waits until the played side has them',
    async()=>{
        const { root, ram, sender, played, play } = await toyAcross();
        /** @type {{ thing?: any }} */
        const out = {};
        root.CreateThing(out);
        /** @type {{ thing?: any }} */
        const source = {};
        root.CreateThing(source);
        /** @type {{ pBits?: number }} */
        const locked = {};
        out.thing.LockRect(locked, null, 0);
        const at = /** @type {number} */ (locked.pBits);
        ram.set([1, 2, 3, 4], at);
        out.thing.UnlockRect();
        out.thing.Peek();
        ram.set([6, 6, 6, 6], source.thing.base);
        root.Copy(source.thing.base, at);
        out.thing.Peek();
        play();
        assert.deepEqual(played.seen, [[1, 2, 3, 4], [6, 6, 6, 6]]);
        assert.equal(sender.lender?.diagnostics().stashed, 1);
    });

test('what a lock let the program write is the played device\'s at the unlock', async()=>{
    const { root, ram, played } = await toyLoop();
    /** @type {{ thing?: any }} */
    const out = {};
    assert.equal(root.CreateThing(out), D3D_OK);
    /** @type {{ pBits?: number }} */
    const locked = {};
    assert.equal(out.thing.Lock(locked), D3D_OK);
    ram.set([1, 2, 3, 4], /** @type {number} */ (locked.pBits));
    assert.equal(out.thing.Unlock(), D3D_OK);
    assert.deepEqual(played.seen, [[1, 2, 3, 4]]);
});

test('a part the played side was never lent goes at its first unlock, even of a lock taken to '
    + 'read: a managed level filled under D3DLOCK_READONLY is drawn with what was written',
async()=>{
    const { root, ram, played } = await toyLoop();
    /** @type {{ thing?: any }} */
    const out = {};
    root.CreateThing(out);
    const thing = out.thing;
    /** @type {{ pBits?: number }} */
    const locked = {};
    const D3DLOCK_READONLY = 0x10;
    assert.equal(thing.LockRect(locked, null, D3DLOCK_READONLY), D3D_OK);
    ram.set([5, 6, 7, 8], /** @type {number} */ (locked.pBits));
    assert.equal(thing.UnlockRect(), D3D_OK);
    thing.Peek();
    assert.deepEqual(played.seen, [[5, 6, 7, 8]], 'never sent: the bytes went');
});

test('a method the caller wraps is its own: what it calls through is played once', async()=>{
    const { root, recorded, played } = await toyLoop();
    /** @type {{ thing?: any }} */
    const out = {};
    root.CreateThing(out);
    const thing = out.thing;
    const unlock = thing.Unlock;
    let wrapped = 0;
    thing.Unlock = ()=>{
        wrapped++;
        return unlock.call(thing);
    };
    assert.equal(thing.Unlock(), D3D_OK);
    assert.equal(wrapped, 1);
    assert.equal(recorded.seen.length, 1);
    assert.equal(played.seen.length, 1);
});

test('a service the caller passes answers the played device as it answered the recorded', async()=>{
    const { root, recorded, played } = await toyLoop();
    /** @type {{ thing?: any }} */
    const out = {};
    root.CreateThing(out);
    let made = 0x40;
    assert.equal(out.thing.MakeDc({ create: ()=>++made }), D3D_OK);
    assert.equal(made, 0x41, 'the caller\'s service is asked once');
    assert.deepEqual(recorded.seen, [0x41]);
    assert.deepEqual(played.seen, [0x41]);
});

test('a service handed to a call that hands out objects is no object of the device: what is made'
    + ' after it has one number on both sides', async()=>{
    const { root, played, ram } = await toyLoop();
    /** @type {{ dc?: number }} */
    const context = {};
    assert.equal(root.GetContext({ create: ()=>0x41 }, context), D3D_OK);
    assert.equal(context.dc, 0x41);
    /** @type {{ thing?: any }[]} */
    const made = [{}, {}];
    made.forEach(out=>root.CreateThing(out));
    ram.set([1, 2, 3, 4], made[0].thing.base);
    ram.set([5, 6, 7, 8], made[1].thing.base);
    assert.equal(made[1].thing.Peek(), D3D_OK);
    assert.equal(made[0].thing.Peek(), D3D_OK);
    assert.deepEqual(played.seen, [[5, 6, 7, 8], [1, 2, 3, 4]]);
});

/**
 * A root whose objects know which they are: each side counts what it makes, so the same one has
 * the same `id` on both, and every call says which it was made on. Wrong ones go to `wrong`.
 *
 * @param {string[]} wrong
 */
function knowing(wrong){
    return (/** @type {any} */ services)=>{
        void services;
        let ids = 0;
        /** @type {any[]} */
        const alive = [];
        /** Methods of a class, and a count: how Direct3D 9's resources are. */
        class Counted {
            id = ++ids;
            count = createReferenceCount({ implicit: false,
                onLastRef: ()=>void alive.splice(alive.indexOf(this), 1) });
            get refCount(){
                return this.count.value;
            }
            get destroyed(){
                return this.count.destroyed;
            }
            addRef(){
                return this.count.addRef();
            }
            release(){
                return this.count.release();
            }
            /** @param {number} id @param {any} [beside] @param {number} [other] */
            Touch(id, beside, other){
                if (this.id !== id || beside?.id !== other)
                {
                    wrong.push(`${id} beside ${other} was ${this.id} beside ${beside?.id}`);
                }
                return D3D_OK;
            }
        }
        /** Methods of its own and no count: how OpenGL's contexts are. */
        const uncounted = ()=>{
            const id = ++ids;
            return { id, Touch: (/** @type {number} */ named)=>{
                if (named !== id)
                {
                    wrong.push(`${named} was ${id}`);
                }
                return D3D_OK;
            } };
        };
        const make = (/** @type {number} */ kind)=>{
            const one = kind === 0 ? uncounted() : new Counted();
            alive.push(one);
            return one;
        };
        const device = ()=>({
            ...uncounted(),
            CreateOne: (/** @type {number} */ kind, /** @type {any} */ out)=>{
                out.one = make(kind);
                return D3D_OK;
            },
            CreateRefused: (/** @type {any} */ out)=>{
                out.one = null;
                return 0x8876086c;
            },
            /** @param {any} service @param {any} beside @param {any} out */
            CreateWith: (service, beside, out)=>{
                void beside;
                out.answer = service.answer();
                out.one = make(1);
                return D3D_OK;
            },
            GetContext: (/** @type {any} */ service, /** @type {any} */ out)=>{
                out.dc = service.answer();
                return D3D_OK;
            },
            GetSome: (/** @type {number} */ from, /** @type {any} */ out)=>{
                out.list = alive.slice(from, from + 3);
                return D3D_OK;
            },
            EnumNew: (/** @type {any} */ out)=>{
                out.one = make(0);
                out.other = make(1);
                return D3D_OK;
            },
            Present: ()=>D3D_OK,
        });
        return { CreateDevice: (/** @type {any} */ out)=>{
            out.device = device();
            return D3D_OK;
        } };
    };
}

test('seeded objects made, let go of and made again on two devices, services handed in between:'
    + ' every call is played on the object it was made on', async()=>{
    for (let seed = 1; seed <= 24; seed++)
    {
        let state = seed * 0x9e3779b1 >>> 0;
        const next = (/** @type {number} */ below)=>{
            state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x297a2d39 >>> 0;
            return (state >>> 8) % below;
        };
        /** @type {string[]} */
        const wrong = [];
        const { d3d, pump, sender } = await carried(knowing(wrong), { held: seed % 2 === 0 });
        const devices = [{}, {}].map((/** @type {{ device?: any }} */ out)=>{
            d3d.CreateDevice(out);
            return out.device;
        });
        /** @type {any[]} */
        const objects = [];
        let answers = 0;
        const service = { answer: ()=>++answers };
        for (let step = 0; step < 240; step++)
        {
            const device = devices[next(2)];
            /** @type {any} */
            const out = {};
            const at = next(objects.length || 1);
            const one = objects[at];
            switch (next(9))
            {
                case 0:
                    device.CreateOne(next(2), out);
                    break;
                case 1:
                    device.CreateRefused(out);
                    break;
                case 2:
                    device.CreateWith(service, one ?? null, out);
                    break;
                case 3:
                    device.GetContext(service, out);
                    break;
                case 4:
                    device.GetSome(next(6), out);
                    out.list.forEach((/** @type {any} */ got)=>got.Touch(got.id));
                    break;
                case 5:
                    device.EnumNew(out);
                    break;
                case 6:
                    device.Present();
                    break;
                case 7:
                    if (one?.release && one.release() === 0)
                    {
                        objects.splice(at, 1);
                    }
                    break;
                default:
                    one?.addRef?.();
            }
            objects.push(...[out.one, out.other].filter(Boolean));
            device.Touch(device.id);
            const some = objects[next(objects.length || 1)];
            const beside = objects[next(objects.length || 1)];
            if (some?.addRef)
            {
                some.Touch(some.id, beside, beside.id);
            }
            else
            {
                some?.Touch(some.id);
            }
            if (next(40) === 0)
            {
                sender.flush();
                pump();
            }
        }
        sender.flush();
        pump();
        assert.deepEqual(wrong.slice(0, 3), [], `seed ${seed}`);
    }
});

test('an object only one side made is a loss said with both answers, and the objects after it are'
    + ' the ones they were', async()=>{
    for (const refusing of ['played', 'recorded'])
    {
        /** @type {string[]} */
        const touched = [];
        const factory = (/** @type {string} */ side)=>(/** @type {any} */ services)=>{
            let asked = 0;
            return {
                /** @param {{ thing?: any }} out */
                CreateThing(out){
                    out.thing = null;
                    if (++asked === 2 && side === refusing)
                    {
                        return 0x8007000e;
                    }
                    services.allocate(16);
                    const name = asked;
                    out.thing = {
                        Touch(){
                            touched.push(`${side} ${name}`);
                            return D3D_OK;
                        },
                        /** @param {any} other @param {{ thing?: any }} child */
                        CreateFrom(other, child){
                            touched.push(`${side} ${name} from ${other === null ? 'none' : 'one'}`);
                            child.thing = { Touch(){
                                touched.push(`${side} ${name}'s`);
                                return D3D_OK;
                            } };
                            return D3D_OK;
                        },
                        GetData: ()=>D3D_OK,
                        diagnostics: ()=>({}),
                    };
                    return D3D_OK;
                },
                GetData: ()=>D3D_OK,
            };
        };
        /** @type {any[][]} */
        const said = [];
        const { d3d } = await carried(factory('recorded'), { played: factory('played'),
            divergence: (...one)=>said.push(one) });
        const things = [1, 2, 3].map(()=>{
            /** @type {{ thing?: any }} */
            const out = {};
            d3d.CreateThing(out);
            return out.thing;
        });
        things.forEach(thing=>thing?.Touch());
        assert.equal(await d3d.GetData({}), D3D_OK);
        assert.deepEqual(touched.filter(one=>one.startsWith('played')), ['played 1', 'played 3'],
            refusing);
        assert.equal(said.length, 1, refusing);
        assert.equal(said[0][2], 'loss');
        assert.match(said[0][1], refusing === 'played'
            ? /CreateThing gave the program 1 object\(s\) and answered 0x8007000e where it is drawn/
            : /CreateThing refused the program and answered 0x0 where it is drawn: 1 object/);
        if (refusing === 'played')
        {
            assert.equal(await things[1].GetData({}), 0x8007000e, 'waited for, it is refused');
            touched.length = 0;
            // What is made of the lost one is lost too; made with it, it is made with none.
            const children = [things[1], things[2]].map(thing=>{
                /** @type {{ thing?: any }} */
                const out = {};
                assert.equal(thing.CreateFrom(things[1], out), D3D_OK);
                return out.thing;
            });
            children.forEach(child=>child.Touch());
            assert.equal(await d3d.GetData({}), D3D_OK);
            assert.deepEqual(touched.filter(one=>one.startsWith('played')),
                ['played 3 from none', 'played 3\'s']);
            assert.match(said[1][1], /CreateFrom gave the program 1 object/);
            assert.equal(said.length, 2);
        }
    }
});

test('a call on an object that has no such method on the played side names the object, what it'
    + ' is there and the call', async()=>{
    /** @type {any[]} */
    const sides = [];
    const { d3d } = await carried(toy(sides), { played: services=>({ ...toy(sides)(services),
        CreateThing(/** @type {{ thing?: any }} */ out){
            out.thing = { Draw: ()=>D3D_OK, Finish: ()=>D3D_OK };
            services.allocate(16);
            return D3D_OK;
        } }) });
    /** @type {{ thing?: any }} */
    const out = {};
    d3d.CreateThing(out);
    // Said where the program next waits on the played side.
    assert.throws(()=>{
        out.thing.Peek();
        d3d.GetData({});
    },
    /Peek called on object 1, which is an object with Draw, Finish on the played side/);
});

test('a call the renderer answers is answered, out-structure and all, by the played device',
    async()=>{
        const { root } = await toyLoop();
        /** @type {{ value?: number }} */
        const out = {};
        assert.equal(root.GetData(out), 'played');
        assert.equal(out.value, 7);
    });

test('what the recorded device copies in guest memory is the played device\'s too', async()=>{
    const { root, ram, played } = await toyLoop();
    /** @type {{ thing?: any }} */
    const out = {};
    root.CreateThing(out);
    // Written with no lock: the played device was never sent these bytes,
    // and its own copy of them copies nothing.
    ram.set([9, 8, 7, 6], 0x800);
    assert.equal(root.Copy(0x800, out.thing.base), D3D_OK);
    assert.deepEqual([...ram.subarray(out.thing.base, out.thing.base + 4)], [9, 8, 7, 6]);
    /** @type {{ pBits?: number }} */
    const locked = {};
    out.thing.Lock(locked);
    out.thing.Unlock();
    assert.deepEqual(played.seen, [[9, 8, 7, 6]]);
});

test('references the guest took and gave back unseen leave the played count where the'
    + ' recorded one is', async()=>{
    const { root, recorded, played } = await toyLoop();
    /** @type {{ thing?: any }} */
    const out = {};
    root.CreateCounted(out);
    const thing = out.thing;
    // The recorded object's count kept in a word the guest moves itself, as
    // the guest's AddRef and Release do, never across zero.
    let word = 0;
    thing.counter.place({ address: 4, read: ()=>word, write: (/** @type {number} */ value)=>{
        word = value;
    } });
    word += 3;
    assert.equal(thing.addRef(), 5, 'a reference taken through the host');
    word -= 4;
    assert.equal(thing.release(), 0, 'the last one, given back through the host');
    assert.deepEqual(recorded.seen, ['gone']);
    assert.deepEqual(played.seen, ['gone'], 'the played object ended with it');
});

test('a present the played device holds is held for the caller too', async()=>{
    const { root } = await toyLoop();
    const answer = root.Present();
    assert.equal(typeof answer?.then, 'function');
    assert.equal(await answer, D3D_OK);
});

test('a structure that held another device\'s object reads as holding none', async()=>{
    const one = await toyLoop();
    const other = await toyLoop();
    /** @type {{ thing?: any }} */
    const out = {};
    one.root.CreateThing(out);
    assert.equal(other.root.CreateThing(out), D3D_OK);
    assert.notEqual(out.thing, undefined);
});

/**
 * What a frame asked of the GPU, as text: an object the double made by its
 * id, bytes by their exact bits.
 *
 * @param {any} value @param {number} depth @returns {any}
 */
function plain(value, depth = 0){
    if (value === null || typeof value !== 'object')
    {
        return value;
    }
    if (ArrayBuffer.isView(value))
    {
        return [...new Uint8Array(value.buffer, value.byteOffset, value.byteLength)].join(',');
    }
    if (typeof value.id === 'string' && typeof value.kind === 'string' && depth > 0)
    {
        return value.id;
    }
    if (depth > 6)
    {
        return '...';
    }
    if (Array.isArray(value))
    {
        return value.map(item=>plain(item, depth + 1));
    }
    /** @type {Record<string, any>} */
    const out = {};
    for (const key of Object.keys(value).sort())
    {
        // Where in its own memory a side had the bytes it wrote says nothing of what the GPU got.
        if (typeof value[key] !== 'function' && key !== 'dataOffset')
        {
            out[key] = plain(value[key], depth + 1);
        }
    }
    return out;
}

/**
 * Two frames of lit, textured draws through Direct3D 9 -- buffers and
 * textures written through their locks, one texture written again between
 * the frames -- and every call they asked of the GPU. `late` writes the
 * texture again after its unlock, through the pointer the lock gave, before
 * the draws that sample it.
 *
 * @param {(services: any, shared: Awaited<ReturnType<typeof sharedGuest>>) => any} make
 * @param {boolean} [late]
 */
async function framesThrough(make, late = false){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
        now: ()=>0 });
    const shared = await sharedGuest({ ramBytes: 4 << 20, base: RAM_BASE });
    const ram = shared.ram;
    let next = RAM_BASE + (2 << 20);
    const d3d = make({ ...deviceRooms(),
        backend,
        guest: shared.guest, watchWrites: shared.watchWrites,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler',
            id: `sampler-${JSON.stringify(descriptor)}`, descriptor }),
        allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += bytes + 0x100;
            return at;
        },
    }, shared);
    /** @param {number} value */
    const ok = value=>assert.equal(value, D3D_OK);
    /** @type {{ device?: any }} */
    const out = {};
    ok(d3d.CreateDevice({
        swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 32,
        backBufferHeight: 32, backBufferFormat: D3DFMT.X8R8G8B8, enableAutoDepthStencil: true,
        autoDepthStencilFormat: D3DFMT.D24S8,
    }, out));
    const device = out.device;
    const stride = 24;
    const fvf = FVF.XYZ | FVF.DIFFUSE | (1 << FVF.TEXCOUNT_SHIFT);
    /** @type {{ buffer?: any }} */
    const vertices = {};
    /** @type {{ buffer?: any }} */
    const indices = {};
    ok(device.CreateVertexBuffer(4 * stride, 0, fvf, D3DPOOL.MANAGED, vertices));
    ok(device.CreateIndexBuffer(12, 0, D3DFMT_INDEX.INDEX16, D3DPOOL.MANAGED, indices));
    /** @type {{ pBits?: number }} */
    const locked = {};
    ok(vertices.buffer.Lock(0, 0, locked, 0));
    shared.writing(/** @type {number} */ (locked.pBits), 4 * stride);
    const view = new DataView(ram.buffer, ram.byteOffset + /** @type {number} */ (locked.pBits)
        - RAM_BASE);
    [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([x, y], corner)=>{
        view.setFloat32(corner * stride, x, true);
        view.setFloat32(corner * stride + 4, y, true);
        view.setFloat32(corner * stride + 8, 0.5, true);
        view.setUint32(corner * stride + 12, 0xff8040c0 + corner, true);
        view.setFloat32(corner * stride + 16, corner & 1, true);
        view.setFloat32(corner * stride + 20, corner >> 1, true);
    });
    ok(vertices.buffer.Unlock());
    ok(indices.buffer.Lock(0, 0, locked, 0));
    shared.writing(/** @type {number} */ (locked.pBits), 12);
    new Uint16Array(ram.buffer, ram.byteOffset + /** @type {number} */ (locked.pBits) - RAM_BASE,
        6).set([0, 1, 2, 2, 1, 3]);
    ok(indices.buffer.Unlock());
    /** @type {{ texture?: any }} */
    const texture = {};
    ok(device.CreateTexture(4, 4, 2, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, texture));
    /** @param {number} level @param {number} value */
    const fill = (level, value)=>{
        /** @type {{ pBits?: number }} */
        const rect = {};
        ok(texture.texture.LockRect(level, rect, null, 0));
        const at = /** @type {number} */ (rect.pBits) - RAM_BASE;
        shared.writing(at + RAM_BASE, 64 >> (2 * level));
        ram.fill(value, at, at + (64 >> (2 * level)));
        ok(texture.texture.UnlockRect(level));
        if (late)
        {
            shared.writing(at + RAM_BASE, 16);
            ram.fill(value ^ 0xff, at, at + 16);
        }
    };
    fill(0, 0x30);
    fill(1, 0x60);
    ok(device.SetStreamSource(0, vertices.buffer, 0, stride));
    ok(device.SetIndices(indices.buffer));
    ok(device.SetFVF(fvf));
    ok(device.SetRenderState(D3DRS.LIGHTING, 0));
    ok(device.SetTexture(0, texture.texture));
    /** @type {string[]} */
    const frames = [];
    for (let frame = 0; frame < 2; frame++)
    {
        ok(device.BeginScene());
        ok(device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, 0xff000000 + frame, 1, 0));
        for (let index = 0; index < 4; index++)
        {
            const world = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
            world[12] = index / 4 - frame / 8;
            ok(device.SetTransform(D3DTS.WORLD, world));
            ok(device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 0, 0, 4, 0, 2));
        }
        ok(device.EndScene());
        await device.Present();
        await device.idle();
        frames.push(JSON.stringify(plain(gpu.calls)));
        gpu.reset();
        fill(0, 0x90);
    }
    texture.texture.release();
    vertices.buffer.release();
    indices.buffer.release();
    assert.equal(device.release(), 0);
    return frames;
}

test('frames played from a record ask of the GPU what the device itself asked', async()=>{
    const direct = await framesThrough(createDirect3D9);
    const played = await framesThrough((services, shared)=>loopbackDirect3D(createDirect3D9,
        { ...deviceRooms(), ...services }, shared));
    assert.equal(played.length, direct.length);
    played.forEach((frame, index)=>assert.ok(frame === direct[index],
        `frame ${index} asked the same`));
});

/**
 * A Direct3D 9 root whose calls cross a root's rings to their played twin, as
 * they cross to a worker, each side read as its bell rings.
 *
 * @param {any} services @param {Awaited<ReturnType<typeof sharedGuest>>} shared
 */
function acrossRings(services, shared){
    const rings = { calls: createRingMemory({ capacity: CALLS_BYTES, align: 8 }),
        replies: createRingMemory({ capacity: REPLIES_BYTES, align: 8 }) };
    /** @type {ReturnType<typeof createReceiver> | null} */
    let receiver = null;
    const played = playedDirect3D(createDirect3D9, { ...deviceRooms(), ...services,
        borrower: shared.borrower,
        writeBack: (/** @type {number} */ address, /** @type {Uint8Array} */ bytes)=>{
            shared.raw.setBytes(address, bytes);
            receiver?.post({ type: 'wrote', writes: [{ address, length: bytes.length }] });
        },
    });
    receiver = createReceiver({ played, rings });
    const sender = createSender({ rings, lending: shared.lent,
        on: { wrote: services.guest.setBytes } });
    const root = recordedDirect3D(createDirect3D9, { ...deviceRooms(), ...services,
        holdPages: shared.holdPages, watchWrites: null }, sender);
    return Object.assign(root, { close: ()=>{
        sender.close();
        receiver?.close();
    } });
}

test('frames whose calls cross a root\'s rings ask of the GPU what the device asked', async()=>{
    const direct = await framesThrough(createDirect3D9);
    /** @type {any} */
    let made = null;
    const played = await framesThrough((services, shared)=>(made = acrossRings(services, shared)));
    made.close();
    assert.equal(played.length, direct.length);
    played.forEach((frame, index)=>assert.ok(frame === direct[index],
        `frame ${index} asked the same`));
});

test('a texture written after its unlock, before a draw samples it, is drawn as written', async()=>{
    const direct = await framesThrough(createDirect3D9, true);
    const played = await framesThrough((services, shared)=>loopbackDirect3D(createDirect3D9,
        { ...deviceRooms(), ...services }, shared), true);
    played.forEach((frame, index)=>assert.ok(frame === direct[index],
        `frame ${index} asked the same`));
});

for (const factory of [createDirect3D8, createDirect3D9])
{
    test(`${factory.name} lends a buffer's writable span only on its last valid unlock`, async()=>{
        const { d3d, sender, pump } = await carried(factory, { held: true });
        /** @type {any} */
        const out = {};
        assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
        D3D_OK);
        /** @type {{ buffer?: any }} */
        const made = {};
        assert.equal(out.device.CreateVertexBuffer(4096, 0x200, 0, D3DPOOL.DEFAULT, made),
            D3D_OK);
        const { buffer } = made;
        const lent = ()=>sender.lentBy().unlocked ?? 0;
        const before = lent();
        const bits = {};
        assert.equal(buffer.Lock(0, 0, bits, D3DLOCK.READONLY), D3D_OK);
        assert.equal(buffer.Lock(11, 3, bits, 0), D3D_OK);
        assert.equal(buffer.Lock(19, 2, bits, D3DLOCK.NOOVERWRITE), D3D_OK);
        assert.equal(buffer.Unlock(), D3D_OK);
        assert.equal(buffer.Unlock(), D3D_OK);
        assert.equal(lent(), before);
        assert.equal(buffer.Unlock(), D3D_OK);
        assert.equal(lent() - before, 16, 'words covering bytes 11 through 20');
        assert.equal(buffer.Lock(1, 0, bits, D3DLOCK.READONLY), D3D_OK);
        assert.equal(buffer.Unlock(), D3D_OK);
        assert.equal(lent() - before, 16, 'no bytes written');
        assert.notEqual(buffer.Lock(5000, 2, bits, 0), D3D_OK);
        assert.notEqual(buffer.Unlock(), D3D_OK);
        assert.equal(lent() - before, 16, 'the failed lock left old bits in its out argument');
        assert.notEqual(buffer.Unlock(), D3D_OK);
        assert.equal(lent() - before, 16, 'no lock to release');

        // A replay of the guest's own lock has no pointer to hand back.
        const stashed = sender.lender?.diagnostics().stashed ?? 0;
        assert.equal(buffer.Lock(12, 4, null, D3DLOCK.NOOVERWRITE), D3D_OK);
        assert.equal(sender.lender?.diagnostics().stashed, stashed + 1,
            'the previous lend still needs the bytes about to be written');
        assert.equal(buffer.Unlock(), D3D_OK);
        assert.equal(lent() - before, 20);
        pump();
    });
}

test('a buffer locked a few bytes at a time lends those bytes at each unlock, not the rest of it',
    async()=>{
        // A dynamic vertex buffer a program fills a draw's worth at a time: an
        // unlock sent everything from the lock's address to the buffer's end.
        const { d3d, sender, shared, ram } = await carried(createDirect3D9);
        const lentBytes = ()=>sender.lentBy().unlocked ?? 0;
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
        D3D_OK);
        /** @type {{ buffer?: any }} */
        const made = {};
        assert.equal(out.device.CreateVertexBuffer(1 << 20, 0x200, 0, D3DPOOL.DEFAULT, made),
            D3D_OK);
        const before = lentBytes();
        for (let lock = 0; lock < 50; lock++)
        {
            /** @type {{ pBits?: number }} */
            const locked = {};
            assert.equal(made.buffer.Lock(lock * 256, 256, locked, 0), D3D_OK);
            shared.writing(/** @type {number} */ (locked.pBits), 256);
            ram.fill(lock + 1, /** @type {number} */ (locked.pBits) - RAM_BASE,
                /** @type {number} */ (locked.pBits) - RAM_BASE + 256);
            assert.equal(made.buffer.Unlock(), D3D_OK);
        }
        assert.equal(lentBytes() - before, 50 * 256, 'each unlock its own 256 bytes');
    });

test('what a program writes past what it locked is sent too, where the pool has Windows take it,'
    + ' and no more than the pages written', async()=>{
    const DYNAMIC = 0x200, PAGE = 4096, LENGTH = 64 * PAGE;
    for (const [name, usage, pool, past] of /** @type {[string, number, number, boolean][]} */ ([
        ['the card\'s', 0, D3DPOOL.DEFAULT, true], ['the system\'s', 0, D3DPOOL.SYSTEMMEM, true],
        ['managed', 0, D3DPOOL.MANAGED, false],
        // A draw reads what it reaches of one where it lies.
        ['dynamic', DYNAMIC, D3DPOOL.DEFAULT, false]]))
    {
        /** @type {any} */
        let shared = null;
        const made = await carried(createDirect3D9, { services: {
            lastWrite: (/** @type {number} */ at, /** @type {number} */ length)=>
                shared.lastWrite(at, length) } });
        ({ shared } = made);
        /** @type {any} */
        const out = {};
        assert.equal(made.d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
        D3D_OK);
        assert.equal(out.device.CreateVertexBuffer(LENGTH, usage, 0, pool, out), D3D_OK);
        const { buffer } = out;
        /** What an unlock sends. @param {number} at @param {number} size
         * @param {number[]} written */
        const sent = (at, size, written)=>{
            const before = made.sender.lentBy().unlocked ?? 0;
            assert.equal(buffer.Lock(at, size, out, 0), D3D_OK);
            written.forEach(one=>shared.writing(buffer.base + one, 4));
            assert.equal(buffer.Unlock(), D3D_OK);
            return (made.sender.lentBy().unlocked ?? 0) - before;
        };
        assert.equal(sent(0, 0, [0]), LENGTH, `${name}: the whole buffer`);
        const at = 8 * PAGE + 16;
        // The rest of its page may be written, which the page's stamp cannot tell.
        const near = sent(at, 4, [at]);
        assert.ok(past ? near <= 2 * PAGE : near === 4, `${name}: ${near} bytes for a small lock`);
        const far = sent(at, 4, [at, 40 * PAGE]);
        assert.ok(past ? far >= 32 * PAGE && far <= 34 * PAGE : far === 4,
            `${name}: ${far} bytes for a write far past it`);
        assert.ok(sent(at, 4, [at]) <= 2 * PAGE, `${name}: and no more the next time`);
    }
});

test('an event query answers on the program\'s side; an occlusion query asks the renderer',
    async()=>{
    // An event is signalled once its end is issued, as the device without a
    // renderer signals it: a round trip only made the program wait for the
    // played side to catch up.

        const { d3d, sender } = await carried(createDirect3D9);
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
        D3D_OK);
        /** @type {{ query?: any }} */
        const made = {};
        assert.equal(out.device.CreateQuery(D3DQUERYTYPE.EVENT, made), D3D_OK);
        assert.equal(made.query.Issue(1), D3D_OK);
        /** @type {{ value?: number }} */
        const signalled = {};
        const answer = made.query.GetData(signalled, 4, 1);
        assert.equal(answer, D3D_OK, 'answered at once, not a promise');
        assert.equal(signalled.value, 1);
        assert.equal(sender.waits().GetData, undefined, 'nothing waited for');
        assert.ok(sender.sent().batches > 0);
        assert.equal(answeredByRenderer({ type: D3DQUERYTYPE.EVENT }, 'GetData', []), false);
        assert.equal(answeredByRenderer({ type: D3DQUERYTYPE.OCCLUSION }, 'GetData', []), true);
        assert.equal(answeredByRenderer({}, 'GetRenderTargetData', []), true);
    });

test('objects are numbered alike when the recording has a diagnostic the played side lacks',
    async()=>{
    // The graphics worker's device is made from options that crossed a port,
    // where a function does not go: the recording's draw check is the engine's
    // alone. The program reads the caps before it makes its device, as
    // 3DMark2001 SE does, and every call on the device must reach the played one.
        for (const factory of [createDirect3D8, createDirect3D9])
        {
            const { d3d } = await carried(factory, { services: { checkDraws: ()=>0 } });
            assert.equal(typeof d3d.caps, 'object');
            /** @type {{ device?: any }} */
            const out = {};
            assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
                backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
            D3D_OK);
            assert.equal(out.device.Clear(0, null, D3DCLEAR.TARGET, 0, 1, 0), D3D_OK);
        }
    });

test('the recorder visits D3D8 blocks locally and returns the recorded target', async()=>{
    const { d3d, sender } = await carried(createDirect3D8);
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
    D3D_OK);
    const device = out.device;
    /** @type {{ handle?: number }} */
    const block = {};
    assert.equal(device.CreateStateBlock(D3DSBT.ALL, block), D3D_OK);
    /** @type {{ surface?: any }} */
    const target = {};
    assert.equal(device.GetRenderTarget(target), D3D_OK);
    const before = sender.sent().bytes;
    const state = ringStateOf(device);
    /** @type {number[]} */
    const tokens = [];
    state.visitStateBlocks((/** @type {number} */ token)=>tokens.push(token));
    assert.deepEqual(tokens, [block.handle]);
    assert.ok(target.surface);
    assert.equal(state.targets[0], target.surface);
    assert.equal(sender.sent().bytes, before);
});

test('a getter of plain state answers on the program\'s side and sends nothing', async()=>{
    // The shadow block reads states back after a state block is applied, a
    // getter a state: each was recorded and played for an answer the recording
    // device already had.

    const { d3d, sender } = await carried(createDirect3D9);
    const sentBytes = ()=>sender.sent().bytes;
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
    D3D_OK);
    const device = out.device;
    assert.equal(device.SetRenderState(D3DRS.LIGHTING, 0), D3D_OK);
    const before = sentBytes();
    assert.ok(before > 0);
    /** @type {{ value?: number }} */
    const value = {};
    for (let read = 0; read < 10; read++)
    {
        assert.equal(device.GetRenderState(D3DRS.LIGHTING, value), D3D_OK);
    }
    assert.equal(value.value, 0, 'the state as set');
    /** @type {{ matrix?: ArrayLike<number> }} */
    const matrix = {};
    assert.equal(device.GetTransform(D3DTS.WORLD, matrix), D3D_OK);
    // What the shadow block mirrors after every entry of the host's.
    assert.equal(typeof ringStateOf(device).drawable, 'number');
    assert.equal(sentBytes(), before, 'nothing sent for the reads');
    assert.equal(device.SetRenderState(D3DRS.LIGHTING, 1), D3D_OK);
    assert.ok(sentBytes() > before, 'a set still is');
});

test('recorded D3D9 gamma and palette calls carry the guest bytes to the played device',
    async()=>{
        /** @type {any[]} */
        const devices = [];
        const { d3d, sender } = await carried(createDirect3D9, { played: services=>{
            const root = createDirect3D9({ ...deviceRooms(), ...services });
            const create = root.CreateDevice.bind(root);
            /** @param {any} parameters @param {{ device?: any }} out @param {any[]} rest */
            root.CreateDevice = (parameters, out, ...rest)=>{
                const hr = create(parameters, out, ...rest);
                devices.push(out.device);
                return hr;
            };
            return root;
        } });
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
        D3D_OK);
        const bytes = new Uint8Array(0x3000);
        const palette = Uint8Array.from({ length: 1024 }, (_, i)=>i % 4 === 3 ? 255 : i);
        const ramp = Uint16Array.from({ length: 768 }, (_, i)=>i * 79);
        bytes.set(palette, 0xfed);
        bytes.set(new Uint8Array(ramp.buffer), 0x1fff);
        const guest = portOver(bytes);
        assert.equal(out.device.SetPaletteEntries(7, new GuestSpan(guest, 0xfed, 1024)), D3D_OK);
        out.device.SetGammaRamp(new GuestSpan(guest, 0x1fff, 1536));
        bytes.fill(0);
        sender.flush();
        /** @type {any} */
        const read = {};
        assert.equal(devices[0].GetPaletteEntries(7, read), D3D_OK);
        assert.deepEqual(read.entries, palette);
        devices[0].GetGammaRamp(read);
        assert.deepEqual(read.ramp.red, ramp.subarray(0, 256));
        assert.deepEqual(read.ramp.green, ramp.subarray(256, 512));
        assert.deepEqual(read.ramp.blue, ramp.subarray(512));
    });

test('a run of the command ring is one call recorded, and the played device makes every call in it',
    async()=>{
        /** @type {any[]} */
        const playedDevices = [];
        /** @type {string[]} */
        const names = [];
        const { d3d } = await carried(createDirect3D9, { played: (/** @type {any} */ services)=>{
            const root = createDirect3D9({ ...deviceRooms(), ...services });
            const create = root.CreateDevice.bind(root);
            /** @param {any} parameters @param {{ device?: any }} out @param {any[]} rest */
            root.CreateDevice = (parameters, out, ...rest)=>{
                const hr = create(parameters, out, ...rest);
                playedDevices.push(out.device);
                return hr;
            };
            return root;
        }, wrap: played=>({ ...played,
            read: (/** @type {any} */ buffer, /** @type {any} */ each,
                /** @type {number} */ length, /** @type {number} */ start)=>played.read(buffer,
                (/** @type {any} */ call)=>{
                    if (call.m === 'commands')
                    {
                        const [bytes, , from, to] = call.a;
                        assert.equal(bytes.byteOffset, 0);
                        assert.equal(to - from, records.byteLength);
                    }
                    names.push(String(call.m));
                    return each(call);
                }, length, start) }) });
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
        D3D_OK);
        const one = new Uint32Array(new Float32Array([1]).buffer)[0];
        const records = new Uint32Array([
            commandSlot('SetViewport'), 36, 0, 1, 2, 4, 5, 0, one,
            commandSlot('LightEnable'), 16, 3, 1,
        ]);
        names.length = 0;
        assert.equal(out.device.commands(new Uint8Array(records.buffer), []), 2);
        out.device.BeginScene();
        /** @type {{ viewport?: any }} */
        const viewport = {};
        assert.equal(playedDevices[0].GetViewport(viewport), D3D_OK);
        assert.deepEqual(viewport.viewport, { X: 1, Y: 2, Width: 4, Height: 5, MinZ: 0, MaxZ: 1 });
        /** @type {{ enabled?: number }} */
        const enabled = {};
        assert.equal(playedDevices[0].GetLightEnable(3, enabled), D3D_OK);
        assert.ok(enabled.enabled);
        assert.deepEqual(names.filter(name=>name !== 'BeginScene'), ['commands'],
            'one call crossed for the two');
        // The program's side made them too: its answers are its own.
        assert.equal(out.device.GetViewport(viewport), D3D_OK);
        assert.equal(viewport.viewport.Width, 4);
    });

test('an occlusion count is asked of the renderer without waiting, and taken when it comes',
    async t=>{
        // A driver answers S_FALSE until the GPU has counted and the program
        // polls; waiting for the renderer instead held the program for the
        // replay of everything before the ask, every frame.
        const shared = await sharedGuest({ ramBytes: 0x10000 });
        const d3d = acrossRings({ guest: shared.guest }, shared);
        t.after(()=>d3d.close());
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
        D3D_OK);
        /** @type {{ query?: any }} */
        const made = {};
        assert.equal(out.device.CreateQuery(D3DQUERYTYPE.OCCLUSION, made), D3D_OK);
        const D3DISSUE_END = 1;
        const D3DISSUE_BEGIN = 2;
        const S_FALSE = 1;
        assert.equal(made.query.Issue(D3DISSUE_BEGIN), D3D_OK);
        assert.equal(made.query.Issue(D3DISSUE_END), D3D_OK);
        /** @type {{ value?: number }} */
        const count = {};
        assert.equal(made.query.GetData(count, 4, 0), S_FALSE, 'asked, not waited for');
        assert.equal(made.query.GetData(count, 4, 0), S_FALSE, 'still on its way');
        let answer = S_FALSE;
        while (answer === S_FALSE)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
            answer = made.query.GetData(count, 4, 0);
        }
        assert.equal(answer, D3D_OK, 'the count, once the renderer has answered');
        assert.equal(count.value, 0);
        assert.equal(made.query.Issue(D3DISSUE_END), D3D_OK);
        assert.equal(made.query.GetData(count, 4, 0), S_FALSE, 'a new measurement is asked anew');
    });

test('what the GPU has nothing to say of is answered where it is asked: a count never begun, the'
    + ' pixels of a target that keeps none', async t=>{
    const shared = await sharedGuest({ ramBytes: 0x10000 });
    const d3d = acrossRings({ guest: shared.guest }, shared);
    t.after(()=>d3d.close());
    /** @type {any} */
    const out = {};
    assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out), D3D_OK);
    assert.equal(out.device.CreateQuery(D3DQUERYTYPE.OCCLUSION, out), D3D_OK);
    /** @type {{ value?: number }} */
    const count = {};
    // The runtime's fill (Wine's test_occlusion_query).
    assert.equal(out.query.GetData(null, 0, 1), D3D_OK);
    assert.equal(out.query.GetData(count, 4, 1), D3D_OK);
    assert.equal(count.value, 0xdddddddd);
    const BEGIN = 2, S_FALSE = 1;
    assert.equal(out.query.Issue(BEGIN), D3D_OK);
    assert.equal(out.query.GetData(count, 4, 0), S_FALSE, 'begun, it has no count');
    // Wine's fourcc_tests: a lock of a target of D3DFMT_NULL.
    assert.equal(out.device.CreateRenderTarget(8, 8, D3DFMT.NULL, true, out), D3D_OK);
    assert.equal(out.surface.LockRect(out, null, 0), D3D_OK);
    assert.ok(out.pBits !== 0 && out.Pitch > 0);
    assert.equal(out.surface.UnlockRect(), D3D_OK);
});

test('a caller is told an occlusion count as it comes, its own and those beside it, so the guest'
    + ' may answer the polls till then', async t=>{
    const shared = await sharedGuest({ ramBytes: 0x10000 });
    const d3d = acrossRings({ guest: shared.guest }, shared);
    t.after(()=>d3d.close());
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
    D3D_OK);
    const D3DISSUE_END = 1;
    const D3DISSUE_BEGIN = 2;
    const S_FALSE = 1;
    /** @type {(number | null)[][]} */
    const told = [[], []];
    const queries = [0, 1].map(index=>{
        /** @type {{ query?: any }} */
        const made = {};
        assert.equal(out.device.CreateQuery(D3DQUERYTYPE.OCCLUSION, made), D3D_OK);
        made.query.whenCounted = (/** @type {number | null} */ count)=>told[index].push(count);
        assert.equal(made.query.Issue(D3DISSUE_BEGIN), D3D_OK);
        assert.equal(made.query.Issue(D3DISSUE_END), D3D_OK);
        return made.query;
    });
    /** @type {{ value?: number }} */
    const count = {};
    assert.equal(queries[0].countsLater, undefined, 'nothing asked yet');
    assert.equal(queries[0].GetData(count, 4, 0), S_FALSE);
    assert.equal(queries[0].countsLater, true, 'asked: its count will be told');
    while (told[0].length === 0)
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
    }
    assert.deepEqual(told, [[0], [0]], 'the asked one\'s and the one beside it, once each');
});

test('the counts the renderer holds come beside one query\'s answer, each for its own measurement',
    async t=>{
        // A program that waits on its queries one after another crossed to the
        // played side and back for each, where the GPU had counted them all
        // in one read: two hundred round trips a frame.
        const shared = await sharedGuest({ ramBytes: 0x10000 });
        const d3d = acrossRings({ guest: shared.guest }, shared);
        t.after(()=>d3d.close());
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
        D3D_OK);
        const D3DISSUE_END = 1;
        const D3DISSUE_BEGIN = 2;
        const S_FALSE = 1;
        const queries = [0, 1, 2].map(()=>{
            /** @type {{ query?: any }} */
            const made = {};
            assert.equal(out.device.CreateQuery(D3DQUERYTYPE.OCCLUSION, made), D3D_OK);
            assert.equal(made.query.Issue(D3DISSUE_BEGIN), D3D_OK);
            assert.equal(made.query.Issue(D3DISSUE_END), D3D_OK);
            return made.query;
        });
        /** @type {{ value?: number }} */
        const count = {};
        assert.equal(queries[0].GetData(count, 4, 0), S_FALSE, 'asked');
        // The third's measurement closed again after the ask: the count the
        // answer brings for it is of the one before.
        assert.equal(queries[2].Issue(D3DISSUE_END), D3D_OK);
        let answer = S_FALSE;
        while (answer === S_FALSE)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
            answer = queries[0].GetData(count, 4, 0);
        }
        assert.equal(answer, D3D_OK);
        /** @type {{ value?: number }} */
        const beside = {};
        assert.equal(queries[1].GetData(beside, 4, 0), D3D_OK, 'came beside the first');
        assert.equal(beside.value, 0);
        assert.equal(queries[2].GetData(beside, 4, 0), S_FALSE,
            'a count of a measurement closed since is not this one\'s');
    });

test('the counts the renderer holds come beside one query\'s answer, each for its own measurement',
    async t=>{
        // A program that waits on its queries one after another crossed to the
        // played side and back for each, where the GPU had counted them all
        // in one read: two hundred round trips a frame.
        const shared = await sharedGuest({ ramBytes: 0x10000 });
        const d3d = acrossRings({ guest: shared.guest }, shared);
        t.after(()=>d3d.close());
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
        D3D_OK);
        const D3DISSUE_END = 1;
        const D3DISSUE_BEGIN = 2;
        const S_FALSE = 1;
        const queries = [0, 1, 2].map(()=>{
            /** @type {{ query?: any }} */
            const made = {};
            assert.equal(out.device.CreateQuery(D3DQUERYTYPE.OCCLUSION, made), D3D_OK);
            assert.equal(made.query.Issue(D3DISSUE_BEGIN), D3D_OK);
            assert.equal(made.query.Issue(D3DISSUE_END), D3D_OK);
            return made.query;
        });
        /** @type {{ value?: number }} */
        const count = {};
        assert.equal(queries[0].GetData(count, 4, 0), S_FALSE, 'asked');
        // The third's measurement closed again after the ask: the count the
        // answer brings for it is of the one before.
        assert.equal(queries[2].Issue(D3DISSUE_END), D3D_OK);
        let answer = S_FALSE;
        while (answer === S_FALSE)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
            answer = queries[0].GetData(count, 4, 0);
        }
        assert.equal(answer, D3D_OK);
        /** @type {{ value?: number }} */
        const beside = {};
        assert.equal(queries[1].GetData(beside, 4, 0), D3D_OK, 'came beside the first');
        assert.equal(beside.value, 0);
        assert.equal(queries[2].GetData(beside, 4, 0), S_FALSE,
            'a count of a measurement closed since is not this one\'s');
    });

test('a surface a read-back is still filling keeps its memory until the pixels have landed',
    async()=>{
        // The program let go of a system-memory surface right after asking
        // for a target's pixels in it: given back at once, the heap handed the
        // span on before the played side's pixels came, which wrote them over
        // whatever had it by then.
        const shared = await sharedGuest({ ramBytes: 1 << 20, base: RAM_BASE });
        let next = RAM_BASE;
        /** @type {Map<number, number>} */
        const live = new Map();
        /** @type {string[]} */
        const strays = [];
        const gpu = createFakeDevice();
        const services = {
            // A renderer that reads back, so the pixels come from the played side.
            backend: createBackend({ scratches: testScratch,
                device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
                now: ()=>0 }),
            createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler',
                id: `sampler-${JSON.stringify(descriptor)}`, descriptor }),
            guest: shared.guest,
            allocate: (/** @type {number} */ bytes)=>{
                const at = next;
                next += (bytes + 0xfff) & ~0xfff;
                live.set(at, bytes);
                return at;
            },
            free: (/** @type {number} */ at)=>{
                live.delete(at);
            },
        };
        // What the played side writes back, where it lands.
        const d3d = acrossRings(services, { ...shared, raw: { ...shared.raw,
            setBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>{
                const owned = [...live].some(([base, size])=>at >= base
                    && at + bytes.length <= base + size);
                if (!owned)
                {
                    strays.push(`0x${at.toString(16)}+${bytes.length}`);
                }
                shared.raw.setBytes(at, bytes);
            } } });
        try
        {
            /** @type {{ device?: any }} */
            const out = {};
            assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
                backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
            D3D_OK);
            const device = out.device;
            /** @type {{ surface?: any }} */
            const back = {};
            assert.equal(device.GetBackBuffer(0, 0, 0, back), D3D_OK);
            const before = new Set(live.keys());
            /** @type {{ surface?: any }} */
            const offscreen = {};
            assert.equal(device.CreateOffscreenPlainSurface(8, 8, D3DFMT.X8R8G8B8,
                D3DPOOL.SYSTEMMEM, offscreen), D3D_OK);
            const base = [...live.keys()].find(at=>!before.has(at));
            assert.ok(base !== undefined, 'the surface has memory of its own');
            assert.equal(await device.GetRenderTargetData(back.surface, offscreen.surface), D3D_OK);
            assert.equal(offscreen.surface.release(), 0);
            assert.ok(live.has(base), 'still the surface\'s while its pixels are on the way');
            // The played side's renderer reads back when it gets to it.
            while (live.has(base))
            {
                await new Promise(resolve=>setTimeout(resolve, 10));
            }
            assert.equal(live.has(base), false, 'given back once they have come');
            assert.deepEqual(strays, [], 'nothing written where nothing is held');
        }
        finally
        {
            d3d.close();
        }
    });

test('a batch that looks at the objects at zero says how long the look took', async()=>{
    // The look is timed for the worker's account of its time: without a
    // present it comes every sixty-fourth batch, and only that batch answers.
    const { root, play, swept } = await toyAcross();
    for (let batch = 0; batch < 64; batch++)
    {
        /** @type {{ thing?: any }} */
        const out = {};
        root.CreateThing(out);
        play();
    }
    assert.equal(swept.length, 64);
    assert.deepEqual(swept.slice(0, 63), new Array(63).fill(undefined));
    assert.equal(typeof swept[63], 'number');
    assert.ok(/** @type {number} */ (swept[63]) >= 0);
});

test('a played call takes the recorded call\'s addresses and its services\' answers in order,'
    + ' and one that takes more or fewer says so', ()=>{
    /** @type {any} */
    let player = null;
    /** @type {any[]} */
    const seen = [];
    const root = {
        refCount: 1,
        /** @param {number} count @param {any} service */
        Make(count, service){
            const taken = [];
            for (let index = 0; index < count; index++)
            {
                taken.push(player.allocate());
                if (count === 3 && index === 0)
                {
                    make(1, [0x8000], [42]);
                }
            }
            seen.push({ taken, answers: [service.ask(), service.ask(), service.ask()] });
            return 0;
        },
    };
    // These calls read no guest memory: a lend would be a mistake of the test's.
    const unlent = ()=>assert.fail('no call here reads guest memory');
    player = createPlayer({ root,
        lend: { ahead: unlent, take: unlent, inPlace: unlent, owed: unlent,
            takeUpOwed: ()=>{} } });
    const writer = writerOverRing();
    /** @param {number} count @param {number[]} allocs @param {any[]} replies */
    const make = (count, allocs, replies)=>{
        writer.u8(OP.CALL);
        writer.u32(0);
        writer.string('Make');
        writer.u8(2);
        writer.value(count, ()=>undefined);
        writer.value({ ask(){} }, ()=>undefined);
        writer.u8((allocs.length ? SECTION.ALLOCS : 0) | (replies.length ? SECTION.REPLIES : 0));
        if (allocs.length)
        {
            writer.u32(allocs.length);
            allocs.forEach(writer.address);
        }
        if (replies.length)
        {
            writer.u32(replies.length);
            replies.forEach(reply=>writer.value(reply, ()=>undefined));
        }
        writer.u8(WAIT.NONE);
        const { buffer, length } = writer.give();
        player.read(buffer, (/** @type {any} */ call)=>{
            player.play(call);
        }, length);
    };
    make(2, [0x1000, 0x2000], [7, 'eight']);
    make(0, [], []);
    assert.deepEqual(seen, [
        { taken: [0x1000, 0x2000], answers: [7, 'eight', undefined] },
        { taken: [], answers: [undefined, undefined, undefined] },
    ], 'each call its own, from the first');
    make(3, [0x5000, 0x6000, 0x7000], [11]);
    assert.deepEqual(seen.slice(2), [
        { taken: [0x8000], answers: [42, undefined, undefined] },
        { taken: [0x5000, 0x6000, 0x7000], answers: [11, undefined, undefined] },
    ], 'a nested batch leaves the outer allocations and replies in place');
    assert.throws(()=>make(2, [0x3000], []), /allocated more than the recorded one in Make/);
    assert.throws(()=>make(1, [0x4000, 0x5000, 0x6000], []),
        /Make allocated less on the played device: it answered 0x0, 2 of the recording's objects/);
});

test('shader creation binds the output, never the port inside a guest span', async()=>{
    const { root, played } = await toyLoop();
    const memory = new Uint8Array(0x2000);
    const port = portOver(memory);
    const span = new GuestSpan(port, 0xffe, 4);
    for (const word of [0x43425844, 0x12345678])
    {
        port.set32(span.address, word);
        /** @type {{ thing?: any }} */
        const out = {};
        assert.equal(root.CreateVertexShader(span, out), D3D_OK);
        assert.equal(out.thing.Touch(), D3D_OK);
        assert.equal(played.seen.at(-1), word);
        assert.ok(span.guest === port);
    }
});

test('recorded indexed UP draws own both source arrays by the time the guest returns', async()=>{
    /** @type {Uint8Array[]} */
    const seen = [];
    const { d3d, sender } = await carried(createDirect3D9, { played: services=>{
        const root = createDirect3D9({ ...deviceRooms(), ...services });
        const create = root.CreateDevice.bind(root);
        /** @param {any} parameters @param {{ device?: any }} out @param {any[]} rest */
        root.CreateDevice = (parameters, out, ...rest)=>{
            const hr = create(parameters, out, ...rest);
            const draw = out.device.DrawIndexedPrimitiveUP.bind(out.device);
            out.device.DrawIndexedPrimitiveUP = (/** @type {any[]} */ ...args)=>{
                seen.push(Uint8Array.from(args[4]), Uint8Array.from(args[6]));
                return draw(...args);
            };
            return hr;
        };
        return root;
    } });
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
    D3D_OK);
    const memory = new Uint8Array(0x3100);
    const guest = portOver(memory);
    const indices = Uint8Array.of(0, 0, 2, 0, 1, 0);
    const vertices = Uint8Array.from({ length: 36 }, (_, i)=>i + 1);
    memory.set(indices, 0xfff);
    memory.set(vertices, 0x1ffd);
    assert.equal(out.device.BeginScene(), D3D_OK);
    assert.equal(out.device.SetFVF(FVF.XYZ), D3D_OK);
    assert.equal(out.device.DrawIndexedPrimitiveUP(D3DPT.TRIANGLELIST, 0, 3, 1,
        new GuestSpan(guest, 0xfff, indices.length), D3DFMT_INDEX.INDEX16,
        new GuestSpan(guest, 0x1ffd, vertices.length), 12), D3D_OK);
    memory.fill(0);
    assert.equal(out.device.EndScene(), D3D_OK);
    sender.flush();
    assert.deepEqual(seen, [indices, vertices]);
});

test('a service handed again and again is one stand-in, and each call\'s answers reach the played'
    + ' call that made them', async()=>{
    /** @type {number[]} */
    const recorded = [];
    /** @type {number[]} */
    const played = [];
    /** The services each side's device was handed, the played side's first. */
    const handed = [new Set(), new Set()];
    // The played side's device is made first.
    const into = [played, recorded];
    let made = 0;
    const { d3d, sender } = await carried(()=>{
        const seen = /** @type {number[]} */ (into.shift());
        const services = handed[made++];
        return {
            /** @param {{ value: () => number }} service */
            Ask(service){
                services.add(service);
                seen.push(service.value());
                return D3D_OK;
            },
        };
    });
    const service = { n: 0, value(){
        return ++this.n;
    } };
    const asks = ()=>{
        for (let n = 0; n < 500; n++)
        {
            d3d.Ask(service);
        }
        sender.flush();
    };
    for (let round = 0; round < 4; round++)
    {
        asks();
    }
    // A stand-in made at every call, with a closure for each of its functions, was a
    // ring run's garbage: 2000 calls, one stand-in.
    assert.deepEqual(handed.map(services=>services.size), [1, 1]);
    assert.equal(recorded.length, 2000);
    assert.deepEqual(played, recorded, 'each played call is given what its recording was');
    // The list its answers were kept in and the one of its arguments were made at every call.
    const bytes = await bytesMadeIn('remote/replay.js', asks);
    assert.ok(bytes < 500 * 8, `${bytes} bytes for 500 calls`);
});

test('D3D9 managed eviction lends the whole texture again only when sampled', async()=>{
    const { d3d, sender, shared } = await carried(createDirect3D9);
    const fold = shared.guest.foldRuns;
    let restored = 0;
    shared.guest.foldRuns = (address, length, take, seed)=>{
        restored += length;
        return fold(address, length, take, seed);
    };
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
    D3D_OK);
    const device = out.device;
    const make = (/** @type {number} */ pool = D3DPOOL.MANAGED)=>{
        /** @type {{ texture?: any }} */
        const made = {};
        assert.equal(device.CreateTexture(256, 128, 1, 0, D3DFMT.A8R8G8B8, pool, made), D3D_OK);
        return made.texture;
    };
    const first = make();
    const second = make();
    const ordinary = make(D3DPOOL.DEFAULT);
    const sent = ()=>sender.lentBy().unlocked ?? 0;
    const before = sent();
    const initial = restored;
    assert.equal(device.SetTexture(0, first), D3D_OK);
    assert.equal(device.EvictManagedResources(), D3D_OK);
    assert.equal(device.EvictManagedResources(), D3D_OK);
    assert.equal(sent(), before);
    assert.equal(restored, initial);
    const draw = ()=>device.commands(new Uint8Array(0), []);
    draw();
    assert.equal(sent(), before + 131072);
    draw();
    assert.equal(sent(), before + 131072);
    assert.equal(device.SetTexture(0, ordinary), D3D_OK);
    draw();
    assert.equal(sent(), before + 131072);
    assert.equal(device.SetTexture(0, second), D3D_OK);
    draw();
    assert.equal(sent(), before + 262144);
    assert.equal(restored - initial, 262144);
    assert.equal(device.EvictManagedResources(), D3D_OK);
    draw();
    assert.equal(sent(), before + 393216);
});
