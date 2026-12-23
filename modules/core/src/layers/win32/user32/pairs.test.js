/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every pair of user32, its A against its W: over seeded texts in pages 1252, 932 and 936 for
 * one whose signature carries text, over null arguments for all. A pair with text and no case
 * here fails.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldName } from '../../../system/text.js';
import { bothWidths, sideOf } from '../common/text.fixture.js';
import { createMessageQueue } from './messages.js';
import { DEVMODE, DISPLAY_DEVICE, MONITORINFOEX } from './structs.js';
import { createWindowFunctions } from './windows.js';

const WS_CHILD_VISIBLE = 0x50000000;
const LISTBOX_ID = 100;
const EDIT_ID = 101;
const COMBO_ID = 102;
const LB_GETCOUNT = 0x018b;
const LB_ADDSTRING = 0x0180;
const LB_SETCURSEL = 0x0186;
const CB_ADDSTRING = 0x0143;
const CB_SETCURSEL = 0x014e;
const MF_BYPOSITION = 0x400;

/** A volume of one directory, C:\\D, that holds `held`. */
const volume = ()=>{
    /** @type {string[]} */
    const held = [];
    return { held,
        currentDirectory: ()=>'C:\\D', setCurrentDirectory: ()=>true,
        stat: (/** @type {string} */ path)=>(/^c:\\(d\\?)?$/i.test(path)
            ? { exists: true, isDirectory: true, size: 0 } : null),
        list: ()=>held.map(name=>({ name, size: 0, isDirectory: false })),
    };
};

/** The strings and resources the process's module has. @type {{ text: string }} */
const module = { text: '' };

/** user32 at one width. @param {{ wide: boolean, page: number }} at */
const side = at=>sideOf({ ...at, make: (guest, bytes)=>{
    let heap = 0x60000;
    let handle = 4;
    /** @type {Map<number, { type: string, object: any }>} */
    const handles = new Map();
    /** @type {any[]} */
    const seen = [];
    /** @type {number[]} */
    const errors = [];
    const files = volume();
    /** @type {any} */
    const fns = createWindowFunctions(/** @type {any} */ ({
        guest,
        handles: {
            open: (/** @type {string} */ type, /** @type {any} */ object)=>{
                handles.set(handle += 4, { type, object });
                return handle;
            },
            close: (/** @type {number} */ one)=>handles.delete(one),
            typeOf: (/** @type {number} */ one)=>handles.get(one)?.type ?? null,
            resolve: (/** @type {number} */ one)=>handles.get(one)?.object,
        },
        queue: createMessageQueue(),
        dispatch: (/** @type {number} */ _procedure, /** @type {any} */ message)=>
            fns.DefWindowProcW.handler([message.hwnd, message.message, message.wParam,
                message.lParam]),
        call: (/** @type {number} */ _entry, /** @type {number[]} */ args)=>{
            seen.push(at.wide ? guest.wstr(args[0]) : guest.cstr(args[0]));
            return 1;
        },
        files,
        loadString: ()=>module.text,
        findResource: (/** @type {any[]} */ ...[, type, name])=>{
            seen.push([type, name]);
            return null;
        },
        moduleBase: ()=>0x10000,
        unattended: true,
        messageBox: (/** @type {any} */ box)=>{
            seen.push([box.caption, box.text]);
            return 1;
        },
        allocate: (/** @type {number} */ size)=>{
            const lent = heap;
            heap += (size + 15) & ~15;
            return lent;
        },
        release: ()=>{},
        setLastError: (/** @type {number} */ code)=>errors.push(code),
        park: ()=>({ parked: true }),
        // A call that waits for a message waits for good.
        idle: ()=>new Promise(()=>{}),
    }));
    return { fns, bytes, seen, errors, files };
} });

/** @typedef {ReturnType<typeof side>} Side */

/** A window of a system class. @param {Side} s @param {string} name @param {number[]} [rest] */
const windowOf = (s, name, [style = 0, parent = 0, id = 0] = [])=>s.call('CreateWindowEx', 0,
    s.put(name), s.put(''), style, 0, 0, 200, 100, parent, id, 0, 0);

/** A dialog's worth of controls. @param {Side} s */
const dialogOf = s=>{
    const dialog = windowOf(s, 'Static');
    const list = windowOf(s, 'ListBox', [WS_CHILD_VISIBLE, dialog, LISTBOX_ID]);
    const edit = windowOf(s, 'Edit', [WS_CHILD_VISIBLE, dialog, EDIT_ID]);
    const combo = windowOf(s, 'ComboBox', [WS_CHILD_VISIBLE | 3, dialog, COMBO_ID]);
    return { dialog, list, edit, combo };
};

/** Rooms: none, too few by one, exactly enough, plenty. @param {Side} s @param {string} text */
const roomsFor = (s, text)=>[0, 1, s.text.length(text), s.text.length(text) + 1, 80];

/**
 * A call that answers a text's length through a buffer: at every room it holds what it should and
 * answers its length, but in `least` rooms, where nothing is written and it answers `none`.
 *
 * @param {Side} s @param {string} text
 * @param {(at: number, room: number) => any} call
 */
const answered = async(s, text, call)=>{
    for (const room of roomsFor(s, text))
    {
        const at = s.buffer(room);
        assert.equal((await call(at, room)) >>> 0, s.holds(at, text, room), `room ${room}`);
    }
};

/**
 * What a system control keeps of a text: it reads the ANSI page, whatever made it.
 *
 * @param {Side} s @param {string} text
 */
const onPage = (s, text)=>s.guest.A.decode(s.guest.A.encode(text));

/** A name a class, a property or a message may have: not empty. @param {string} text */
const named = text=>`n${text}`;

/** A menu of one item, and what its text is. @param {Side} s @param {string} text */
const menuOf = (s, text)=>{
    const menu = s.fns.CreateMenu.handler([]);
    assert.equal(s.call('AppendMenu', menu, 0, 7, s.put(text)), 1);
    return menu;
};
/** @param {Side} s @param {number} menu */
const itemText = (s, menu)=>{
    const at = s.buffer(80);
    s.fns.GetMenuStringW.handler([menu, 0, at, 40, MF_BYPOSITION]);
    return s.guest.wstr(at);
};
/** MENUITEMINFO naming a text, or room for one. @param {Side} s @param {number} at @param {number} room */
const itemInfo = (s, at, room)=>s.dwords([48, 0x40 | 0x2, 0, 0, 7, 0, 0, 0, 0, at, room, 0]);

/** What a call that looks for a resource asked for. @param {string} base @param {number[]} [rest] */
const byResource = (base, rest = [])=>(/** @type {Side} */ s, /** @type {string} */ text)=>{
    const answer = s.call(base, 0x10000, s.put(named(text)), ...rest);
    assert.equal(s.seen[0][1], s.kept(named(text)));
    return [answer, s.seen[0][0]];
};

/** A name registered by one width is the other's too. @param {string} base */
const byName = base=>(/** @type {Side} */ s, /** @type {string} */ text)=>{
    const id = s.call(base, s.put(named(text)));
    assert.equal(s.fns[`${base}W`].handler([wideAt(s, foldName(s.kept(named(text))))]), id);
    return id >= 0xc000;
};
/** @param {Side} s @param {string} text */
const wideAt = (s, text)=>{
    const at = s.buffer(text.length * 2 + 2);
    s.guest.W.write(at, text);
    return at;
};

/** A class of the program's own. @param {Side} s @param {string} name @param {boolean} [ex] */
const classOf = (s, name, ex = false)=>s.call(ex ? 'RegisterClassEx' : 'RegisterClass',
    s.dwords([...ex ? [48] : [], 0, 0x401000, 0, 0, 0x10000, 0, 0, 0, 0, s.put(name),
        ...ex ? [0] : []]));
/** The class's name read back, and what GetClassInfo says of it. @param {string} info @param {boolean} ex */
const classCase = (info, ex)=>(/** @type {Side} */ s, /** @type {string} */ text)=>{
    const name = named(text);
    assert.ok(classOf(s, name, ex) >= 0xc000);
    assert.equal(classOf(s, name, ex), 0, 'the name is taken');
    const out = s.dwords([48, ...new Array(12).fill(0)]);
    assert.notEqual(s.call(info, 0x10000, s.put(name), out), 0);
    const removed = s.call('UnregisterClass', s.put(name), 0x10000);
    assert.equal(s.call(info, 0x10000, s.put(name), out), 0);
    return [removed, s.guest.u32(out + (ex ? 8 : 4))];
};

/** @param {string} base @param {number[]} before @param {number[]} after */
const windowCase = (base, before, after)=>(/** @type {Side} */ s, /** @type {string} */ text)=>{
    const hwnd = s.call(base, ...before, s.put('Static'), s.put(text), ...after);
    const at = s.buffer(80);
    s.fns.InternalGetWindowText.handler([hwnd, at, 40]);
    assert.equal(s.guest.wstr(at), s.kept(text));
    return hwnd !== 0;
};

/** @param {string} base */
const found = base=>(/** @type {Side} */ s, /** @type {string} */ raw)=>{
    const text = onPage(s, raw);
    const window = windowOf(s, 'Static');
    s.call('SetWindowText', window, s.put(named(text)));
    const before = base === 'FindWindowEx' ? [0, 0] : [];
    assert.equal(s.call(base, ...before, s.put('STATIC'), s.put(named(text))), window);
    assert.equal(s.call(base, ...before, 0, s.put(named(text))), window);
    return s.call(base, ...before, 0, s.put(`${named(text)}?`));
};

/** Formatted text. @param {(s: Side, out: number, format: number, text: number) => number} call */
const formatted = call=>(/** @type {Side} */ s, /** @type {string} */ text)=>{
    const at = s.buffer(200);
    const expected = `<${s.kept(text)}>  7`;
    assert.equal(call(s, at, s.put('<%s>%3d'), s.put(text)), s.text.length(expected));
    s.holds(at, expected, 200);
};

/** Each unit in the other case, one to one. @param {boolean} upper */
const cased = upper=>(/** @type {string} */ text)=>Array.from({ length: text.length }, (_, at)=>{
    const one = text[at];
    const other = upper ? one.toUpperCase() : one.toLowerCase();
    return other.length === 1 ? other : one;
}).join('');
/** @param {string} base @param {boolean} upper */
const caseOfString = (base, upper)=>(/** @type {Side} */ s, /** @type {string} */ text)=>{
    const at = s.put(text);
    assert.equal(s.call(base, at), at);
    const back = s.text.read(at);
    const kept = s.kept(text);
    const wanted = cased(upper)(kept);
    // A letter whose other case the page lacks keeps its own.
    assert.equal(back,
        Array.from(wanted, (one, i)=>(s.kept(one) === one ? one : kept[i])).join(''));
    assert.equal(s.call(base, 0x61) & 0xff, upper ? 0x41 : 0x61);
};
/** @param {string} base @param {string} whole */
const caseOfBuffer = (base, whole)=>(/** @type {Side} */ s, /** @type {string} */ text)=>{
    const [first, second] = [s.put(`${text}Az`), s.put(`${text}Az`)];
    const count = s.text.length(`${text}Az`);
    assert.equal(s.call(base, first, count - 1), count - 1);
    s.call(whole, second);
    const last = s.text.read(second).slice(0, -1);
    assert.equal(s.text.read(first), `${last}z`, 'the unit past the count is left');
    return s.call(base, first, 0);
};
/** @param {string} base @param {RegExp} category */
const character = (base, category)=>(/** @type {Side} */ s, /** @type {string} */ text)=>{
    for (const one of s.kept(text))
    {
        const [low, high] = s.text.encode(one);
        const code = s.wide ? one.charCodeAt(0) : low;
        if (s.wide || high === undefined)
        {
            assert.equal(s.call(base, code), category.test(s.text.char(code)) ? 1 : 0, one);
        }
    }
};

/** @param {string} base @param {number} box @param {(at: { list: number, combo: number }) => number} of */
const directory = (base, box, of)=>(/** @type {Side} */ s, /** @type {string} */ text)=>{
    const controls = dialogOf(s);
    const name = `f${s.kept(text).replace(/[\\?*]/g, '')}`;
    s.files.held.push(`${name}.sav`);
    const spec = s.buffer(300);
    s.text.write(spec, 'C:\\D\\*.sav');
    assert.equal(s.call(base, controls.dialog, spec, box, 0, 0), 1);
    assert.equal(s.text.read(spec), '*.sav');
    return s.fns.SendMessageA.handler([of(controls), box === COMBO_ID ? 0x146 : LB_GETCOUNT, 0, 0]);
};
/** @param {string} base @param {number} id */
const selected = (base, id)=>async(/** @type {Side} */ s, /** @type {string} */ text)=>{
    const { dialog, list, combo } = dialogOf(s);
    // The page has no brackets of its own: the item is a file, a dot after a name without one.
    const name = `f${s.kept(text).replace(/[.[\]]/g, '')}.sav`;
    const [box, add, choose] = id === COMBO_ID ? [combo, CB_ADDSTRING, CB_SETCURSEL]
        : [list, LB_ADDSTRING, LB_SETCURSEL];
    s.call('SendMessage', box, add, 0, s.put(name));
    s.call('SendMessage', box, choose, 0, 0);
    const kept = onPage(s, name);
    for (const room of roomsFor(s, kept).slice(1))
    {
        const at = s.buffer(room);
        assert.equal(await s.call(base, dialog, at, room, id), 0);
        s.holds(at, kept, room);
    }
};

/**
 * @param {string} make @param {string} open @param {string} list
 * @param {number[]} rest @param {number[]} openRest
 */
const objectNamed = (make, open, list, rest, openRest)=>(/** @type {any[]} */ ...[s, text])=>{
    const name = named(text).replaceAll('\\', '');
    assert.notEqual(s.call(make, s.put(name), ...rest), 0);
    assert.notEqual(s.call(open, s.put(name), ...openRest), 0);
    assert.equal(s.call(open, s.put(`${name}?`), ...openRest), 0);
    return Promise.resolve(s.call(list, ...list === 'EnumDesktops' ? [0] : [], 0x401000, 0))
        .then(answer=>{
            assert.ok(s.seen.includes(s.kept(name)), `${name} is listed`);
            return answer;
        });
};
const stations = objectNamed('CreateWindowStation', 'OpenWindowStation', 'EnumWindowStations',
    [0, 0, 0], [0, 0]);
const desktops = objectNamed('CreateDesktop', 'OpenDesktop', 'EnumDesktops', [0, 0, 0, 0, 0],
    [0, 0, 0]);

/** @param {string} base */
const property = base=>(/** @type {Side} */ s, /** @type {string} */ text)=>{
    const window = windowOf(s, 'Static');
    const name = s.put(named(text));
    assert.equal(s.call('SetProp', window, name, 42), 1);
    assert.equal(s.fns.GetPropW.handler([window, wideAt(s, s.kept(named(text)))]), 42);
    return [s.call(base, window, name, 43), s.call('GetProp', window, name)];
};

/** @param {(s: Side, menu: number, text: number) => number} change */
const menuChange = change=>(/** @type {Side} */ s, /** @type {string} */ text)=>{
    const menu = menuOf(s, 'old');
    const answer = change(s, menu, s.put(text));
    assert.equal(itemText(s, menu), s.kept(text));
    return answer;
};
/** @param {Side} s @param {string} text */
const menuInfo = async(s, text)=>{
    const menu = menuOf(s, text);
    for (const room of roomsFor(s, s.kept(text)).slice(1))
    {
        const at = s.buffer(room);
        const info = itemInfo(s, at, room);
        assert.equal(s.call('GetMenuItemInfo', menu, 0, 1, info), 1);
        assert.equal(s.guest.u32(info + 40), s.holds(at, s.kept(text), room));
    }
    const asked = itemInfo(s, 0, 0);
    s.call('GetMenuItemInfo', menu, 0, 1, asked);
    assert.equal(s.guest.u32(asked + 40), s.text.length(s.kept(text)));
};

/** @param {string} base @param {(s: Side, text: string) => number[]} args */
const box = (base, args)=>(/** @type {Side} */ s, /** @type {string} */ text)=>{
    const answer = s.call(base, ...args(s, text));
    assert.deepEqual(s.seen, [[s.kept(`c${text}`), s.kept(text)]]);
    return answer;
};

/** @param {string} base @param {(s: Side) => number[]} before */
const mode = (base, before)=>(/** @type {Side} */ s)=>{
    const layout = DEVMODE.at(4, s.text.unit);
    const at = s.buffer(400);
    s.guest.fill(at, 0, layout.SIZE);
    s.guest.set16(at + layout.dmSize, layout.SIZE);
    s.fns[`EnumDisplaySettings${s.wide ? 'W' : 'A'}`].handler([0, 0, at]);
    const answer = s.call(base, ...before(s).map(one=>(one === -1 ? at : one)));
    return [answer, ...['dmFields', 'dmPelsWidth', 'dmPelsHeight', 'dmBitsPerPel',
        'dmDisplayFrequency'].map(name=>s.guest.u32(at + layout[name]))];
};

/** @type {Record<string, (s: Side, text: string, pick: (bound: number) => number) => any>} */
const CASES = {
    GetWindowText: (s, text)=>{
        const window = windowOf(s, 'Static');
        s.call('SetWindowText', window, s.put(text));
        return answered(s, onPage(s, text), (at, room)=>s.call('GetWindowText', window, at, room));
    },
    // Set wide, a text the page cannot hold reaches the ANSI reader as the page has it.
    SetWindowText: (s, text)=>{
        const window = windowOf(s, 'Static');
        assert.equal(s.fns.SetWindowTextW.handler([window, wideAt(s, text)]), 1);
        return answered(s, onPage(s, text), (at, room)=>s.call('GetWindowText', window, at, room));
    },
    GetDlgItemText: (s, text)=>{
        const { dialog } = dialogOf(s);
        assert.equal(s.call('SetDlgItemText', dialog, EDIT_ID, s.put(text)), 1);
        return answered(s, onPage(s, text), (at, room)=>
            s.call('GetDlgItemText', dialog, EDIT_ID, at, room));
    },
    SetDlgItemText: (s, text)=>s.call('SetDlgItemText', dialogOf(s).dialog, 999, s.put(text)),
    GetClassName: (s, text)=>{
        classOf(s, named(text));
        const window = windowOf(s, named(text));
        return answered(s, s.kept(named(text)), (at, room)=>
            s.call('GetClassName', window, at, room));
    },
    RealGetWindowClass: (s, text)=>{
        classOf(s, named(text));
        const window = windowOf(s, named(text));
        return answered(s, s.kept(named(text)), (at, room)=>
            s.call('RealGetWindowClass', window, at, room));
    },
    RegisterWindowMessage: byName('RegisterWindowMessage'),
    RegisterClipboardFormat: byName('RegisterClipboardFormat'),
    GetClipboardFormatName: (s, text)=>{
        const id = s.call('RegisterClipboardFormat', s.put(named(text)));
        return answered(s, s.kept(named(text)), (at, room)=>
            s.call('GetClipboardFormatName', id, at, room));
    },
    LoadString: (s, text)=>{
        module.text = text;
        assert.equal(s.call('LoadString', 0x10000, 1, 0, 0), 0);
        return answered(s, text, (at, room)=>s.call('LoadString', 0x10000, 1, at, room));
    },
    GetKeyNameText: s=>answered(s, 'Backspace', (at, room)=>
        s.call('GetKeyNameText', 0x0e << 16, at, room)),
    GetKeyboardLayoutName: s=>{
        const at = s.buffer(9);
        const answer = s.call('GetKeyboardLayoutName', at);
        s.holds(at, '00000409', 9);
        return answer;
    },
    LoadKeyboardLayout: s=>s.call('LoadKeyboardLayout', s.put('00000409'), 0),
    VkKeyScan: (s, _text, pick)=>s.call('VkKeyScan', 0x20 + pick(95)),
    VkKeyScanEx: (s, _text, pick)=>s.call('VkKeyScanEx', 0x20 + pick(95), 0),

    CharNext: (s, text)=>{
        const at = s.put(text);
        let end = at;
        for (const one of Array.from({ length: s.kept(text).length }, (_, i)=>s.kept(text)[i]))
        {
            assert.equal(s.call('CharNext', end), end + s.text.length(one) * s.text.unit);
            end = s.call('CharNext', end);
        }
        assert.equal(s.call('CharNext', end), end, 'the terminator is not stepped over');
        return s.call('CharNext', 0);
    },
    CharPrev: (s, text)=>{
        const at = s.put(text);
        let end = at + s.text.length(text) * s.text.unit;
        for (const one of [...Array(s.kept(text).length).keys()].map(i=>s.kept(text)[i]).reverse())
        {
            const before = s.call('CharPrev', at, end);
            assert.equal(before, end - s.text.length(one) * s.text.unit);
            end = before;
        }
        return s.call('CharPrev', at, at) - at;
    },
    CharLower: caseOfString('CharLower', false),
    CharUpper: caseOfString('CharUpper', true),
    CharLowerBuff: caseOfBuffer('CharLowerBuff', 'CharLower'),
    CharUpperBuff: caseOfBuffer('CharUpperBuff', 'CharUpper'),
    IsCharAlpha: character('IsCharAlpha', /\p{L}/u),
    IsCharAlphaNumeric: character('IsCharAlphaNumeric', /[\p{L}\p{Nd}]/u),
    IsCharLower: character('IsCharLower', /\p{Ll}/u),
    IsCharUpper: character('IsCharUpper', /\p{Lu}/u),
    ...Object.fromEntries(['OemToChar', 'OemToCharBuff', 'CharToOem', 'CharToOemBuff'].map(base=>[
        base, (/** @type {Side} */ s, /** @type {string} */ text)=>{
            // The OEM page is 437 whatever the ANSI one: the letters both have.
            const plain = `${text.replace(/[^\x20-\x7e]/g, 'k')}éß`;
            const count = plain.length;
            const [oem, own] = [s.buffer(count + 1), s.buffer(count + 1)];
            if (s.page !== 1252)
            {
                return null;
            }
            s.text.write(own, plain);
            const [from, to] = base.startsWith('Oem') ? ['CharToOem', 'OemToChar'] : [
                'CharToOem', 'OemToChar'];
            assert.equal(s.call(from, own, oem), 1);
            assert.deepEqual([...s.bytes.subarray(oem + count - 2, oem + count + 1)],
                [0x82, 0xe1, 0]);
            const back = s.buffer(count + 1);
            assert.equal(s.call(to, oem, back), 1);
            s.holds(back, plain, count + 1);
            const counted = s.buffer(count + 1);
            const [source, target] = base.startsWith('Oem') ? [oem, counted] : [own, counted];
            const answer = base.endsWith('Buff') ? s.call(base, source, target, count)
                : s.call(base, source, target);
            assert.equal(s.call(base, 0, target, 1), 0);
            return answer;
        }])),
    wsprintf: formatted((s, out, format, text)=>s.call('wsprintf', out, format, text, 7)),
    wvsprintf: formatted((s, out, format, text)=>
        s.call('wvsprintf', out, format, s.dwords([text, 7]))),

    SetProp: property('SetProp'),
    GetProp: property('GetProp'),
    RemoveProp: property('RemoveProp'),
    CreateDesktop: desktops, OpenDesktop: desktops, EnumDesktops: desktops,
    CreateWindowStation: stations, OpenWindowStation: stations, EnumWindowStations: stations,

    AppendMenu: (s, text)=>assert.equal(itemText(s, menuOf(s, text)), s.kept(text)),
    InsertMenu: menuChange((s, menu, text)=>s.call('InsertMenu', menu, 0, MF_BYPOSITION, 8, text)),
    ModifyMenu: menuChange((s, menu, text)=>s.call('ModifyMenu', menu, 0, MF_BYPOSITION, 8, text)),
    InsertMenuItem: menuChange((s, menu, text)=>
        s.call('InsertMenuItem', menu, 0, 1, itemInfo(s, text, 0))),
    SetMenuItemInfo: menuChange((s, menu, text)=>
        s.call('SetMenuItemInfo', menu, 0, 1, itemInfo(s, text, 0))),
    GetMenuItemInfo: menuInfo,
    GetMenuString: (s, text)=>{
        const menu = menuOf(s, text);
        assert.equal(s.call('GetMenuString', menu, 0, 0, 0, MF_BYPOSITION),
            s.text.length(s.kept(text)));
        return answered(s, s.kept(text), (at, room)=>
            s.call('GetMenuString', menu, 0, at, room, MF_BYPOSITION));
    },

    LoadBitmap: byResource('LoadBitmap'),
    LoadCursor: byResource('LoadCursor'),
    LoadIcon: byResource('LoadIcon'),
    LoadImage: byResource('LoadImage', [1, 0, 0, 0]),
    LoadMenu: byResource('LoadMenu'),
    LoadAccelerators: byResource('LoadAccelerators'),
    CreateDialogParam: byResource('CreateDialogParam', [0, 0, 0]),
    DialogBoxParam: byResource('DialogBoxParam', [0, 0, 0]),
    LoadCursorFromFile: (s, text)=>s.call('LoadCursorFromFile', s.put(`C:\\${text}`)),
    PrivateExtractIcons: async(s, text)=>
        s.call('PrivateExtractIcons', s.put(`C:\\${text}`), 0, 32, 32, 0, 0, 1, 0),

    RegisterClass: classCase('GetClassInfo', false),
    GetClassInfo: classCase('GetClassInfo', false),
    UnregisterClass: classCase('GetClassInfo', false),
    RegisterClassEx: classCase('GetClassInfoEx', true),
    GetClassInfoEx: classCase('GetClassInfoEx', true),
    CreateWindowEx: windowCase('CreateWindowEx', [0], [0, 0, 0, 9, 9, 0, 0, 0, 0]),
    CreateWindow: windowCase('CreateWindow', [], [0, 0, 0, 9, 9, 0, 0, 0, 0]),
    // With no client to make the child in, there is none.
    CreateMDIWindow: (s, text)=>
        s.call('CreateMDIWindow', s.put('Static'), s.put(text), 0, 0, 0, 9, 9, 0, 0, 0),
    FindWindow: found('FindWindow'),
    FindWindowEx: found('FindWindowEx'),

    DlgDirList: directory('DlgDirList', LISTBOX_ID, at=>at.list),
    DlgDirListComboBox: directory('DlgDirListComboBox', COMBO_ID, at=>at.combo),
    DlgDirSelectEx: selected('DlgDirSelectEx', LISTBOX_ID),
    DlgDirSelectComboBoxEx: selected('DlgDirSelectComboBoxEx', COMBO_ID),

    MessageBox: box('MessageBox', (s, text)=>[0, s.put(text), s.put(`c${text}`), 0]),
    MessageBoxEx: box('MessageBoxEx', (s, text)=>[0, s.put(text), s.put(`c${text}`), 0, 0]),
    MessageBoxIndirect: box('MessageBoxIndirect', (s, text)=>[s.dwords([40, 0, 0x10000,
        s.put(text), s.put(`c${text}`), 0, 0, 0, 0, 0])]),

    EnumDisplaySettings: mode('EnumDisplaySettings', s=>[s.put('\\\\.\\DISPLAY1'), -1 >>> 0, -1]),
    EnumDisplaySettingsEx: mode('EnumDisplaySettingsEx',
        s=>[s.put('\\\\.\\DISPLAY1'), -2 >>> 0, -1, 0]),
    ChangeDisplaySettings: mode('ChangeDisplaySettings', ()=>[-1, 2]),
    ChangeDisplaySettingsEx: mode('ChangeDisplaySettingsEx', ()=>[0, -1, 0, 2, 0]),
    EnumDisplayDevices: s=>{
        const layout = DISPLAY_DEVICE.at(4, s.text.unit);
        const at = s.buffer(840);
        s.guest.set32(at, layout.SIZE);
        const answer = s.call('EnumDisplayDevices', 0, 0, at, 0);
        assert.equal(s.text.read(at + layout.DeviceName), '\\\\.\\DISPLAY1');
        assert.equal(s.bytes[at + layout.SIZE], 0xcd);
        return [answer, s.text.read(at + layout.DeviceString), s.text.read(at + layout.DeviceKey),
            s.guest.u32(at + layout.StateFlags),
            s.call('EnumDisplayDevices', s.put('\\\\.\\DISPLAY1'), 0, at, 0)];
    },

    // Without a display there is nothing to draw on or measure by: the rectangle and the answer.
    DrawText: (s, text)=>s.call('DrawText', 0, s.put(text), s.text.length(text),
        s.dwords([0, 0, 0, 0]), 0x400),
    DrawTextEx: (s, text)=>s.call('DrawTextEx', 0, s.put(text), -1, s.dwords([0, 0, 0, 0]),
        0x400, 0),
    GetTabbedTextExtent: (s, text)=>
        s.call('GetTabbedTextExtent', 0, s.put(text), s.text.length(text), 0, 0),
    TabbedTextOut: s=>s.call('TabbedTextOut', 0, 0, 0, 0, 0, 0, 0, 0),
    WinHelp: s=>s.call('WinHelp', 0, 0, 0, 0),
};

/** The pairs of the table, and whether their signatures carry text. */
const pairs = (()=>{
    const { fns } = side({ wide: false, page: 1252 });
    /** @param {string} name */
    const written = name=>fns[name].sig.replace(name, '');
    return Object.keys(fns).filter(name=>name.endsWith('A') && fns[`${name.slice(0, -1)}W`]?.sig)
        .map(name=>({ base: name.slice(0, -1),
            carries: written(name) !== written(`${name.slice(0, -1)}W`) }));
})();

test('every pair whose signature carries text has a case, and every case a pair', ()=>{
    assert.ok(pairs.length >= 127, `${pairs.length} pairs`);
    const missing = pairs.filter(({ base, carries })=>carries && !CASES[base]);
    assert.deepEqual(missing.map(({ base })=>base), []);
    const known = new Set(pairs.map(({ base })=>base));
    assert.deepEqual(Object.keys(CASES).filter(base=>!known.has(base)), []);
});

for (const [base, body] of Object.entries(CASES))
{
    test(`${base}: A and W alike over seeded texts`, ()=>bothWidths(side, body));
}

test('every pair answers null arguments alike', async()=>{
    for (const { base } of pairs)
    {
        /** @type {any[]} */
        const answers = [];
        for (const wide of [false, true])
        {
            const s = side({ wide, page: 1252 });
            const count = (s.fns[`${base}A`].sig.match(/,/g)?.length ?? 0) + 1;
            const before = s.bytes.slice();
            let answer;
            try
            {
                answer = s.call(base, ...new Array(count).fill(0));
                answer = typeof answer === 'object' && answer !== null ? 'waits' : answer;
            }
            catch (e){
                answer = String(/** @type {Error} */ (e).message).replace(/\(\d+ bytes.*/, '');
            }
            answers.push([answer, s.errors, Buffer.compare(before, s.bytes)]);
        }
        assert.deepEqual(answers[0], answers[1], base);
    }
});

test('a monitor\'s name and the wallpaper are written in the caller\'s text', ()=>bothWidths(side,
    (s, text)=>{
        const layout = MONITORINFOEX.at(4, s.text.unit);
        const at = s.buffer(200);
        s.guest.set32(at, layout.SIZE);
        const monitor = s.fns.MonitorFromPoint.handler([0, 0, 1]);
        assert.equal(s.call('GetMonitorInfo', monitor, at), 1);
        assert.equal(s.text.read(at + layout.szDevice), '\\\\.\\DISPLAY1');
        assert.equal(s.bytes[at + layout.SIZE], 0xcd);
        assert.equal(s.call('SystemParametersInfo', 0x14, 0, s.put(text), 0), 1);
        for (const room of roomsFor(s, s.kept(text)))
        {
            const out = s.buffer(room);
            s.call('SystemParametersInfo', 0x73, room, out, 0);
            s.holds(out, s.kept(text), room);
        }
    }));
