/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How the drawing APIs' objects count their references, for the bridge's COM
 * seam (`bridge/com-seam.js`).
 *
 * The APIs behind this seam model their own lifetimes: a Direct3D surface
 * counts its references, a DirectDraw surface dies with its root, and both
 * decide when a Reset may proceed by looking at those counts. Handing them to
 * `createComObject` would give every object a second count that agrees with the
 * first only by accident, and the first is the one the API's own rules read.
 *
 * So each is published through the seam's adapter, and what this file adds is
 * how that adapter counts: every count is the API object's own, what the guest
 * did to it in a command ring is settled first, a count can live in a word of
 * guest memory (`createCountCells`), the release that ends the object tells
 * each interface (`released`) and gives up the way back from all its
 * pointers, and what that release owes the program is called before it
 * answers (`owe`). Which interfaces an object has now (`supports`), answers
 * to (`answers`) and refuses with a word of its own (`refusal`) are the API
 * object's to say.
 */

import { AFTER_UNBIND } from '../d3d10/binding.js';
import { createComPublisher } from '../../bridge/com-seam.js';

/**
 * @typedef {import('../../bridge/com-seam.js').ComInterfaceDescription} InterfaceDescriptor
 *           Its methods' `target` is the API object, not the adapter: an
 *           implementation never sees this file.
 */

/**
 * What the descriptions of a kind of object say for every one of it, read once: what each is told
 * at the end, and the kind's `settles`, `state` and `maker`.
 *
 * @typedef {{ released: ((target: any, pointers: Iterable<number>) => void)[],
 *     settles: InterfaceDescriptor['settles'], state: InterfaceDescriptor['state'],
 *     maker: InterfaceDescriptor['maker'] }} Kind
 */
/** By its descriptions. @type {WeakMap<object, Kind>} */
const kinds = new WeakMap();
/** @param {ReadonlyMap<string, InterfaceDescriptor>} declared @returns {Kind} */
const kindOf = declared=>{
    let kind = kinds.get(declared);
    if (kind === undefined)
    {
        const all = [...declared.values()];
        kind = { released: all.flatMap(one=>one.released ?? []),
            settles: all.find(one=>one.settles)?.settles, state: all.find(one=>one.state)?.state,
            // cold: once a kind.
            maker: all.find(one=>one.maker)?.maker };
        kinds.set(declared, kind);
    }
    return kind;
};

/**
 * How an API's object is counted: as it counts itself.
 */
class CountedByTheApi {
    #shared;
    #seat;
    #kind;
    /** Whether the latest release ended the object, which the bridge asks next. */
    #gone = false;

    /**
     * @param {{ withdraw: (api: any) => void, cells: CountCells | null,
     *     besides: WeakMap<object, CountedByTheApi[]>, unbound: CountedByTheApi[],
     *     settleOwed: () => unknown }} shared  `withdraw` removes every interface on a late
     *     unbind; `besides` the published ones that share a count, by it; `settleOwed` makes the
     *     calls into the program a release left owing (`createPublisher`'s `owe`)
     * @param {import('../../bridge/com-seam.js').ComSeat} seat
     */
    constructor(shared, seat){
        this.#shared = shared;
        this.#seat = seat;
        this.#kind = kindOf(seat.declared);
        const { counter } = seat.api;
        if (counter?.shared === true)
        {
            const beside = shared.besides.get(counter);
            if (beside === undefined)
            {
                shared.besides.set(counter, [this]);
            }
            else
            {
                beside.push(this);
            }
        }
    }

    /**
     * What the guest did that the object's count has to meet before it is
     * read or lowered here -- a binding it made in a command ring that holds
     * the object -- is made first.
     */
    /** @param {boolean} [held]  the program has a reference: no call before moves what it does */
    #settle(held = false){
        const { unbound } = this.#shared;
        while (unbound.length > 0)
        {
            /** @type {CountedByTheApi} */ (unbound.pop()).endUnbound();
        }
        const { api, pointers } = this.#seat;
        const { settles } = this.#kind;
        if (settles === undefined)
        {
            api.settleGuestRefs?.(pointers);
            return;
        }
        held || settles(api, pointers);
    }

    #finish(){
        const { api, pointers } = this.#seat;
        this.#gone = true;
        const { released } = this.#kind;
        for (let index = 0; index < released.length; index++)
        {
            released[index](api, pointers);
        }
        this.#seat.forgetAll();
    }

    /**
     * A texture and its levels have one count, and the last Release comes through whichever of
     * them: the others published end with it, and nobody asks the bridge about those.
     */
    #finishBeside(){
        const { counter } = this.#seat.api;
        if (counter?.shared === true && counter.destroyed)
        {
            this.#shared.besides.get(counter)?.forEach(one=>one.endBeside());
            this.#shared.besides.delete(counter);
        }
    }

    /** Its count ended through another object, if it has not itself. */
    endBeside(){
        if (!this.#gone)
        {
            this.#finish();
            this.#shared.withdraw(this.#seat.api);
        }
    }

    /**
     * Every interface pointer goes with the object at the bridge then,
     * and not while the object says it outlives the count that went, as
     * a DirectDraw object does while another generation is held.
     */
    destroyed(){
        return this.#gone;
    }

    /**
     * Whether an interface whose count went to zero may still be called
     * through the pointer the program kept: an object its device owns
     * says so, and the bridge then keeps the interface published. One the device has bound is
     * handed out again at the pointer it always had, and goes on there.
     *
     * @param {string} id
     */
    reachable(id){
        const { api } = this.#seat;
        const { counter } = api;
        return (counter?.held !== undefined && (counter.held > 0 || counter.value > 0))
            || (typeof api.unbound === 'function' && api.refCount > 0)
            || (typeof api.reachable === 'function' && api.reachable(id) === true);
    }

    /**
     * Where a method that runs in the guest finds the object's memory:
     * its kind's answer, the object's own, or nothing for an object that keeps none.
     */
    guestState(){
        const { api } = this.#seat;
        const { state } = this.#kind;
        if (state !== undefined)
        {
            return state(api);
        }
        return typeof api.guestState === 'function' ? api.guestState() : 0;
    }

    /**
     * Where the guest's AddRef and Release find the object's count, or
     * nothing for an object that keeps it on the host.
     */
    countCell(){
        const { cells } = this.#shared;
        return cells ? cells.of(this.#seat.api.counter) : 0;
    }

    /**
     * Where the count its crossings of zero move is kept, for an object
     * whose first reference is one on another (`ReferenceCount.owner`).
     */
    ownerCell(){
        const { cells } = this.#shared;
        const owner = this.#seat.api.counter?.owner;
        return cells && owner ? cells.of(owner) : 0;
    }

    /** Where the count of the object that made this one is kept, for its GetDevice. */
    makerCell(){
        const { maker } = this.#kind;
        if (maker === undefined)
        {
            return undefined;
        }
        const { cells } = this.#shared;
        const made = maker(this.#seat.api);
        return cells && made ? cells.of(made.counter) : 0;
    }

    /** The calls into the program a release left owing (`owe`). */
    afterRelease(){
        return this.#shared.settleOwed();
    }

    /**
     * Told the interface it came through, since DirectDraw's generations count apart. Its
     * pointer goes on the way back: one QueryInterface answered never came through `publish`,
     * and a program hands it to SetTexture. One more of an object the program holds is the same
     * whatever waits in its device's ring; from none, what is let go there comes first.
     *
     * @param {string | undefined} id
     */
    addRef(id){
        this.#settle((this.#seat.api.counter?.value ?? 0) > 0);
        if (id !== undefined)
        {
            this.#seat.remember(id);
        }
        return this.#seat.api.addRef?.(id) ?? 1;
    }

    /**
     * The object's own release, and the one moment this file learns that an
     * object is over.
     *
     * An API that does not count references at all is left alone: nothing
     * it answers means "gone", and reading its zero that way would forget a
     * live object on its first Release.
     *
     * A count of zero is not the whole test either. DirectDraw counts per
     * interface generation, so one generation reaching zero says nothing
     * about the object -- three others may still be held, and the program
     * still holds their pointers. Those objects report `destroyed`, and
     * that is what decides it for them.
     *
     * @param {string | undefined} id
     */
    release(id){
        const { api } = this.#seat;
        const { cells } = this.#shared;
        if (typeof api.release !== 'function')
        {
            return 0;
        }
        this.#settle();
        const left = api.release(id);
        if (api.counter?.destroyed)
        {
            cells?.giveBack(api.counter);
        }
        if (left === 0 && api.destroyed !== false)
        {
            this.#finish();
            this.#finishBeside();
        }
        else if (left === 0 && api.bound > 0 && typeof api.unbound === 'function'
            && !api[AFTER_UNBIND])
        {
            this.#awaitUnbound();
        }
        else if (left === 0 && api.counter?.held > 0)
        {
            this.#awaitLetGo();
        }
        return left;
    }

    /**
     * A zero crossing can precede the last binding. A getter can also restore a reference before
     * that binding goes. Apart from `release`, which would make the closure's room at each call.
     */
    #awaitUnbound(){
        this.#seat.api[AFTER_UNBIND] = ()=>this.#afterUnbind();
    }

    /**
     * Direct3D 8's and 9's: the device keeps one it binds past the program's last Release, and
     * unbinding it is no call of the program's on it.
     */
    #awaitLetGo(){
        this.#seat.api.counter.whenUnbound = ()=>this.#afterUnbind();
    }

    #afterUnbind(){
        this.#shared.unbound.push(this);
    }

    /** What an unbinding ended, once the call that unbound it is over (`createPublisher`). */
    endUnbound(){
        const { api } = this.#seat;
        if (api.destroyed === true && !this.#gone)
        {
            this.endBeside();
            this.#finishBeside();
            if (api.counter?.destroyed)
            {
                this.#shared.cells?.giveBack(api.counter);
            }
        }
    }
}

/**
 * What an object counts its references with (`d3d9/resources.js`, `ReferenceCount`).
 *
 * @typedef {Object} Counter
 * @property {(cell: import('../d3d9/resources.js').CountCell | null) => void} place
 * @property {number} placed
 * @property {boolean} [destroyed]
 * @property {boolean} [shared]  whether several objects are counted by it (a texture's)
 * @property {(() => void) | null} [whenUnbound]  told as an unbinding ends it, no Release
 */

/**
 * @typedef {Object} CountCells
 * @property {(counter: Counter | undefined) => number} of  The address of the
 *           word the counter keeps its count in, placing it there first; 0 for
 *           none.
 * @property {(counter: Counter, pointer: number) => void} hands  The interface pointer the guest
 *           hands out for its object (`getDeviceCode`), after the count.
 * @property {(counter: Counter) => void} giveBack  The counter keeps its count on
 *           the host again, and its word goes back.
 */

/**
 * Words of guest memory for objects' reference counts, so that the guest's
 * AddRef and Release (`bridge/internal/vtable.js`) can answer one that is
 * not a zero crossing without coming into the host. They come out of pages
 * of the guest's heap, two words at a time (`hands`): a heap block per object would cost
 * the arena a block's overhead for every texture a program makes.
 *
 * @param {{ allocate: (bytes: number) => number,
 *           memory: { readU32: (address: number) => number,
 *                     writeU32: (address: number, value: number) => void,
 *                     compareExchangeU32?: (address: number, expected: number,
 *                         value: number) => number } }} deps
 * @returns {CountCells}
 */
export function createCountCells({ allocate, memory }){
    const PAGE = 4096;
    const CELL = 8;
    /** @type {number[]} */
    const spare = [];
    let next = 0;
    let end = 0;
    const take = ()=>{
        const reused = spare.pop();
        if (reused !== undefined)
        {
            return reused;
        }
        if (next === end)
        {
            const page = allocate(PAGE);
            if (page === 0)
            {
                return 0;
            }
            next = page;
            end = page + PAGE;
        }
        const at = next;
        next += CELL;
        return at;
    };
    return {
        of(counter){
            if (!counter || typeof counter.place !== 'function' || counter.destroyed)
            {
                return 0;
            }
            if (counter.placed === 0)
            {
                const address = take();
                if (address === 0)
                {
                    return 0;
                }
                memory.writeU32(address + 4, 0);
                counter.place({
                    address,
                    read: ()=>memory.readU32(address),
                    write: value=>memory.writeU32(address, value >>> 0),
                    ...(memory.compareExchangeU32 === undefined ? {} : {
                        exchange: (/** @type {number} */ expected, /** @type {number} */ value)=>
                            /** @type {(a: number, e: number, v: number) => number} */
                            (memory.compareExchangeU32)(address, expected >>> 0, value >>> 0),
                    }),
                });
            }
            return counter.placed;
        },
        hands(counter, pointer){
            if (counter.placed !== 0)
            {
                memory.writeU32(counter.placed + 4, pointer);
            }
        },
        giveBack(counter){
            const address = counter.placed;
            if (address !== 0)
            {
                counter.place(null);
                memory.writeU32(address + 4, 0);
                spare.push(address);
            }
        },
    };
}


/**
 * Publishes API objects as COM interfaces (`bridge/com-seam.js`), counted as
 * the APIs count them.
 *
 * `objectAt` answers null for a null pointer -- unbinding a texture is
 * SetTexture with one -- and for one whose object was released: a program
 * that goes on using one is doing what it would be doing on Windows, and
 * null makes that a call that fails rather than one that faults. `count` is
 * the pointers a program can still call through; a build where it only ever
 * rises is one where nothing is being given back.
 *
 * @param {Object} deps
 * @param {(object: any, interfaceId: string) => number} deps.publishInterface
 *        The bridge's, which lays the vtable out in guest memory.
 * @param {(object: any, interfaceId: string) => boolean} [deps.unpublishInterface]
 *        The bridge's, which gives an interface back; without it an object
 *        given back leaves only this file's way back to it.
 * @param {CountCells} [deps.cells]  Where objects that can keep their count in
 *        the guest keep it; on the host, without.
 * @param {() => unknown} [deps.currentThread]  The thread whose call is being answered.
 * @returns {import('../../bridge/com-seam.js').ComPublisher & {
 *             owe: (call: (thread: unknown) => unknown) => void,
 *             countCell: (api: any) => number, hands: (api: any, pointer: number) => void }}
 */
export function createPublisher({ publishInterface, unpublishInterface, cells, currentThread }){
    /**
     * Calls into the program that an object going owes it -- the Release of
     * an interface of the program's that its private data held -- made one
     * after another on the releasing thread once the Release that ended it
     * is done, and waited for before the program hears its answer.
     *
     * @type {((thread: unknown) => unknown)[]}
     */
    const owed = [];
    /** @returns {unknown} a promise while the calls are made */
    const settleOwed = ()=>{
        if (owed.length === 0)
        {
            return undefined;
        }
        const thread = currentThread?.();
        /** @returns {unknown} */
        const next = ()=>{
            const call = owed.shift();
            if (!call)
            {
                return 0;
            }
            const made = call(thread);
            return typeof (/** @type {any} */ (made))?.then === 'function'
                ? /** @type {Promise<unknown>} */ (made).then(next) : next();
        };
        return next();
    };

    const shared = { withdraw: (/** @type {any} */ api)=>publisher.unpublish(api),
        // Ended by an unbinding, in the middle of a device's call: what their end sets off (a
        // ring played, records for the graphics thread) waits for the next AddRef or Release,
        // which is the program's own. No more than a device binds: each took a Release to get here.
        unbound: /** @type {CountedByTheApi[]} */ ([]),
        besides: new WeakMap(),
        cells: cells ?? null, settleOwed };
    const publisher = createComPublisher({
        publishInterface,
        unpublishInterface,
        counting: seat=>new CountedByTheApi(shared, seat),
        offers: (api, id)=>typeof api.supports !== 'function' || api.supports(id),
        answers: (api, id, through)=>typeof api.answers !== 'function'
            || api.answers(id, through),
        refusal: (api, id)=>(typeof api.refusal === 'function' ? api.refusal(id) : undefined),
    });
    return {
        ...publisher,
        /**
         * A call into the program to make once the Release being answered is
         * done (`settleOwed`).
         *
         * @param {(thread: unknown) => unknown} call
         */
        owe(call){
            owed.push(call);
        },
        /**
         * The word of guest memory an object's count is kept in, placed there
         * now if it is not yet; 0 for an object that keeps it on the host.
         *
         * @param {any} api
         */
        countCell: api=>(cells ? cells.of(api.counter) : 0),
        /**
         * The pointer the guest hands out for an object from now on, where its count is the
         * guest's: what its resources' GetDevice answers.
         *
         * @param {any} api @param {number} pointer
         */
        hands: (api, pointer)=>void (api.counter && cells?.hands(api.counter, pointer)),
    };
}
