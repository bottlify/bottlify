/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Publishing a library's own objects as COM interfaces, written once.
 *
 * The bridge's vtable publisher (`internal/vtable.js`) lays an interface out
 * in guest memory and answers IUnknown's three for whatever object it is
 * handed: QueryInterface by `interfaceFor`, AddRef and Release by the
 * object's own. A library whose objects model their own lifetimes -- a
 * Direct3D surface, a DirectSound buffer, a DirectInput device -- cannot be
 * handed over as it is: its methods take the library's object, not a COM
 * record, and its counts follow the library's rules. So it is handed over
 * through an adapter, and this is that adapter, the same for every library:
 *
 * - **identity**: one adapter per library object, however often it is
 *   published, because the bridge memoises by the object it is given and two
 *   adapters for one buffer are two identities to a program comparing
 *   pointers;
 * - **the table**: one method list per interface description, IUnknown's
 *   three first (but for a `bare` one), each method run on the library's
 *   object; shared by every object of that description, as a compiled program
 *   shares one vtable among all instances of a class -- a list per object
 *   built a table of stubs per object, and the stubs come out of a table of
 *   sixteen thousand;
 * - **QueryInterface's answer**: IID_IUnknown answers one record whichever
 *   interface it is asked through (or the interface marked `identity`), a
 *   `sharedWith` interface answers with the pointer of the one whose table
 *   holds its slots and more, anything else undeclared, not offered now or
 *   refused by its description is refused and counted, with the object's own
 *   word where it has one;
 * - **the way back**: the library object behind a pointer a program hands in,
 *   for as long as the bridge keeps that pointer.
 *
 * What differs between libraries -- how references are counted -- is what a
 * library gives as `counting`.
 */

import { wholeAddress } from '../../system/address.js';
import { partsOf } from '../../system/signature.js';
import { SmallSet } from '../../system/small.js';

/** IID_IUnknown. Every object answers to it. */
export const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';

/** The head of every COM vtable, in the only order it is ever in. */
export const IUNKNOWN_METHODS = Object.freeze([
    Object.freeze({ name: 'QueryInterface', sig: 'HRESULT QueryInterface(REFIID riid, void '
        + '**ppvObject)',
    builtin: 'queryInterface' }),
    Object.freeze({ name: 'AddRef', sig: 'ULONG AddRef(void)', builtin: 'addRef' }),
    Object.freeze({ name: 'Release', sig: 'ULONG Release(void)', builtin: 'release' }),
]);

/**
 * An interface's methods by their signatures, each with what answers it; one with nothing keeps
 * its place. An implementation under a name the interface does not have is refused, for it would
 * answer nobody: a derived interface's is narrowed first (`handlersOf`).
 *
 * @template M
 * @param {string} id @param {readonly string[]} signatures  after IUnknown's three
 * @param {Record<string, M>} implemented  by name
 * @returns {{ sig: string, name: string, method: M | undefined }[]}
 */
export function methodsBy(id, signatures, implemented){
    const methods = signatures.map(sig=>{
        const { name } = partsOf(sig);
        return { sig, name, method: implemented[name] };
    });
    const names = new Set(methods.map(({ name })=>name));
    const stray = Object.keys(implemented).filter(name=>!names.has(name));
    if (stray.length > 0)
    {
        throw new Error(`COM: ${id} has no ${stray.join(', ')}, and what is under that name`
            + ' answers nobody');
    }
    return methods;
}

/**
 * Of a derived interface's implementation, what its base has.
 *
 * @template M
 * @param {readonly string[]} signatures  the base's @param {Record<string, M>} derived
 * @returns {Record<string, M>}
 */
export function handlersOf(signatures, derived){
    const names = new Set(signatures.map(sig=>partsOf(sig).name));
    return Object.fromEntries(Object.entries(derived).filter(([name])=>names.has(name)));
}

/**
 * IUnknown with its counts kept at their traps, for an interface marked
 * `countedInHost`: the bridge's owner lookup refuses a pointer it never published.
 * Release also looks at the table word, which a runtime that checks `this`
 * does before it lets a reference go.
 */
const IUNKNOWN_IN_HOST = Object.freeze(IUNKNOWN_METHODS.map(method=>(
    method.builtin === 'queryInterface'
        ? method
        : Object.freeze({ ...method, atTrap: true,
            ...method.builtin === 'release' ? { checksTable: true } : {} }))));

/**
 * @typedef {Object} ComMethodDescription
 * @property {string} name
 * @property {number} [argBytes]  Counting the interface pointer.
 * @property {string} [sig]  The signature that declares the call (`shapeOf`); without `this`.
 * @property {(target: any, args: number[]) => any} [invoke]
 *           `target` is whatever the table's methods run on: the published
 *           object itself (`methodTable`), or the library's object behind an
 *           adapter (`createComPublisher`).
 * @property {(builder: import('./internal/vtable.js').GuestSlotBuilder) => number} [guest]
 *           Guest code for the slot (`internal/vtable.js`).
 * @property {(call: number[]) => number | undefined} [inPlace]
 * @property {Record<number, 'f32' | 'f64'>} [floats]
 * @property {number[]} [quadwords]
 * @property {Record<number, number>} [structs]
 * @property {string} [returns]
 *           How the bridge reads and answers the arguments (`internal/vtable.js`);
 *           carried into the table as they are.
 */

/**
 * @typedef {Object} ComInterfaceDescription
 * @property {string} id
 * @property {readonly ComMethodDescription[]} methods
 *           In vtable order, after IUnknown's three unless `bare`.
 * @property {boolean} [bare]
 *           The interface does not derive from IUnknown: its table starts with
 *           its own first method, and nothing can Release its pointer.
 * @property {string} [sharedWith]
 *           The interface this one is a front part of: asked for, it answers
 *           with that one's pointer and table, as single inheritance lays it
 *           out. Ignored where that interface is not declared beside it.
 * @property {boolean} [identity]
 *           This interface's pointer is the object's IUnknown, as single
 *           inheritance lays out a Direct3D 8 or 9 object or the wide
 *           IDirectInput7: QueryInterface for IUnknown answers it. An object
 *           with none answers IUnknown with a table of its own.
 * @property {(target: any) => number | undefined} [refuses]
 *           Why QueryInterface does not hand this interface out on this object
 *           now, or undefined when it does: the HRESULT it answers instead.
 * @property {number} [stranger]
 *           What its methods answer when called through a pointer that never
 *           was one of its objects (`internal/vtable.js`).
 * @property {boolean} [countedInHost]
 *           AddRef and Release go to the host, not the guest routine that
 *           counts through the pointer it is given: for an interface whose
 *           runtime checks `this` -- it answers through a released pointer or
 *           one that never was its object -- where the guest routine reads
 *           whatever the pointer points at.
 * @property {((target: any, pointers: Iterable<number>) => void)
 *     | ((target: any, pointers: Iterable<number>) => void)[]} [released]
 *           Not read here: a counting that ends objects calls it
 *           (`graphics/seam/com.js`).
 * @property {(target: any, pointers: any) => void} [settles]
 *           Nor this: what the program did in the guest that the object's count has to meet is
 *           made, before a reference is taken or given back on the host.
 * @property {(target: any) => number} [state]
 *           Nor this: the object's state word (`ComCounting`), asked as it is published. Said of
 *           the kind, as closures of each object's own were most of what publishing one made.
 * @property {(target: any) => any} [maker]
 *           Nor this: the object that made this one, whose pointer its GetDevice answers.
 */

/** By head, then by description. @type {WeakMap<object, WeakMap<object, readonly any[]>>} */
const tables = new WeakMap();

/**
 * An interface's whole method list, IUnknown's three first unless it is
 * bare, made once per description: the bridge builds a table of stubs once
 * per list, so every object of one description has to hand it the same one.
 * Each method is run on the object the bridge was given.
 *
 * @param {{ methods: readonly any[], bare?: boolean }} description
 * @param {readonly any[]} [head]  IUnknown's three as this object has them:
 *        the bridge's own, or an aggregated object's that call through its
 *        controlling unknown (`win32/ole32/objects.js`).
 * @returns {readonly any[]}
 */
export function methodTable(description, head = IUNKNOWN_METHODS){
    let byDescription = tables.get(head);
    if (!byDescription)
    {
        byDescription = new WeakMap();
        tables.set(head, byDescription);
    }
    let table = byDescription.get(description);
    if (!table)
    {
        table = Object.freeze([...description.bare ? [] : head, ...description.methods]);
        byDescription.set(description, table);
    }
    return table;
}

/** @type {WeakMap<object, { id: string, methods: readonly any[] }>} */
const adaptedRecords = new WeakMap();

/**
 * The shared interface record, each method run on the library's object behind the adapter
 * the call arrived through rather than on the adapter, which is what lets one
 * list serve every object of its description. A method's undefined answer is
 * S_OK.
 *
 * @param {ComInterfaceDescription} description
 */
function adaptedRecord(description){
    let record = adaptedRecords.get(description);
    if (!record)
    {
        const stranger = description.stranger === undefined
            ? {}
            : { stranger: description.stranger };
        const methods = methodTable({ bare: description.bare,
            methods: description.methods.map(method=>{
                const invoke = method.invoke;
                return invoke
                    ? { ...method, ...stranger,
                        invoke: (/** @type {any} */ adapter, /** @type {number[]} */ args)=>
                            invoke(adapter.api, args) ?? 0 }
                    : { ...method, ...stranger };
            }) }, description.countedInHost ? IUNKNOWN_IN_HOST : IUNKNOWN_METHODS);
        record = Object.freeze({ id: description.id, methods });
        adaptedRecords.set(description, record);
    }
    return record;
}

/**
 * What a counting is given for its object.
 *
 * @typedef {Object} ComSeat
 * @property {any} api  The library's object.
 * @property {ReadonlyMap<string, ComInterfaceDescription>} declared
 *           Its interfaces, by id, as the first publish named them.
 * @property {{ has: (pointer: number) => boolean, size: number } & Iterable<number>} pointers
 *           Every pointer the way back knows for it.
 * @property {(id: string) => void} remember
 *           Puts the pointer the bridge has laid out for `id` on the way back:
 *           a pointer QueryInterface answered never came through `publish`,
 *           and a program hands such pointers back too.
 * @property {() => void} forgetAll
 *           The way back from every pointer goes, for an object that is over.
 */

/**
 * How one object's references are counted: what the bridge's AddRef and
 * Release, and its questions after a release, are answered with.
 *
 * @typedef {Object} ComCounting
 * @property {(id: string | undefined) => number} addRef
 *           With the interface it came through, for a library that counts per
 *           interface; undefined for one the host takes itself.
 * @property {(id: string | undefined) => number} release
 * @property {() => boolean} destroyed
 *           Whether the latest release ended the object, and with it every
 *           interface it was published as; otherwise a zero ends only the one
 *           it came through.
 * @property {(id: string) => boolean} [reachable]
 *           Whether an interface at a count of zero may still be called
 *           through the pointer the program kept.
 * @property {() => number} [guestState]  `internal/vtable.js`'s state word.
 * @property {() => number} [countCell]   `internal/vtable.js`'s count word.
 * @property {() => number} [ownerCell]   `internal/vtable.js`'s owner word.
 * @property {() => number | undefined} [makerCell]  And its maker's, undefined for one of a
 *     kind that is made by no other.
 * @property {() => unknown} [afterRelease]
 *           The calls into the program a release left owing, which the bridge
 *           makes and waits for before it answers the Release.
 */

/**
 * The counting an object gets when its library says nothing: every call is
 * the library object's own, and it says when it is over with `destroyed`.
 *
 * @param {ComSeat} seat
 * @returns {ComCounting}
 */
export const countedByTheObject = ({ api })=>new CountedByTheObject(api);

class CountedByTheObject {
    /** @param {any} api */
    constructor(api){
        this.api = api;
    }

    /** @param {string | undefined} id */
    addRef(id){
        return this.api.addRef?.(id) ?? 1;
    }

    /** @param {string | undefined} id */
    release(id){
        return this.api.release?.(id) ?? 0;
    }

    destroyed(){
        return this.api.destroyed === true;
    }

    /** @param {string} id */
    reachable(id){
        return this.api.reachable?.(id) === true;
    }

    guestState(){
        return this.api.guestState?.() ?? 0;
    }
}

/**
 * @typedef {Object} ComPublisher
 * @property {(api: any, interfaces: readonly ComInterfaceDescription[], id: string,
 *             context?: any) => number} publish
 *           The pointer for `id`, 0 where the bridge refused it. The first
 *           publish of an object fixes its interfaces and its counting
 *           (`context` is handed to `counting` then).
 * @property {(api: any) => void} unpublish
 *           Gives back every interface the object was published as, for one
 *           the program has no Release for.
 * @property {(pointer: number) => any} objectAt
 *           The library object a pointer names; null for 0, for a pointer not
 *           published here and for one whose object was let go.
 * @property {(pointer: number) => string | null} interfaceAt
 *           Which interface a pointer is, or null: a reference taken through a
 *           pointer the program passed is that interface's.
 * @property {(api: any) => any} adapterFor  The adapter, or null.
 * @property {() => number} count  Pointers the way back still knows.
 * @property {(told: (pointer: number) => void) => void} onForgotten
 *           `told`, one there is, hears of each pointer that stands for its object no more,
 *           before it can be another's.
 * @property {() => Record<string, number>} refused
 *           Interface ids asked for and refused, with counts: a program that
 *           did not get one takes another path silently, and which one it
 *           wanted is the only trace of that.
 */

/**
 * An interface list as an object's queries read it, made once for each list.
 *
 * @typedef {{ byId: Map<string, ComInterfaceDescription>,
 *     identity: ComInterfaceDescription | undefined }} Declared
 * @type {WeakMap<object, Declared>}
 */
const declaredLists = new WeakMap();
/** @param {readonly ComInterfaceDescription[]} interfaces @returns {Declared} */
function declaredIn(interfaces){
    let declared = declaredLists.get(interfaces);
    if (!declared)
    {
        declared = { byId: new Map(interfaces.map(entry=>[entry.id, entry])),
            identity: interfaces.find(entry=>entry.identity === true) };
        declaredLists.set(interfaces, declared);
    }
    return declared;
}

/**
 * What the bridge is given for a library's object (`internal/vtable.js`), and what its
 * counting is (`ComSeat`). A class, its methods the prototype's: a program holds these by the
 * ten thousand, and a literal's closures were kilobytes each.
 */
class Adapter {
    #seam;
    #declared;
    /** @type {ComCounting} */
    #counts;

    // Most resources publish one pointer and one IID. Keep these inline
    // until a second entry or a consumer asks for a live set of pointers.
    #pointer = 0;
    /** @type {SmallSet<number> | null} */
    #pointers = null;
    /** @type {string | null} */
    #primary = null;
    /** @type {SmallSet<string> | null} */
    #ids = null;

    get pointers(){
        if (!this.#pointers)
        {
            this.#pointers = new SmallSet();
            if (this.#pointer)
            {
                this.#pointers.add(this.#pointer);
                this.#pointer = 0;
            }
        }
        return this.#pointers;
    }

    /** The reverse lookup may use this adapter for its first IID. */
    get id(){
        return this.#primary;
    }

    /** @param {any} seam @param {any} api @param {Declared} declared @param {any} context */
    constructor(seam, api, declared, context){
        this.#seam = seam;
        this.#declared = declared;
        this.api = api;
        this.nullInterface = seam.nullInterface;
        this.#counts = seam.counting(this, context);
    }

    get declared(){
        return this.#declared.byId;
    }

    /** @param {string} id */
    #has(id){
        return !this.#seam.offers || this.#seam.offers(this.api, id);
    }

    /** @param {string} id */
    interfaceFor(id){
        const unknown = id === IID_IUNKNOWN;
        // An object that says which interfaces it has says it now: one
        // may come to answer an interface it did not when published.
        if (!unknown && !this.#has(id))
        {
            return this.#seam.refuse(id);
        }
        const { byId, identity } = this.#declared;
        const named = unknown ? identity : byId.get(id);
        if (!named)
        {
            return unknown ? { id, methods: IUNKNOWN_METHODS } : this.#seam.refuse(id);
        }
        if (!unknown && named.refuses?.(this.api) !== undefined)
        {
            return this.#seam.refuse(id);
        }
        const whole = named.sharedWith === undefined ? undefined : byId.get(named.sharedWith);
        const answer = whole ?? named;
        const record = adaptedRecord(answer);
        return record.id === id ? record : { id, sharedWith: answer.id, methods: record.methods };
    }

    /**
     * What QueryInterface answers for `id`.
     *
     * @param {string} id @param {string} [through]  the interface asked through
     */
    queryFor(id, through){
        const { answers } = this.#seam;
        return !answers || answers(this.api, id, through) ? this.interfaceFor(id) : null;
    }

    /**
     * What QueryInterface answers for an interface it has not: its
     * description's word, the object's own, or E_NOINTERFACE. One the
     * object has not at all is refused for that, before why this one
     * could not be made.
     *
     * @param {string} id
     * @returns {number | undefined}
     */
    refusal(id){
        return (this.#has(id) ? this.declared.get(id)?.refuses?.(this.api) : undefined)
            ?? this.#seam.refusal?.(this.api, id);
    }

    /** @param {string} [id] */
    addRef(id){
        return this.#counts.addRef(id);
    }

    /** @param {string} [id] */
    release(id){
        return this.#counts.release(id);
    }

    get destroyed(){
        return this.#counts.destroyed();
    }

    /** @param {string} id */
    reachable(id){
        return this.#counts.reachable?.(id) ?? false;
    }

    guestState(){
        return this.#counts.guestState?.() ?? 0;
    }

    countCell(){
        return this.#counts.countCell?.() ?? 0;
    }

    ownerCell(){
        return this.#counts.ownerCell?.() ?? 0;
    }

    makerCell(){
        return this.#counts.makerCell?.();
    }

    afterRelease(){
        return this.#counts.afterRelease?.();
    }

    /** @param {number} pointer */
    forgotten(pointer){
        const key = wholeAddress(pointer);
        if (this.#pointers ? this.#pointers.delete(key) : key !== 0 && this.#pointer === key)
        {
            this.#pointer = 0;
            this.#seam.forget(key);
        }
    }

    /** The way back from a pointer the bridge laid out. @param {number} pointer @param {string} id */
    record(pointer, id){
        const key = wholeAddress(pointer);
        this.#primary ??= id;
        const was = this.#seam.byPointer.get(key);
        if (was !== undefined && was.api !== this.api)
        {
            // Another object's, which went with no word of it.
            this.#seam.forget(key);
        }
        if (this.#primary === id)
        {
            this.#seam.byPointer.set(key, this);
        }
        else
        {
            this.#seam.byPointer.set(key, { api: this.api, id });
            if (!this.#ids)
            {
                this.#ids = new SmallSet();
                this.#ids.add(this.#primary);
            }
            this.#ids.add(id);
        }
        if (!this.#pointers && (!this.#pointer || this.#pointer === key))
        {
            this.#pointer = key;
        }
        else
        {
            this.pointers.add(key);
        }
    }

    /** @param {string} id */
    remember(id){
        const pointer = this.#seam.publishInterface(this, id);
        const key = wholeAddress(pointer);
        if (key !== 0 && !(this.#pointers?.has(key) ?? this.#pointer === key))
        {
            this.record(pointer, id);
        }
    }

    forgetAll(){
        if (this.#pointer)
        {
            this.#seam.forget(this.#pointer);
            this.#pointer = 0;
        }
        if (this.#pointers)
        {
            for (const pointer of this.#pointers)
            {
                this.#seam.forget(pointer);
            }
            this.#pointers.clear();
        }
    }

    unpublish(){
        const { unpublishInterface } = this.#seam;
        if (this.#ids)
        {
            for (const id of this.#ids)
            {
                unpublishInterface?.(this, id);
            }
        }
        else if (this.#primary !== null)
        {
            unpublishInterface?.(this, this.#primary);
        }
        this.forgetAll();
        this.#primary = null;
        this.#ids = null;
    }
}

/**
 * @param {Object} deps
 * @param {(object: any, interfaceId: string) => number} deps.publishInterface
 *        The bridge's.
 * @param {(object: any, interfaceId: string) => boolean} [deps.unpublishInterface]
 *        The bridge's; without it `unpublish` forgets only the way back.
 * @param {(seat: ComSeat, context: any) => ComCounting} [deps.counting]
 *        `countedByTheObject` where not given.
 * @param {(api: any, id: string) => boolean} [deps.offers]
 *        Whether an object answers to a declared interface now: one
 *        interface list can serve objects that do not all answer to all of
 *        it. Not asked for IID_IUnknown.
 * @param {(api: any, id: string, through?: string) => boolean} [deps.answers]
 *        Whether QueryInterface answers an interface the object is published
 *        as: an object may answer less (an effect handed out as ID3D10Effect
 *        is asked for it in vain).
 * @param {(api: any, id: string) => number | undefined} [deps.refusal]
 *        The object's own word for an interface it does not answer, where its
 *        description says nothing (`refuses`); E_NOINTERFACE without.
 * @param {'pointer'} [deps.nullInterface]
 *        QueryInterface with no interface id answers E_POINTER and leaves the
 *        out pointer alone (`internal/vtable.js`).
 * @returns {ComPublisher}
 */
export function createComPublisher({ publishInterface, unpublishInterface,
    counting = countedByTheObject, offers, answers, refusal, nullInterface })
{
    /** Keyed by the library's object, so one object is one identity. */
    const adapters = new WeakMap();
    /**
     * The way back. An entry lives as long as the bridge keeps its pointer
     * (`forgotten`) or until the counting says the object is over: a map that
     * only grew would keep every object a program ever made, and its guest
     * memory, for the life of the process.
     *
     * @type {Map<number, { api: any, id: string }>}
     */
    const byPointer = new Map();
    /** @type {Record<string, number>} */
    const refusals = {};

    /** @param {string} id */
    const refuse = id=>{
        refusals[id] = (refusals[id] ?? 0) + 1;
        return null;
    };
    /** Told of each pointer that stands for its object no more. @type {((pointer: number) => void) | null} */
    let forgotten = null;
    /** @param {number} key */
    const forget = key=>{
        // cold: as an object goes.
        byPointer.delete(key) && forgotten?.(key);
    };
    const seam = { byPointer, forget, refuse, publishInterface, unpublishInterface, counting,
        offers, answers, refusal, nullInterface };

    return {
        publish(api, interfaces, id, context){
            let adapter = adapters.get(api);
            if (!adapter)
            {
                adapter = new Adapter(seam, api, declaredIn(interfaces), context);
                adapters.set(api, adapter);
            }
            const pointer = publishInterface(adapter, id);
            if (pointer !== 0)
            {
                adapter.record(pointer, id);
            }
            return pointer;
        },
        unpublish(api){
            const adapter = adapters.get(api);
            if (!adapter)
            {
                return;
            }
            adapter.unpublish();
        },
        objectAt: pointer=>(wholeAddress(pointer) === 0
            ? null
            : byPointer.get(wholeAddress(pointer))?.api ?? null),
        interfaceAt: pointer=>byPointer.get(wholeAddress(pointer))?.id ?? null,
        adapterFor: api=>adapters.get(api) ?? null,
        count: ()=>byPointer.size,
        onForgotten(told){
            forgotten = told;
        },
        refused: ()=>({ ...refusals }),
    };
}
