/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How a program reaches DirectInput.
 *
 * Same shape as the drawing layer's seam -- interfaces as ordered slot lists,
 * one adapter per object, a DLL table an assembling caller merges with the rest
 * -- and, for the same reason as the sound seam, not imported from there: this
 * layer declares `win32`, `bridge` and `memory`, so `graphics/seam/com.js` is
 * across a boundary the module graph does not admit.
 *
 * The one thing here that has no counterpart in drawing is the data format.
 * `SetDataFormat` hands us a DIDATAFORMAT describing, object by object, where
 * in the caller's own structure each axis and button is to be written -- and
 * that structure is the caller's, not a standard one. Reading the description
 * properly means walking an array of DIOBJECTDATAFORMAT and matching each entry
 * against a device object by GUID and flags.
 *
 * That is what `readFormat` does, so a program's own format -- not only
 * c_dfDIKeyboard and c_dfDIMouse -- is filled in where it asked, and the
 * offsets its buffered events carry are the ones its format gave.
 */

import { createEnumerations } from '../../../system/enumerations.js';
import { verifyGuestRange } from '../../../system/port.js';
import { createComPublisher, handlersOf, IID_IUNKNOWN, methodsBy } from '../../bridge/com-seam.js';
import { GUID_NULL, readGuid, parseGuid } from '../../../system/guid.js';
import { wholeAddress } from '../../../system/address.js';
import { GUID, struct } from '../../../system/layout.js';
import {
    createInputDevice, objectsOf, EVENT, KEYBOARD, MOUSE, DIMOUSE_OFS, MOUSE_BUTTONS,
} from './devices.js';
import { createDeviceRows } from './device-rows.js';

export const DI_OK = 0;
/** DI_BUFFEROVERFLOW is S_FALSE: a success a program has to look at. */
export const DI_BUFFEROVERFLOW = 1;
/** DI_NOEFFECT is S_FALSE too: the call succeeded and changed nothing. */
export const DI_NOEFFECT = 1;
const DIERR_INVALIDPARAM = 0x80070057 | 0;
const DIERR_NOTACQUIRED = 0x8007000c | 0;
/** A read of a device taken back from the program: another window came to the front. */
const DIERR_INPUTLOST = 0x8007001e | 0;
/** The generic desktop page's mouse and keyboard, as raw input names them. */
const HID_USAGE_MOUSE = 2;
const HID_USAGE_KEYBOARD = 6;
const RIDEV_NOLEGACY = 0x30;
const RIDEV_CAPTUREMOUSE = 0x200;
const RIDEV_NOHOTKEYS = 0x200;
const RIDEV_INPUTSINK = 0x100;
const DIERR_ACQUIRED = 0x800700aa | 0;
/** Another window is in the foreground of a device that reads only there. */
const DIERR_OTHERAPPHASPRIO = 0x80070005 | 0;
const DIERR_UNSUPPORTED = 0x80004001 | 0;
const DIERR_DEVICENOTREG = 0x80040154 | 0;
const DIERR_NOTFOUND = 0x80070002 | 0;
const DIERR_NOTBUFFERED = 0x80040207 | 0;
const E_POINTER = 0x80004003 | 0;
const E_HANDLE = 0x80070006 | 0;
const DIERR_NOINTERFACE = 0x80004002 | 0;
const CLASS_E_NOAGGREGATION = 0x80040110 | 0;
const CLASS_E_CLASSNOTAVAILABLE = 0x80040111 | 0;

/** The classes the two libraries' DllGetClassObject make: a DirectInput object each. */
const CLSID_DirectInput = '{25E609E0-B259-11CF-BFC7-444553540000}';
const CLSID_DirectInput8 = '{25E609E4-B259-11CF-BFC7-444553540000}';
const IID_IClassFactory = '{00000001-0000-0000-C000-000000000046}';
/** IClassFactory, after IUnknown's three. */
const ICLASSFACTORY_SLOTS = Object.freeze([
    'HRESULT CreateInstance(IUnknown *pUnkOuter, REFIID riid, void **ppvObject)',
    'HRESULT LockServer(BOOL fLock)',
]);
/** ERROR_NOT_READY: an object no version was given to. */
const DIERR_NOTINITIALIZED = 0x80070015 | 0;
/** ERROR_RMODE_APP: a version no DirectInput was released as. */
const DIERR_BETADIRECTINPUTVERSION = 0x80070481 | 0;
/** ERROR_OLD_WIN_VERSION: a version later than this DirectInput. */
const DIERR_OLDDIRECTINPUTVERSION = 0x8007047e | 0;

/**
 * The versions a DirectInput before 8 was released as, which DirectInputCreate
 * and Initialize take: any other up to the last is a beta's, and one past it
 * asks for a later DirectInput than this one. DirectInput 8 takes 0x800 alone.
 */
const LEGACY_VERSIONS = new Set([0x300, 0x500, 0x50a, 0x5b2, 0x602, 0x61a, 0x700]);
const LAST_LEGACY_VERSION = 0x700;
const VERSION_8 = 0x800;

/**
 * Whether a DirectInput object can be what `version` asks for, as creation and
 * Initialize both decide: DI_OK or the refusal.
 *
 * @param {number} instance  The program's module handle.
 * @param {number} version
 * @param {boolean} eight   An IDirectInput8 object rather than an earlier one.
 * @returns {number}
 */
function versionRefusal(instance, version, eight){
    const asked = version >>> 0;
    // Only the first DirectInput let a program leave out its module handle.
    if ((instance >>> 0) === 0 && (eight || asked !== 0x300))
    {
        return DIERR_INVALIDPARAM;
    }
    if (asked === 0)
    {
        return DIERR_NOTINITIALIZED;
    }
    if (eight)
    {
        return asked === VERSION_8 ? DI_OK
            : (asked < VERSION_8 ? DIERR_BETADIRECTINPUTVERSION : DIERR_OLDDIRECTINPUTVERSION);
    }
    if (asked > LAST_LEGACY_VERSION)
    {
        return DIERR_OLDDIRECTINPUTVERSION;
    }
    return LEGACY_VERSIONS.has(asked) ? DI_OK : DIERR_BETADIRECTINPUTVERSION;
}

/** What a program's enumeration callback answers: another, or no more. */
export const DIENUM_CONTINUE = 1;
export const DIENUM_STOP = 0;

/**
 * The class a program asks EnumDevices for, and the device type each answers
 * with. The class values are 0..4 and the types are the same numbers with the
 * device family in the high byte, which is why the two are compared through
 * the low byte.
 */
const DI8DEVCLASS_ALL = 0;
const DI8DEVCLASS_POINTER = 2;
const DI8DEVCLASS_KEYBOARD = 3;
const DI8DEVCLASS_GAMECTRL = 4;
const DI8DEVTYPE_MOUSE = 0x12;
const DI8DEVTYPE_KEYBOARD = 0x13;
const DIDEVTYPE_MOUSE = 2;
const DIDEVTYPE_KEYBOARD = 3;
/** The same value in both generations' subtype tables, as PCENH is. */
const DEVTYPEMOUSE_UNKNOWN = 1;
const DI8DEVTYPEKEYBOARD_PCENH = 4;
/**
 * The buttons Windows counts on the system keyboard, as against the 256 bytes
 * of its state -- the number device8.c's test_sys_keyboard expects.
 */
const KEYBOARD_BUTTONS = 128;
const DIDC_ATTACHED = 0x00000001;
const DIDC_EMULATED = 0x00000004;
const DIEDFL_FORCEFEEDBACK = 0x00000100;
/** Every EnumDevices flag: attached only, force feedback, aliases, phantoms, hidden. */
const DIEDFL_KNOWN = 0x00070101;

/**
 * Whether EnumDevices can be asked for this: a class, 0 to 4, or a device
 * type in either generation's numbering -- DIDEVTYPE_* up to 5 with the HID
 * bit, DI8DEVTYPE_* from 0x11 to 0x1c -- with a subtype in the second byte.
 *
 * @param {number} type
 */
const isDeviceKind = type=>{
    const low = type & 0xff;
    return (type & ~0x1ffff) === 0 && (low <= 5 || (low >= 0x11 && low <= 0x1c));
};
const DISCL_EXCLUSIVE = 0x00000001;
const DISCL_NONEXCLUSIVE = 0x00000002;
const DISCL_FOREGROUND = 0x00000004;
const DISCL_BACKGROUND = 0x00000008;

/** The devices a program creates, named by the GUIDs it was compiled with. */
export const GUID_SysKeyboard = '{6F1D2B61-D5A0-11CF-BFC7-444553540000}';
export const GUID_SysMouse = '{6F1D2B60-D5A0-11CF-BFC7-444553540000}';
/** The same two devices reached as emulated ones, each a device of its own. */
const GUID_SysMouseEm = '{6F1D2B80-D5A0-11CF-BFC7-444553540000}';
const GUID_SysMouseEm2 = '{6F1D2B81-D5A0-11CF-BFC7-444553540000}';
const GUID_SysKeyboardEm = '{6F1D2B82-D5A0-11CF-BFC7-444553540000}';
const GUID_SysKeyboardEm2 = '{6F1D2B83-D5A0-11CF-BFC7-444553540000}';
const KEYBOARD_GUIDS = new Set([GUID_SysKeyboard, GUID_SysKeyboardEm, GUID_SysKeyboardEm2]);
const MOUSE_GUIDS = new Set([GUID_SysMouse, GUID_SysMouseEm, GUID_SysMouseEm2]);
/** IDirectInputJoyConfig8, which an IDirectInput8 answers for and DirectInput8Create does not. */
const IID_IDirectInputJoyConfig8 = '{EB0D7DFA-1990-4F27-B4D6-EDF2EEC4A44C}';

/** The root interfaces, ANSI and wide. Same vtable; the strings differ. */
export const IID_IDirectInputA = '{89521360-AA8A-11CF-BFC7-444553540000}';
export const IID_IDirectInputW = '{89521361-AA8A-11CF-BFC7-444553540000}';
export const IID_IDirectInput2A = '{5944E662-AA8A-11CF-BFC7-444553540000}';
export const IID_IDirectInput2W = '{5944E663-AA8A-11CF-BFC7-444553540000}';
export const IID_IDirectInput7A = '{9A4CB684-236D-11D3-8E9D-00C04F6844AE}';
export const IID_IDirectInput7W = '{9A4CB685-236D-11D3-8E9D-00C04F6844AE}';
export const IID_IDirectInput8A = '{BF798030-483A-4DA2-AA99-5D64ED369700}';
export const IID_IDirectInput8W = '{BF798031-483A-4DA2-AA99-5D64ED369700}';

export const IID_IDirectInputDeviceA = '{5944E680-C92E-11CF-BFC7-444553540000}';
export const IID_IDirectInputDeviceW = '{5944E681-C92E-11CF-BFC7-444553540000}';
export const IID_IDirectInputDevice2A = '{5944E682-C92E-11CF-BFC7-444553540000}';
const IID_IDirectInputDevice2W = '{5944E683-C92E-11CF-BFC7-444553540000}';
export const IID_IDirectInputDevice7A = '{57D7C6BC-2356-11D3-8E9D-00C04F6844AE}';
const IID_IDirectInputDevice7W = '{57D7C6BD-2356-11D3-8E9D-00C04F6844AE}';
export const IID_IDirectInputDevice8A = '{54D41080-DC15-4833-A41B-748F73A38179}';
export const IID_IDirectInputDevice8W = '{54D41081-DC15-4833-A41B-748F73A38179}';

/** DIDEVICEOBJECTDATA. DirectX 8 appends uAppData; nothing before it moves. */
export const DIDEVICEOBJECTDATA = Object.freeze({
    dwOfs: 0x00,
    dwData: 0x04,
    dwTimeStamp: 0x08,
    dwSequence: 0x0c,
    uAppData: 0x10,
    SIZE: 0x10,
    /** DirectX 8's in a 64-bit process, where uAppData is a quadword. */
    SIZE_DX8_LONG: 0x18,
    SIZE_DX8: 0x14,
});

/** DIPROPHEADER, and DIPROPDWORD which begins with one. */
export const DIPROPHEADER = Object.freeze({
    dwSize: 0x00,
    dwHeaderSize: 0x04,
    dwObj: 0x08,
    dwHow: 0x0c,
    SIZE: 0x10,
});
export const DIPROPDWORD_DATA = 0x10;

/** MAKEDIPROP packs a small integer into a pointer; these are the ones we read. */
export const DIPROP_BUFFERSIZE = 1;
const DIPROP_AXISMODE = 2;
/** The other MAKEDIPROP properties, by number. */
const DIPROP = Object.freeze({
    GRANULARITY: 3, RANGE: 4, DEADZONE: 5, SATURATION: 6, FFGAIN: 7, FFLOAD: 8,
    AUTOCENTER: 9, CALIBRATIONMODE: 10, CALIBRATION: 11, GUIDANDPATH: 12, INSTANCENAME: 13,
    PRODUCTNAME: 14, JOYSTICKID: 15, GETPORTDISPLAYNAME: 16, PHYSICALRANGE: 18,
    LOGICALRANGE: 19, KEYNAME: 20, CPOINTS: 21, APPDATA: 22, SCANCODE: 23, VIDPID: 24,
    USERNAME: 25, TYPENAME: 26,
});
/**
 * The structure each property is read through: DIPROPDWORD, DIPROPRANGE and so on. Application
 * data's, DIPROPPOINTER, is the one that ends in a pointer.
 */
const PROPERTY_SIZE = new Map([
    [DIPROP_BUFFERSIZE, 20], [DIPROP_AXISMODE, 20], [DIPROP.GRANULARITY, 20],
    [DIPROP.RANGE, 24], [DIPROP.DEADZONE, 20], [DIPROP.SATURATION, 20], [DIPROP.FFGAIN, 20],
    [DIPROP.FFLOAD, 20], [DIPROP.AUTOCENTER, 20], [DIPROP.CALIBRATIONMODE, 20],
    [DIPROP.CALIBRATION, 28], [DIPROP.GUIDANDPATH, 552], [DIPROP.INSTANCENAME, 536],
    [DIPROP.PRODUCTNAME, 536], [DIPROP.JOYSTICKID, 20], [DIPROP.GETPORTDISPLAYNAME, 536],
    [DIPROP.PHYSICALRANGE, 24], [DIPROP.LOGICALRANGE, 24], [DIPROP.KEYNAME, 536],
    [DIPROP.CPOINTS, 84], [DIPROP.SCANCODE, 20], [DIPROP.VIDPID, 20],
    [DIPROP.USERNAME, 536], [DIPROP.TYPENAME, 536],
]);
const DIPROPHEADER_SIZE = 16;
/** The uAppData of an event whose object has none. */
const NO_APP_DATA = -1n;
const DIPROPRANGE_NOMIN = 0x80000000 | 0;
const DIPROPRANGE_NOMAX = 0x7fffffff;
const DIPROPAXISMODE_ABS = 0;
const DIPROPAXISMODE_REL = 1;
const DIDF_ABSAXIS = 0x00000001;
const DIDF_RELAXIS = 0x00000002;
/**
 * The scan code DIPROP_SCANCODE reports for a key, as the bytes the keyboard
 * sends, first byte lowest: an extended key behind its 0xE0, and NumLock and
 * Pause each with the other's sequence, as Windows reports them.
 *
 * @param {number} dik
 */
const scanCodeOf = dik=>(dik === 0x45 ? 0x451de1 : dik === 0xc5 ? 0x45
    : dik >= 0x80 ? 0xe0 | ((dik & 0x7f) << 8) : dik);
/** A wheel notch, as the mouse reports its Z axis. */
const WHEEL_DELTA = 120;
const DIPH_DEVICE = 0;

/** DIDEVCAPS, as far as a program reads it. */
export const DIDEVCAPS = Object.freeze({
    dwSize: 0x00,
    dwFlags: 0x04,
    dwDevType: 0x08,
    dwAxes: 0x0c,
    dwButtons: 0x10,
    dwPOVs: 0x14,
    /** DirectX 3's structure ends after dwPOVs; the whole one carries five more. */
    SIZE_DX3: 24,
    SIZE: 44,
});

/**
 * DIDEVICEINSTANCE, the structure an enumeration callback is handed.
 *
 * The two names are inline fixed arrays rather than pointers, so the wide
 * form puts every field after them at a different offset and is nearly twice
 * the size: 580 bytes for the single-byte names and 1100 for the wide ones.
 * Only the fields a callback reads are named; the tail -- guidFFDriver and
 * the usage number -- stays zero, which is the honest answer here.
 */
export const DIDEVICEINSTANCE = Object.freeze({
    dwSize: 0x00,
    guidInstance: 0x04,
    guidProduct: 0x14,
    dwDevType: 0x24,
    tszInstanceName: 0x28,
    NAME_CHARS: 260,
    SIZE_A: 580,
    SIZE_W: 1100,
    // DIDEVICEINSTANCE_DX3: the same, ending where guidFFDriver begins.
    SIZE_DX3_A: 560,
    SIZE_DX3_W: 1080,
});

/**
 * DIDEVICEOBJECTINSTANCE, what EnumObjects and GetObjectInfo describe one
 * object in. The name is inline again; after it DirectX 5 appended
 * force-feedback and HID fields, which a keyboard and a mouse leave zero.
 */
export const DIDEVICEOBJECTINSTANCE = Object.freeze({
    dwSize: 0x00,
    guidType: 0x04,
    dwOfs: 0x14,
    dwType: 0x18,
    dwFlags: 0x1c,
    tszName: 0x20,
    NAME_CHARS: 260,
    SIZE_A: 316,
    SIZE_W: 576,
    SIZE_DX3_A: 292,
    SIZE_DX3_W: 552,
});

/** DIGDD_PEEK: read the buffer without consuming it. */
const DIGDD_PEEK = 0x00000001;

/** How GetObjectInfo's caller names the object. */
const DIPH_BYOFFSET = 1;
const DIPH_BYID = 2;
const DIPH_BYUSAGE = 3;

/**
 * The attribute bits of an EnumObjects filter -- actuator, effect trigger,
 * vendor-defined, alias, output. Each asks for objects that have it, and
 * nothing on a system keyboard or mouse does.
 */
const DIDFT_ATTRIBUTES = 0x1f000000;

/**
 * What a device says it is, to EnumDevices, GetCapabilities and GetDeviceInfo
 * alike: its family in the low byte, in the codes of the generation the
 * interface belongs to, and its subtype above that. The system mouse's
 * subtype is unknown, not traditional -- the answer Windows gives in Wine's
 * device8.c and joystick8.c, where Wine's own differs.
 *
 * @param {'keyboard' | 'mouse'} kind @param {boolean} legacy
 */
function devTypeOf(kind, legacy){
    return kind === KEYBOARD
        ? (legacy ? DIDEVTYPE_KEYBOARD : DI8DEVTYPE_KEYBOARD) | DI8DEVTYPEKEYBOARD_PCENH << 8
        : (legacy ? DIDEVTYPE_MOUSE : DI8DEVTYPE_MOUSE) | DEVTYPEMOUSE_UNKNOWN << 8;
}

/**
 * A string as it sits in one of the inline name arrays, with its terminator.
 *
 * @param {string} text @param {boolean} wide
 */
function textBytes(text, wide){
    const units = wide ? 2 : 1;
    const bytes = new Uint8Array((text.length + 1) * units);
    for (let index = 0; index < text.length; index++)
    {
        const code = text.charCodeAt(index);
        bytes[index * units] = code & 0xff;
        if (wide)
        {
            bytes[index * units + 1] = code >>> 8 & 0xff;
        }
    }
    return bytes;
}

/**
 * A whole DIDEVICEINSTANCE in the width asked for. Both GUIDs are the
 * device's own, as Windows reports the system keyboard and mouse;
 * guidFFDriver and the usage stay zero because nothing here rumbles.
 *
 * @param {string} guid @param {number} devType
 * @param {string} instanceName @param {string} productName @param {boolean} wide
 */
function deviceInstanceBytes(guid, devType, instanceName, productName, wide){
    const I = DIDEVICEINSTANCE;
    const size = wide ? I.SIZE_W : I.SIZE_A;
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    const id = parseGuid(guid) ?? new Uint8Array(16);
    view.setUint32(I.dwSize, size, true);
    bytes.set(id, I.guidInstance);
    bytes.set(id, I.guidProduct);
    view.setUint32(I.dwDevType, devType, true);
    bytes.set(textBytes(instanceName, wide), I.tszInstanceName);
    bytes.set(textBytes(productName, wide), I.tszInstanceName + I.NAME_CHARS * (wide ? 2 : 1));
    return bytes;
}

/**
 * A whole DIDEVICEOBJECTINSTANCE in the width asked for.
 *
 * @param {import('./devices.js').DeviceObject} object @param {boolean} wide
 */
function objectInstanceBytes(object, wide){
    const O = DIDEVICEOBJECTINSTANCE;
    const size = wide ? O.SIZE_W : O.SIZE_A;
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    view.setUint32(O.dwSize, size, true);
    bytes.set(parseGuid(object.guidType) ?? new Uint8Array(16), O.guidType);
    view.setUint32(O.dwOfs, object.offset, true);
    view.setUint32(O.dwType, object.type, true);
    view.setUint32(O.dwFlags, object.flags, true);
    bytes.set(textBytes(object.name, wide), O.tszName);
    return bytes;
}

/** DIDATAFORMAT and DIOBJECTDATAFORMAT, as SetDataFormat reads them. */
const DIDATAFORMAT = Object.freeze({
    dwSize: 0x00, dwObjSize: 0x04, dwDataSize: 0x0c, dwNumObjs: 0x10, rgodf: 0x14, SIZE: 24,
});
const DIOBJECTDATAFORMAT = Object.freeze({ pguid: 0x0, dwOfs: 0x4, dwType: 0x8, SIZE: 16 });
/** The two in a 64-bit process: each holds a pointer, a quadword at its own alignment. */
const DIDATAFORMAT_LONG = Object.freeze({ ...DIDATAFORMAT, rgodf: 0x18, SIZE: 32 });
const DIOBJECTDATAFORMAT_LONG = Object.freeze({ pguid: 0x0, dwOfs: 0x8, dwType: 0xc, SIZE: 24 });
const DIDFT_AXIS = 0x03;
const DIDFT_POV = 0x10;
/**
 * DIACTIONFORMAT and DIACTION, the action map a program describes its controls with, as dinput.h
 * declares them: the A and W formats differ only in the trailing name.
 *
 * @param {'u8' | 'u16'} unit  a character of that name
 */
const actionFormat = unit=>struct([['dwSize', 'u32'], ['dwActionSize', 'u32'],
    ['dwDataSize', 'u32'], ['dwNumActions', 'u32'], ['rgoAction', 'ptr'], ['guidActionMap', GUID],
    ['dwGenre', 'u32'], ['dwBufferSize', 'u32'], ['lAxisMin', 'i32'], ['lAxisMax', 'i32'],
    ['hInstString', 'ptr'], ['ftTimeStamp', 'u32', 2], ['dwCRC', 'u32'],
    ['tszActionMap', unit, 260]]);
const DIACTIONFORMATA = actionFormat('u8');
const DIACTIONFORMATW = actionFormat('u16');
const DIACTION = struct([['uAppData', 'ptr'], ['dwSemantic', 'u32'], ['dwFlags', 'u32'],
    ['lptszActionName', 'ptr'], ['guidInstance', GUID], ['dwObjID', 'u32'], ['dwHow', 'u32']]);
/** DIA_*: the program's own word on an action. */
const DIA_APPMAPPED = 0x02;
const DIA_APPNOMAP = 0x04;
/** DIAH_*: how an action came to be mapped. */
const DIAH_UNMAPPED = 0;
const DIAH_APPREQUESTED = 0x02;
const DIAH_DEFAULT = 0x20;
const DIAH_ERROR = 0x80000000;
const DIDBAM_INITIALIZE = 0x02;
const DIDSAM_FORCESAVE = 0x02;
/** A success that says the map applied was not kept for the user. */
const DI_SETTINGSNOTSAVED = 0x0000000b;
/** A semantic's top byte names its device for these two. */
const SEMANTIC_KEYBOARD = 0x81;
const SEMANTIC_MOUSE = 0x82;
const DIEDBS_MAPPEDPRI1 = 0x01;
const DIEDBSFL_FORCEFEEDBACK = 0x100;
const DIEDBSFL_THISUSER = 0x10;
const DIEDBSFL_AVAILABLEDEVICES = 0x1000;
/** The owner a device is given by a SetActionMap that names no user: whoever is logged on. */
const LOGGED_ON_USER = Symbol('logged-on user');
const DIDFT_ANYINSTANCE = 0xffff;
// DirectX 3's headers made an instance a byte and any instance 0xff; a format
// built against them asks for that, and DirectInput takes it as any instance
// whatever version the program asked for.
const DIDFT_ANYINSTANCE_DX3 = 0xff;
const DIDFT_OPTIONAL = 0x80000000;

/**
 * A program's data format read against a device's objects: where in the
 * program's structure each object it asked for goes, by the object's own
 * offset. Entries are matched in order, each to the first object not taken
 * yet whose GUID (when the entry names one), type and instance (unless any)
 * agree; an entry no object answers refuses the format unless it is
 * optional, as Windows refuses it (Wine's dinput tests). Null for a format
 * that cannot be read.
 *
 * @param {import('../../../system/port.js').Port} guest  at the process's width,
 *     so a pointer field is read whole
 * @param {(address: number) => string} guidAt
 * @param {number} format
 * @param {readonly import('./devices.js').DeviceObject[]} objects
 * @param {(why: string) => void} [refused]  Told what refused the format.
 * @returns {{ dataSize: number, places: Map<number, number>, centred: number[] } | null}
 *     `centred` is where an optional point-of-view entry no object answered
 *     sits: the state reads it as a POV at rest, all ones.
 */
function readFormat(guest, guidAt, format, objects, refused = ()=>{}){
    const HEADER = guest.pointerSize === 8 ? DIDATAFORMAT_LONG : DIDATAFORMAT;
    const ENTRY = guest.pointerSize === 8 ? DIOBJECTDATAFORMAT_LONG : DIOBJECTDATAFORMAT;
    const dataSize = guest.u32(format + HEADER.dwDataSize);
    if (guest.u32(format + HEADER.dwSize) !== HEADER.SIZE
        || guest.u32(format + HEADER.dwObjSize) !== ENTRY.SIZE
        || dataSize % 4 !== 0)
    {
        refused(`a header of ${guest.u32(format + HEADER.dwSize)} bytes, objects of`
            + ` ${guest.u32(format + HEADER.dwObjSize)} and data of ${dataSize}`);
        return null;
    }
    const count = guest.u32(format + HEADER.dwNumObjs);
    const array = guest.ptr(format + HEADER.rgodf);
    /** @type {Map<number, number>} */
    const places = new Map();
    /** @type {number[]} */
    const centred = [];
    const taken = new Set();
    for (let index = 0; index < count; index++)
    {
        const at = array + index * ENTRY.SIZE;
        const guid = guest.ptr(at + ENTRY.pguid);
        const offset = guest.u32(at + ENTRY.dwOfs);
        const type = guest.u32(at + ENTRY.dwType);
        const instance = (type >>> 8) & 0xffff;
        const named = guid === 0 ? null : guidAt(guid);
        const object = objects.find(candidate=>!taken.has(candidate)
            && (named === null || candidate.guidType === named)
            && ((type & 0xff) === 0 || (candidate.type & type & 0xff) !== 0)
            && (instance === DIDFT_ANYINSTANCE || instance === DIDFT_ANYINSTANCE_DX3
                || ((candidate.type >>> 8) & 0xffff) === instance));
        if (!object)
        {
            if ((type & DIDFT_OPTIONAL) === 0)
            {
                refused(`object ${index} of ${count} (${named ?? 'any'}, type`
                    + ` 0x${(type >>> 0).toString(16)}, at ${offset})`
                    + ' matches none of the device objects');
                return null;
            }
            if ((type & DIDFT_POV) !== 0 && offset + 4 <= dataSize)
            {
                centred.push(offset);
            }
            continue;
        }
        const width = (object.type & DIDFT_AXIS) !== 0 ? 4 : 1;
        if (offset + width > dataSize || offset % width !== 0)
        {
            refused(`object ${index} is placed at ${offset} of ${dataSize} bytes`);
            return null;
        }
        taken.add(object);
        places.set(object.offset, offset);
    }
    return { dataSize, places, centred };
}

/**
 * @param {string} id
 * @param {readonly string[]} slots  the methods' signatures, after IUnknown's three
 * @param {Record<string, (target: any, args: number[], descriptor: any) => any>} [implemented]
 * @param {{ wide?: boolean, legacy?: boolean, sharedWith?: string, identity?: boolean }} [options]
 *     `wide` for a W interface, `legacy` for one of the pre-8 generations.
 *     Both are facts the method itself needs and the interface it arrived on
 *     is the only thing that carries them. `sharedWith` names the interface
 *     whose pointer answers this one too -- its table holding this one's and
 *     more -- and `identity` makes this interface's pointer the object's
 *     IUnknown, as COM identity has one of them be. Each method is handed
 *     the descriptor it was described with, after its arguments.
 */
export function describe(id, slots, implemented = {}, options = {}){
    const descriptor = {
        id,
        wide: options.wide === true,
        legacy: options.legacy === true,
        sharedWith: options.sharedWith,
        identity: options.identity === true,
        /** @type {{ name: string, argBytes?: number, sig?: string, invoke?: (target: any, args: number[]) => any }[]} */
        methods: [],
    };
    descriptor.methods = methodsBy(id, slots, implemented).map(({ sig, name, method })=>({
        sig, name,
        invoke: method && ((/** @type {any} */ target, /** @type {number[]} */ given)=>
            method(target, given, descriptor)),
    }));
    return descriptor;
}

/** IDirectInput, after IUnknown's three. */
export const IDIRECTINPUT_SLOTS = Object.freeze([
    'HRESULT CreateDevice(REFGUID rguid, LPDIRECTINPUTDEVICE *lplpDirectInputDevice, LPUNKNOWN '
        + 'pUnkOuter)',
    'HRESULT EnumDevices(DWORD dwDevType, LPDIENUMDEVICESCALLBACK lpCallback, LPVOID pvRef, '
        + 'DWORD dwFlags)',
    'HRESULT GetDeviceStatus(REFGUID rguidInstance)',
    'HRESULT RunControlPanel(HWND hwndOwner, DWORD dwFlags)',
    'HRESULT Initialize(HINSTANCE hinst, DWORD dwVersion)',
]);

/** IDirectInput2 appends one; IDirectInput7 another. */
const IDIRECTINPUT2_SLOTS = Object.freeze([
    ...IDIRECTINPUT_SLOTS,
    'HRESULT FindDevice(REFGUID rguidClass, LPCTSTR ptszName, LPGUID pguidInstance)',
]);
export const IDIRECTINPUT7_SLOTS = Object.freeze([
    ...IDIRECTINPUT2_SLOTS,
    'HRESULT CreateDeviceEx(REFGUID rguid, REFIID riid, LPVOID *ppvObj, LPUNKNOWN pUnkOuter)',
]);

/**
 * IDirectInput8 is its own interface rather than a derivation, and its tail
 * differs from IDirectInput7's: FindDevice, then two of its own where 7 has
 * CreateDeviceEx. Deriving one from the other would put ConfigureDevices in
 * CreateDeviceEx's slot.
 */
export const IDIRECTINPUT8_SLOTS = Object.freeze([
    ...IDIRECTINPUT_SLOTS,
    'HRESULT FindDevice(REFGUID rguidClass, LPCTSTR ptszName, LPGUID pguidInstance)',
    'HRESULT EnumDevicesBySemantics(LPCTSTR ptszUserName, LPDIACTIONFORMAT lpdiActionFormat, '
        + 'LPDIENUMDEVICESBYSEMANTICSCB lpCallback, LPVOID pvRef, DWORD dwFlags)',
    'HRESULT ConfigureDevices(LPDICONFIGUREDEVICESCALLBACK lpdiCallback, '
        + 'LPDICONFIGUREDEVICESPARAMS lpdiCDParams, DWORD dwFlags, LPVOID pvRefData)',
]);

/** IDirectInputJoyConfig8, after IUnknown's three. */
export const IDIRECTINPUTJOYCONFIG8_SLOTS = Object.freeze([
    'HRESULT Acquire(void)',
    'HRESULT Unacquire(void)',
    'HRESULT SetCooperativeLevel(HWND hwnd, DWORD dwFlags)',
    'HRESULT SendNotify(void)',
    'HRESULT EnumTypes(LPDIJOYTYPECALLBACK lpCallback, LPVOID pvRef)',
    'HRESULT GetTypeInfo(LPCWSTR pwszTypeName, LPDIJOYTYPEINFO pjti, DWORD dwFlags)',
    'HRESULT SetTypeInfo(LPCWSTR pwszTypeName, LPCDIJOYTYPEINFO pjti, DWORD dwFlags, LPWSTR '
        + 'pwszNewTypeName)',
    'HRESULT DeleteType(LPCWSTR pwszTypeName)',
    'HRESULT GetConfig(UINT uiJoy, LPDIJOYCONFIG pjc, DWORD dwFlags)',
    'HRESULT SetConfig(UINT uiJoy, LPCDIJOYCONFIG pjc, DWORD dwFlags)',
    'HRESULT DeleteConfig(UINT uiJoy)',
    'HRESULT GetUserValues(LPDIJOYUSERVALUES pjuv, DWORD dwFlags)',
    'HRESULT SetUserValues(LPCDIJOYUSERVALUES pjuv, DWORD dwFlags)',
    'HRESULT AddNewHardware(HWND hwndOwner, REFGUID rguidClass)',
    'HRESULT OpenTypeKey(LPCWSTR pwszTypeName, DWORD regsam, PHKEY phk)',
    'HRESULT OpenAppStatusKey(PHKEY phk)',
]);

/** IDirectInputDevice, after IUnknown's three. */
export const IDIRECTINPUTDEVICE_SLOTS = Object.freeze([
    'HRESULT GetCapabilities(LPDIDEVCAPS lpDIDevCaps)',
    'HRESULT EnumObjects(LPDIENUMDEVICEOBJECTSCALLBACK lpCallback, LPVOID pvRef, DWORD '
        + 'dwFlags)',
    'HRESULT GetProperty(REFGUID rguidProp, LPDIPROPHEADER pdiph)',
    'HRESULT SetProperty(REFGUID rguidProp, LPCDIPROPHEADER pdiph)',
    'HRESULT Acquire(void)',
    'HRESULT Unacquire(void)',
    'HRESULT GetDeviceState(DWORD cbData, LPVOID lpvData)',
    'HRESULT GetDeviceData(DWORD cbObjectData, LPDIDEVICEOBJECTDATA rgdod, LPDWORD pdwInOut, '
        + 'DWORD dwFlags)',
    'HRESULT SetDataFormat(LPCDIDATAFORMAT lpdf)',
    'HRESULT SetEventNotification(HANDLE hEvent)',
    'HRESULT SetCooperativeLevel(HWND hwnd, DWORD dwFlags)',
    'HRESULT GetObjectInfo(LPDIDEVICEOBJECTINSTANCE pdidoi, DWORD dwObj, DWORD dwHow)',
    'HRESULT GetDeviceInfo(LPDIDEVICEINSTANCE pdidi)',
    'HRESULT RunControlPanel(HWND hwndOwner, DWORD dwFlags)',
    'HRESULT Initialize(HINSTANCE hinst, DWORD dwVersion, REFGUID rguid)',
]);

/** IDirectInputDevice2 adds force feedback and Poll. */
export const IDIRECTINPUTDEVICE2_SLOTS = Object.freeze([
    ...IDIRECTINPUTDEVICE_SLOTS,
    'HRESULT CreateEffect(REFGUID rguid, LPCDIEFFECT lpeff, LPDIRECTINPUTEFFECT *ppdeff, '
        + 'LPUNKNOWN punkOuter)',
    'HRESULT EnumEffects(LPDIENUMEFFECTSCALLBACK lpCallback, LPVOID pvRef, DWORD dwEffType)',
    'HRESULT GetEffectInfo(LPDIEFFECTINFO pdei, REFGUID rguid)',
    'HRESULT GetForceFeedbackState(LPDWORD pdwOut)',
    'HRESULT SendForceFeedbackCommand(DWORD dwFlags)',
    'HRESULT EnumCreatedEffectObjects(LPDIENUMCREATEDEFFECTOBJECTSCALLBACK lpCallback, LPVOID '
        + 'pvRef, DWORD fl)',
    'HRESULT Escape(LPDIEFFESCAPE pesc)',
    'HRESULT Poll(void)',
    'HRESULT SendDeviceData(DWORD cbObjectData, LPCDIDEVICEOBJECTDATA rgdod, LPDWORD pdwInOut, '
        + 'DWORD fl)',
]);

export const IDIRECTINPUTDEVICE7_SLOTS = Object.freeze([
    ...IDIRECTINPUTDEVICE2_SLOTS,
    'HRESULT EnumEffectsInFile(LPCTSTR lpszFileName, LPDIENUMEFFECTSINFILECALLBACK pec, LPVOID '
        + 'pvRef, DWORD dwFlags)',
    'HRESULT WriteEffectToFile(LPCTSTR lpszFileName, DWORD dwEntries, LPDIFILEEFFECT '
        + 'rgDiFileEft, DWORD dwFlags)',
]);

export const IDIRECTINPUTDEVICE8_SLOTS = Object.freeze([
    ...IDIRECTINPUTDEVICE7_SLOTS,
    'HRESULT BuildActionMap(LPDIACTIONFORMAT lpdiaf, LPCTSTR lpszUserName, DWORD dwFlags)',
    'HRESULT SetActionMap(LPDIACTIONFORMAT lpdiActionFormat, LPCTSTR lptszUserName, DWORD '
        + 'dwFlags)',
    'HRESULT GetImageInfo(LPDIDEVICEIMAGEINFOHEADER lpdiDevImageInfoHeader)',
]);

/**
 * DirectInput's objects as COM interfaces (`bridge/com-seam.js`): a null
 * interface id is E_POINTER with the caller's pointer left as it was, and a
 * device answers only to the generations it was made for (`offers`).
 *
 * @param {Object} deps
 * @param {(object: any, interfaceId: string) => number} deps.publishInterface
 */
export function createPublisher({ publishInterface }){
    return createComPublisher({
        publishInterface,
        nullInterface: 'pointer',
        offers: (api, id)=>!api.offers || api.offers(id),
    });
}

/**
 * DirectInput and the devices behind it.
 *
 * @param {Object} deps
 * @param {import('../../../system/port.js').Port} deps.guest  Guest memory at the
 *     process's pointer width (the memory layer's port).
 * @param {() => number} deps.now  The guest's clock, in milliseconds.
 * @param {(object: any, interfaceId: string) => number} deps.publishInterface
 * @param {(event: number) => void} [deps.signal]
 * @param {(bytes: number) => number} [deps.allocate]  Guest memory for a
 *        structure an enumeration callback is handed.
 * @param {(entry: number, args: number[], thread?: any) => Promise<number>} [deps.callGuest]
 *        Runs a guest routine and answers with what it returned. An
 *        enumeration callback is guest code and Windows runs it before
 *        EnumDevices returns, so a seam without this route cannot describe
 *        any device truthfully.
 * @param {() => unknown} [deps.callerThread]
 *        Whose call `EnumDevices` is answering. A callback that names a
 *        second device is a call made after the first callback's own await,
 *        by when the thread the processor is on may no longer be this one --
 *        so the loop names it once, before that first await, rather than
 *        asking the bridge to guess a second time.
 * @param {(api: string, detail: string) => void} [deps.divergence]
 * @param {4 | 8} [deps.pointerSize]  8 for a 64-bit process: its data format, buffered
 *     events and out pointers hold quadword pointers.
 *        Where a refusal the program may not expect is said.
 * @param {(hwnd: number) => 'top' | 'child' | null | undefined} [deps.windowKind]
 * @param {() => number | undefined} [deps.foreground]
 *        The program's foreground window, or zero; undefined where there are
 *        no windows to tell apart.
 *        What a handle names: a top-level window, a child one, nothing -- or
 *        undefined when there are no windows to ask about, in which case any
 *        handle is taken as a window. SetCooperativeLevel wants a top-level one.
 * @param {(held: boolean) => void} [deps.mouseHeld]
 *        Told whenever the system mouse becomes or stops being held
 *        exclusively: Windows hides the cursor while a program holds it so.
 * @param {() => { x: number, y: number } | null} [deps.cursor]
 *        Where the cursor is: a mouse in absolute mode starts there when taken.
 * @param {{ claim: (usage: number, flags: number) => number | Promise<number>,
 *     release: (usage: number) => void }} [deps.rawInput]
 *        user32's raw input registrations, which DirectInput 8 takes a held
 *        system mouse or keyboard into. Absent, it registers nothing.
 * @param {(listener: (hwnd: number) => void) => void} [deps.whenActivationMoves]
 *        Tells the window the program activated, now and each time it moves; 0 while
 *        `foreground` answers by which windows there are.
 * @param {import('./device-rows.js').RowsHost} [deps.rows]
 *        Where the guest's own answers go (`device-rows.js`); without it every call is
 *        the host's.
 */
export function createDirectInput(
    { guest, now, publishInterface, signal, allocate, callGuest, callerThread, windowKind,
        foreground, mouseHeld, cursor, rawInput,
        divergence, pointerSize = 4, whenActivationMoves, rows: rowsHost },
)
{
    if (guest.pointerSize !== pointerSize)
    {
        throw new Error(`DirectInput: a ${pointerSize}-byte process was given a `
            + `${guest.pointerSize}-byte guest memory port`);
    }
    // Everything before the name is at the same place in both.
    const ACTION_FORMAT = DIACTIONFORMATA.at(pointerSize);
    const ACTION = DIACTION.at(pointerSize);
    const publisher = createPublisher({ publishInterface });
    const listing = createEnumerations({ callGuest, currentThread: callerThread, allocate });
    const rows = createDeviceRows({ guest, bits: pointerSize === 8 ? 64 : 32 }, rowsHost);

    /** @param {number} address */
    const guidAt = address=>readGuid(guest, address);

    /**
     * What each device's SetDataFormat, or SetActionMap, settled on.
     *
     * @typedef {{ dataSize: number, places: Map<number, number>, appData?: Map<number, number>,
     *     relative?: boolean, centred?: number[], layout?: StateLayout }} DeviceFormat
     * @type {WeakMap<object, DeviceFormat>}
     */
    const formats = new WeakMap();
    /**
     * How a format's state is laid out: each object's own offset and its place, and the
     * bytes the state is put together in - kept, as a game reads it every frame.
     *
     * @typedef {{ from: Int32Array, to: Int32Array, image: Uint8Array,
     *     view: DataView }} StateLayout
     * @param {DeviceFormat} format @param {number} size  the state's bytes
     * @returns {StateLayout}
     */
    const layoutOf = (format, size)=>{
        if (format.layout === undefined || format.layout.image.length !== size)
        {
            const image = new Uint8Array(size);
            format.layout = { from: Int32Array.from(format.places.keys()),
                to: Int32Array.from(format.places.values()), image,
                view: new DataView(image.buffer) };
        }
        return format.layout;
    };
    /**
     * Whose each device is, once a SetActionMap gave it to a user: the
     * device itself, by its instance GUID, whichever object of it the map
     * was set through.
     *
     * @type {Map<string, string | symbol>}
     */
    const owners = new Map();
    /** @type {WeakMap<object, { window: number, background: boolean }>} */
    const cooperation = new WeakMap();
    /** The mice DIPROP_AXISMODE has been set on. @type {WeakSet<object>} */
    const axisModeSet = new WeakSet();

    /**
     * DIPROP_APPDATA: the value an object's events carry in uAppData, kept
     * with the data format, which a new SetDataFormat starts afresh. Only an
     * object can have one - the whole device is DIERR_INVALIDPARAM, a usage
     * DIERR_UNSUPPORTED - named by its offset in the program's format or by
     * its id (Wine's device8.c test_appdata_property).
     *
     * @param {any} device @param {number} header
     */
    const setAppData = (device, header)=>{
        if (guest.u32(header) !== DIPROPHEADER_SIZE + pointerSize
            || guest.u32(header + 4) !== DIPROPHEADER_SIZE)
        {
            return DIERR_INVALIDPARAM;
        }
        const which = guest.u32(header + 8);
        const how = guest.u32(header + 12);
        if (how === DIPH_DEVICE)
        {
            return DIERR_INVALIDPARAM;
        }
        if (how === DIPH_BYUSAGE)
        {
            return DIERR_UNSUPPORTED;
        }
        const format = formats.get(device);
        if (!format || (how !== DIPH_BYOFFSET && how !== DIPH_BYID))
        {
            return how === DIPH_BYOFFSET || how === DIPH_BYID ? DIERR_NOTFOUND
                : DIERR_INVALIDPARAM;
        }
        let place;
        if (how === DIPH_BYOFFSET)
        {
            place = [...format.places.values()].includes(which) ? which : undefined;
        }
        else
        {
            const named = objectNamed(device, which, DIPH_BYID);
            place = typeof named === 'number' ? undefined : format.places.get(named.offset);
        }
        if (place === undefined)
        {
            return DIERR_NOTFOUND;
        }
        format.appData ??= new Map();
        format.appData.set(place, guest.ptr(header + DIPROPDWORD_DATA));
        return DI_OK;
    };
    /** Each device's last Acquire answer, for the diagnostics. @type {WeakMap<object, number>} */
    const acquireAnswers = new WeakMap();
    /**
     * Devices taken back from the program because another of its windows came
     * to the front, which the next read is told with DIERR_INPUTLOST until the
     * program acquires them again.
     *
     * @type {WeakSet<any>}
     */
    const lost = new WeakSet();

    /**
     * Whether a device is still the program's: one acquired at a foreground
     * level is only while its window is the foreground one, and once another
     * is -- a dialog the program raised -- Windows takes it back, which shows
     * an exclusively held mouse's cursor again and gives that window its mouse
     * messages. Looked at where the device is read and where input is routed,
     * which is where the difference shows.
     *
     * @param {any} device
     */
    const stillHeld = device=>{
        if (!device.acquired)
        {
            return false;
        }
        const level = cooperation.get(device);
        const front = foreground?.();
        if (!level || level.background || level.window === 0 || front === undefined
            || front === level.window)
        {
            return true;
        }
        letGo(device);
        lost.add(device);
        return false;
    };

    /** The window the program activated, as last told; undefined before anyone asked. */
    let activated = /** @type {number | undefined} */ (undefined);
    /**
     * Has the device's row say whether a read of its buffer finds nothing. One read only in the
     * foreground is the guest's to answer while its own window is the activated one: any other
     * case `stillHeld` looks at.
     *
     * @param {any} device
     */
    const tellRow = device=>{
        const level = cooperation.get(device);
        rows.tell(device, device.acquired && device.bufferSize !== 0 && device.queued === 0
            && !device.overflowed && (!level || level.background || level.window === 0
                || level.window === activated));
    };
    /** The row of a device whose interface is being published. @param {any} device */
    const rowOf = device=>{
        if (activated === undefined)
        {
            activated = 0;
            whenActivationMoves?.(hwnd=>{
                activated = hwnd;
                devices.forEach(each=>each.forEach(tellRow));
            });
        }
        return rows.rowOf(device);
    };

    /**
     * A system mouse or keyboard taken through DirectInput 8 is registered
     * for raw input to DirectInput's hidden window while it is held, over
     * the program's own registration of it: RIDEV_INPUTSINK, or held
     * exclusively RIDEV_NOLEGACY with RIDEV_CAPTUREMOUSE or RIDEV_NOHOTKEYS
     * (Wine's dinput device8.c test_mouse_keyboard). An earlier DirectInput
     * reads the devices as it always has, without it.
     *
     * @param {any} device
     * @returns {number | Promise<number> | void}
     */
    const registerHeld = device=>{
        if (!rawInput || device.version < 0x0800 || (device.kind !== MOUSE
            && device.kind !== KEYBOARD))
        {
            return;
        }
        const flags = device.exclusive
            ? RIDEV_NOLEGACY | (device.kind === MOUSE ? RIDEV_CAPTUREMOUSE : RIDEV_NOHOTKEYS)
            : RIDEV_INPUTSINK;
        return rawInput.claim(device.kind === MOUSE ? HID_USAGE_MOUSE : HID_USAGE_KEYBOARD,
            flags);
    };

    /**
     * A held device let go of, by Unacquire or by its window losing the
     * foreground: the mouse's cursor back, its raw input registration gone.
     *
     * @param {any} device
     */
    const letGo = device=>{
        device.unacquire();
        tellRow(device);
        if (device.kind === MOUSE && device.exclusive)
        {
            mouseHeld?.(false);
        }
        if (rawInput && device.version >= 0x0800 && (device.kind === MOUSE
            || device.kind === KEYBOARD))
        {
            rawInput.release(device.kind === MOUSE ? HID_USAGE_MOUSE : HID_USAGE_KEYBOARD);
        }
    };
    /** What a read of a device nobody holds is told. @param {any} device */
    const notHeld = device=>(lost.has(device) ? DIERR_INPUTLOST : DIERR_NOTACQUIRED);

    /**
     * A user name a program passes, in its width; no name and an empty one
     * are both the empty string.
     *
     * @param {number} pointer @param {boolean} wide
     */
    const readName = (pointer, wide)=>{
        if (pointer === 0)
        {
            return '';
        }
        const width = wide ? 2 : 1;
        verifyGuestRange(guest, pointer, 256 * width);
        let text = '';
        for (let at = 0; at < 256 * width; at += width)
        {
            const unit = wide ? guest.u16(pointer + at) : guest.u8(pointer + at);
            if (unit === 0)
            {
                break;
            }
            text += String.fromCharCode(unit);
        }
        return text;
    };

    /** Each device's force-feedback gain, which these devices keep and never use. */
    const gains = new WeakMap();

    /**
     * A dword into an out parameter the program may have left null: a null
     * one is not written.
     *
     * @param {number} address @param {number} value
     */
    const answer32 = (address, value)=>{
        if (address !== 0)
        {
            guest.set32(address, value);
        }
    };
    /** An interface or any other pointer written out, whole. */
    const answerPtr = (/** @type {number} */ address, /** @type {number} */ value)=>{
        if (address !== 0)
        {
            guest.setPtr(address, value);
        }
    };

    /**
     * The device objects a program holds, by the instance GUID each was made
     * as: every CreateDevice makes an object of its own, with its own data
     * format, cooperative level and buffer, and each hears the device's input.
     *
     * @type {Map<string, any[]>}
     */
    const devices = new Map();

    /**
     * The live objects of one device; those released to nothing are let go.
     *
     * @param {string} guid
     */
    const liveOf = guid=>{
        const live = (devices.get(guid) ?? []).filter(device=>!device.destroyed);
        devices.set(guid, live);
        return live;
    };

    /**
     * Fills a structure the caller sized, in one of the two sizes its width
     * allows -- the DirectX 3 one or the whole one -- and never past it. The
     * caller's own dwSize stays as it wrote it.
     *
     * @param {number} address @param {Uint8Array} whole
     * @param {number[]} sizes  The two sizes the caller may have declared.
     * @returns {number} DI_OK, or why nothing was written.
     */
    const fillSized = (address, whole, sizes)=>{
        if (address === 0)
        {
            return E_POINTER;
        }
        const size = guest.u32(address);
        if (!sizes.includes(size))
        {
            return DIERR_INVALIDPARAM;
        }
        guest.setBytes(address + 4, whole.subarray(4, size));
        return DI_OK;
    };

    /**
     * The object GetObjectInfo's caller named, or the error that says why
     * there is none. By id, the instance has to be the object's and the type
     * bits have to include its type: a toggle button is not a push button.
     *
     * @param {any} device @param {number} which @param {number} how
     * @returns {import('./devices.js').DeviceObject | number}
     */
    const objectNamed = (device, which, how)=>{
        const objects = objectsOf(device.kind);
        let found;
        switch (how){
            case DIPH_BYOFFSET:
                found = objects.find(object=>object.offset === which);
                break;
            case DIPH_BYID:
                found = objects.find(object=>(object.type >>> 8 & 0xffff) === (which >>> 8 & 0xffff)
                    && (object.type & which & 0xff) !== 0);
                break;
            case DIPH_BYUSAGE:
                // A HID usage names an object of a HID device, and the system
                // keyboard and mouse are not reached as HID here.
                return DIERR_UNSUPPORTED;
            default:
                return DIERR_INVALIDPARAM;
        }
        return found ?? DIERR_NOTFOUND;
    };

    /** @param {any} device */
    const guidOfDevice = device=>instanceGuids.get(device)
        ?? (device.kind === KEYBOARD ? GUID_SysKeyboard : GUID_SysMouse);

    /**
     * A DIACTIONFORMAT's actions, or null for one that cannot be read.
     *
     * @param {number} format
     */
    const readActions = format=>{
        if (format === 0)
        {
            return null;
        }
        const size = guest.u32(format + ACTION_FORMAT.dwSize);
        const count = guest.u32(format + ACTION_FORMAT.dwNumActions);
        const array = guest.ptr(format + ACTION_FORMAT.rgoAction);
        if ((size !== ACTION_FORMAT.SIZE && size !== DIACTIONFORMATW.sizeOf(pointerSize))
            || guest.u32(format + ACTION_FORMAT.dwActionSize) !== ACTION.SIZE
            || (count > 0 && array === 0))
        {
            divergence?.('DirectInput', `an action format of ${size} bytes, actions of`
                + ` ${guest.u32(format + ACTION_FORMAT.dwActionSize)}, ${count} at 0x${
                    array.toString(16)} was refused`);
            return null;
        }
        return {
            count,
            /** @param {number} index */
            at: index=>array + index * ACTION.SIZE,
            bufferSize: guest.u32(format + ACTION_FORMAT.dwBufferSize),
        };
    };

    /**
     * The object of this device a semantic names, if it names one: a
     * keyboard semantic carries its key's DIK code and a mouse semantic its
     * offset in DIMOUSESTATE2, both in the low byte. A genre's semantic names
     * a control of a game device, and neither of these is one.
     *
     * @param {any} device @param {number} semantic
     */
    const objectForSemantic = (device, semantic)=>{
        const kind = semantic >>> 24;
        if ((kind === SEMANTIC_KEYBOARD && device.kind === KEYBOARD)
            || (kind === SEMANTIC_MOUSE && device.kind === MOUSE))
        {
            return objectsOf(device.kind).find(object=>object.offset === (semantic & 0xff))
                ?? null;
        }
        return null;
    };

    /** @type {Record<string, (target: any, args: number[], descriptor?: any) => any>} */
    const deviceMethods = {
        /**
         * HRESULT Acquire(void)
         *
         * A second Acquire, or an Unacquire of a device nobody holds, changes
         * nothing and answers DI_NOEFFECT -- S_FALSE, still a success.
         */
        Acquire(device){
            if (device.acquired)
            {
                return DI_NOEFFECT;
            }
            // A device with no data format is not taken (Wine's dinput
            // test_acquire): the program then sets one, and its buffer size,
            // on a device that is not held - taken, it could set neither.
            if (!formats.has(device))
            {
                return DIERR_INVALIDPARAM;
            }
            // A device that reads only in the foreground is not the
            // program's while another window is (Wine's device8.c
            // test_sys_mouse).
            const level = cooperation.get(device);
            const front = foreground?.();
            if (level && !level.background && level.window !== 0 && front !== undefined
                && front !== level.window)
            {
                acquireAnswers.set(device, DIERR_OTHERAPPHASPRIO);
                return DIERR_OTHERAPPHASPRIO;
            }
            acquireAnswers.set(device, DI_OK);
            lost.delete(device);
            device.acquire();
            if (device.kind === MOUSE && device.exclusive)
            {
                mouseHeld?.(true);
            }
            const registered = registerHeld(device);
            return registered instanceof Promise ? registered.then(()=>DI_OK) : DI_OK;
        },
        /** HRESULT Unacquire(void) */
        Unacquire(device){
            if (!device.acquired)
            {
                return DI_NOEFFECT;
            }
            letGo(device);
            return DI_OK;
        },

        /**
         * HRESULT SetDataFormat(LPCDIDATAFORMAT)
         *
         * The description is read object by object (`readFormat`), and a
         * held device cannot change it.
         */
        SetDataFormat(device, [format]){
            if (format === 0)
            {
                return DIERR_INVALIDPARAM;
            }
            if (device.acquired)
            {
                return DIERR_ACQUIRED;
            }
            const read = readFormat(guest, guidAt, format, objectsOf(device.kind),
                why=>divergence?.('DirectInput', `SetDataFormat on the ${device.kind} was`
                    + ` refused: ${why}`));
            if (!read)
            {
                return DIERR_INVALIDPARAM;
            }
            const flags = guest.u32(format + 8);
            formats.set(device, {
                ...read,
                relative: (flags & DIDF_RELAXIS) !== 0,
            });
            // The format's own axis mode, which DIPROP_AXISMODE may change after.
            device.setAbsolute(device.kind === MOUSE && (flags & DIDF_ABSAXIS) !== 0);
            device.setDataSize(read.dataSize);
            return DI_OK;
        },

        /**
         * HRESULT SetCooperativeLevel(HWND, DWORD)
         *
         * Like the buffer size, a level is settled before the device is
         * taken: a held device refuses a new one with DIERR_ACQUIRED. The
         * one part of it anything here acts on is DISCL_EXCLUSIVE -- see
         * `exclusive` below for what holding a device that way takes away.
         *
         * The rest is checked as Windows checks it (Wine's device8.c, for
         * the system mouse and keyboard): exactly one of exclusive and
         * nonexclusive and one of foreground and background, a top-level
         * window unless the level is background and nonexclusive, and never
         * background and exclusive at once for these two devices. A keyboard
         * made by a version before 7 is not exclusive at all.
         */
        SetCooperativeLevel(device, [hwnd, flags]){
            if (device.acquired)
            {
                return DIERR_ACQUIRED;
            }
            const exclusive = (flags & DISCL_EXCLUSIVE) !== 0;
            const background = (flags & DISCL_BACKGROUND) !== 0;
            if (exclusive === ((flags & DISCL_NONEXCLUSIVE) !== 0)
                || background === ((flags & DISCL_FOREGROUND) !== 0))
            {
                return DIERR_INVALIDPARAM;
            }
            const window = hwnd >>> 0;
            const kind = window === 0 ? null : windowKind?.(window);
            if (window === 0 ? exclusive || !background : kind === null || kind === 'child')
            {
                return E_HANDLE;
            }
            if (exclusive && device.kind === KEYBOARD && device.version < 0x0700)
            {
                return DIERR_INVALIDPARAM;
            }
            if (exclusive && background)
            {
                return DIERR_UNSUPPORTED;
            }
            device.setExclusive(exclusive);
            cooperation.set(device, { window, background });
            return DI_OK;
        },

        /** HRESULT SetEventNotification(HANDLE) */
        SetEventNotification(device, [handle]){
            device.setNotification(handle);
            return DI_OK;
        },

        /** HRESULT SetProperty(REFGUID, LPCDIPROPHEADER) */
        SetProperty(device, [guid, header]){
            if (header === 0)
            {
                return DIERR_INVALIDPARAM;
            }
            // A property GUID is either a real pointer or a small integer
            // packed into one by MAKEDIPROP, and only the latter reaches here.
            // The queue's size and the axis mode are settled while nobody
            // reads the device; a held one keeps what it was acquired with.
            const property = guid;
            if ((property === DIPROP_BUFFERSIZE || property === DIPROP_AXISMODE)
                && device.acquired)
            {
                return DIERR_ACQUIRED;
            }
            if (property === DIPROP_BUFFERSIZE)
            {
                device.setBufferSize(guest.u32(header + DIPROPDWORD_DATA));
                return DI_OK;
            }
            if (property === DIPROP_AXISMODE && device.kind === MOUSE)
            {
                device.setAbsolute(
                    guest.u32(header + DIPROPDWORD_DATA) === DIPROPAXISMODE_ABS);
                axisModeSet.add(device);
                return DI_OK;
            }
            if (property === DIPROP.FFGAIN)
            {
                const gain = guest.u32(header + DIPROPDWORD_DATA);
                if (gain > 10000)
                {
                    return DIERR_INVALIDPARAM;
                }
                gains.set(device, gain);
                return DI_OK;
            }
            if (property === DIPROP.APPDATA)
            {
                return setAppData(device, header);
            }
            // Ranges and dead zones: accepted and ignored. The device is
            // already unscaled, which is what every one of them would ask for.
            return DI_OK;
        },

        /**
         * HRESULT GetProperty(REFGUID, LPDIPROPHEADER)
         *
         * As Windows answers for its system mouse and keyboard (Wine's
         * device8.c): the structure has to be the property's, an object is
         * named by its offset in the program's format or by its id, and what
         * these devices do not have is DIERR_UNSUPPORTED.
         */
        GetProperty(device, [guid, header]){
            if (header === 0)
            {
                return DIERR_INVALIDPARAM;
            }
            const property = guid;
            const expected = property === DIPROP.APPDATA ? DIPROPHEADER_SIZE + pointerSize
                : PROPERTY_SIZE.get(property);
            if (expected === undefined)
            {
                return DIERR_UNSUPPORTED;
            }
            const at = header;
            if (guest.u32(at) !== expected || guest.u32(at + 4) !== DIPROPHEADER_SIZE)
            {
                return DIERR_INVALIDPARAM;
            }
            const which = guest.u32(at + 8);
            const how = guest.u32(at + 12);
            const eight = device.version >= 0x0800;
            if (how === DIPH_DEVICE)
            {
                if (which !== 0)
                {
                    return DIERR_INVALIDPARAM;
                }
                switch (property)
                {
                    case DIPROP_BUFFERSIZE:
                        answer32(at + DIPROPDWORD_DATA, device.bufferSize);
                        return DI_OK;
                    // The mode the data format set, or DIPROP_AXISMODE after
                    // it; absolute before either, as Windows answers a mouse
                    // with no format yet (Wine's device8.c test_sys_mouse).
                    case DIPROP_AXISMODE:
                        answer32(at + DIPROPDWORD_DATA, device.kind === MOUSE
                            && (formats.has(device) || axisModeSet.has(device))
                            ? (device.absolute ? DIPROPAXISMODE_ABS : DIPROPAXISMODE_REL)
                            : formats.get(device)?.relative === true
                                ? DIPROPAXISMODE_REL : DIPROPAXISMODE_ABS);
                        return DI_OK;
                    case DIPROP.FFGAIN:
                        answer32(at + DIPROPDWORD_DATA, gains.get(device) ?? 10000);
                        return DI_OK;
                    case DIPROP.USERNAME:
                        if (!eight)
                        {
                            return DIERR_UNSUPPORTED;
                        }
                        guest.fill(at + DIPROPHEADER_SIZE, 0, 2);
                        return DI_NOEFFECT;
                    case DIPROP.SCANCODE:
                    case DIPROP.KEYNAME:
                        // An object's property, asked of the whole device.
                        return eight ? DIERR_INVALIDPARAM : DIERR_UNSUPPORTED;
                    default:
                        return DIERR_UNSUPPORTED;
                }
            }
            if (how === DIPH_BYUSAGE)
            {
                return DIERR_UNSUPPORTED;
            }
            /** @type {import('./devices.js').DeviceObject | undefined} */
            let object;
            if (how === DIPH_BYOFFSET)
            {
                // The offset is the program's, in the format it set.
                const places = formats.get(device)?.places;
                const own = places
                    ? [...places].find(([, place])=>place === which)?.[0] : undefined;
                object = own === undefined ? undefined
                    : objectsOf(device.kind).find(candidate=>candidate.offset === own);
            }
            else if (how === DIPH_BYID)
            {
                const named = objectNamed(device, which, DIPH_BYID);
                object = typeof named === 'number' ? undefined : named;
            }
            else
            {
                return DIERR_INVALIDPARAM;
            }
            if (!object)
            {
                return DIERR_NOTFOUND;
            }
            const axis = (object.type & DIDFT_AXIS) !== 0;
            if (axis && property === DIPROP.GRANULARITY)
            {
                answer32(at + DIPROPDWORD_DATA,
                    object.offset === DIMOUSE_OFS.Z ? WHEEL_DELTA : 1);
                return DI_OK;
            }
            if (axis && property === DIPROP.RANGE)
            {
                answer32(at + DIPROPDWORD_DATA, DIPROPRANGE_NOMIN);
                answer32(at + DIPROPDWORD_DATA + 4, DIPROPRANGE_NOMAX);
                return DI_OK;
            }
            if (device.kind === KEYBOARD && property === DIPROP.SCANCODE)
            {
                if (!eight)
                {
                    return DIERR_UNSUPPORTED;
                }
                answer32(at + DIPROPDWORD_DATA, scanCodeOf(object.offset));
                return DI_OK;
            }
            if (device.kind === KEYBOARD && property === DIPROP.KEYNAME)
            {
                guest.setBytes(at + DIPROPHEADER_SIZE, textBytes(object.name, true));
                return DI_OK;
            }
            return DIERR_UNSUPPORTED;
        },

        /**
         * HRESULT GetDeviceState(DWORD size, LPVOID data)
         *
         * The size is the caller's again, and it has to agree with the format
         * it set: a program that set a mouse format and asks for 256 bytes has
         * a bug, and filling 256 bytes would hide it behind a smashed stack.
         */
        GetDeviceState(device, args){
            const size = args[0];
            const data = args[1];
            if (data === 0)
            {
                return DIERR_INVALIDPARAM;
            }
            if (!stillHeld(device))
            {
                return notHeld(device);
            }
            const wanted = size >>> 0;
            if (device.dataSize !== 0 && wanted !== device.dataSize)
            {
                return DIERR_INVALIDPARAM;
            }

            const format = formats.get(device);
            if (!format)
            {
                return DIERR_INVALIDPARAM;
            }
            // Each object the format asked for, where it asked: an axis a
            // long, a key or a button a byte. What it did not ask for is zero.
            const { from, to, image, view } = layoutOf(format, wanted);
            image.fill(0);
            if (device.kind === KEYBOARD)
            {
                const keys = device.keyboardState();
                for (let index = 0; index < from.length; index++)
                {
                    image[to[index]] = keys[from[index]];
                }
            }
            else
            {
                const state = device.mouseState();
                for (let index = 0; index < from.length; index++)
                {
                    const own = from[index];
                    if (own < DIMOUSE_OFS.BUTTON0)
                    {
                        view.setInt32(to[index], own === DIMOUSE_OFS.X ? state.x
                            : own === DIMOUSE_OFS.Y ? state.y : state.wheel, true);
                    }
                    else
                    {
                        image[to[index]] = state.buttons[own - DIMOUSE_OFS.BUTTON0];
                    }
                }
            }
            if (format.centred !== undefined)
            {
                for (let index = 0; index < format.centred.length; index++)
                {
                    view.setUint32(format.centred[index], 0xffffffff, true);
                }
            }
            guest.setBytes(data, image);
            return DI_OK;
        },

        /**
         * HRESULT GetDeviceData(DWORD size, LPDIDEVICEOBJECTDATA, LPDWORD count,
         *                       DWORD flags)
         *
         * Drains up to `count` events into the array, answering through
         * `count` how many; a null array drains them all the same, which is
         * how a program flushes the buffer. DIGDD_PEEK leaves them where they
         * were.
         */
        GetDeviceData(device, args){
            const entrySize = args[0] >>> 0;
            const array = args[1];
            const count = args[2];
            if (count === 0)
            {
                return DIERR_INVALIDPARAM;
            }
            // Before DirectInput 8 the buffer stays readable once the device
            // is let go of; from 8 it waits, kept, for the next Acquire
            // (Wine's device8.c, test_sys_mouse).
            if (!stillHeld(device) && (device.version >= 0x0800 || lost.has(device)))
            {
                return notHeld(device);
            }
            const withAppData = pointerSize === 8 ? DIDEVICEOBJECTDATA.SIZE_DX8_LONG
                : DIDEVICEOBJECTDATA.SIZE_DX8;
            if (entrySize !== DIDEVICEOBJECTDATA.SIZE && entrySize !== withAppData)
            {
                return DIERR_INVALIDPARAM;
            }
            // A device that was never given a buffer has no events to hand
            // out, which is not the same as having none waiting.
            if (device.bufferSize === 0)
            {
                return DIERR_NOTBUFFERED;
            }

            const asked = guest.u32(count);
            // A null array is still a read: what it would have received is
            // taken out of the buffer, which is how a program flushes it.
            const peek = (args[3] & DIGDD_PEEK) !== 0;
            const overflow = device.takeOverflow();
            const taken = Math.min(asked, device.events.length());
            // An event carries its object's offset in the program's format,
            // and an object the format left out is not reported.
            const format = formats.get(device);
            let told = 0;
            for (let index = 0; index < taken; index++)
            {
                const own = device.events.read(index, EVENT.OFFSET);
                const offset = format ? format.places.get(own) : own;
                if (offset === undefined)
                {
                    continue;
                }
                if (array !== 0)
                {
                    const at = array + told * entrySize;
                    guest.set32(at + DIDEVICEOBJECTDATA.dwOfs, offset);
                    guest.set32(at + DIDEVICEOBJECTDATA.dwData,
                        device.events.read(index, EVENT.DATA));
                    guest.set32(at + DIDEVICEOBJECTDATA.dwTimeStamp,
                        device.events.read(index, EVENT.TIME));
                    guest.set32(at + DIDEVICEOBJECTDATA.dwSequence,
                        device.events.read(index, EVENT.SEQUENCE));
                    if (entrySize === withAppData)
                    {
                        // -1 for an object no DIPROP_APPDATA or action
                        // named, as Windows reports it (Wine's device8.c).
                        // A UINT_PTR of the program's own, eight bytes at 64 bits.
                        guest.setIptr(at + DIDEVICEOBJECTDATA.uAppData,
                            format?.appData?.get(offset) ?? NO_APP_DATA);
                    }
                }
                told++;
            }
            if (!peek)
            {
                device.events.drop(taken);
            }

            answer32(count, told);
            // DirectInput 8 says so; earlier versions drop the oldest quietly.
            return overflow && device.version >= 0x0800 ? DI_BUFFEROVERFLOW : DI_OK;
        },

        /**
         * HRESULT BuildActionMap(LPDIACTIONFORMAT, LPCTSTR user, DWORD flags)
         *
         * Each action whose semantic names an object of this device is mapped
         * to it -- its guidInstance this device, its dwObjID the object, how
         * DIAH_DEFAULT -- unless another device already holds it; an action
         * the program mapped itself is checked against the object it named.
         * DI_NOEFFECT when nothing here answers any of them.
         */
        BuildActionMap(device, [format, , flags]){
            const actions = readActions(format);
            if (!actions)
            {
                return DIERR_INVALIDPARAM;
            }
            const own = guidOfDevice(device);
            const ownBytes = parseGuid(own) ?? new Uint8Array(16);
            let mapped = 0;
            for (let index = 0; index < actions.count; index++)
            {
                const at = actions.at(index);
                // Initializing starts over: what the program said of each
                // action before is dropped with the mapping it had.
                if ((flags & DIDBAM_INITIALIZE) !== 0)
                {
                    answer32(at + ACTION.dwFlags, 0);
                }
                const actionFlags = guest.u32(at + ACTION.dwFlags);
                const holder = guidAt(at + ACTION.guidInstance);
                if ((actionFlags & DIA_APPNOMAP) !== 0)
                {
                    continue;
                }
                if ((actionFlags & DIA_APPMAPPED) !== 0)
                {
                    if (holder === own)
                    {
                        const named = objectNamed(device, guest.u32(at + ACTION.dwObjID),
                            DIPH_BYID);
                        answer32(at + ACTION.dwHow,
                            typeof named === 'number' ? DIAH_ERROR : DIAH_APPREQUESTED);
                        mapped += typeof named === 'number' ? 0 : 1;
                    }
                    continue;
                }
                if (guest.u32(at + ACTION.dwHow) !== DIAH_UNMAPPED && holder !== own
                    && (flags & DIDBAM_INITIALIZE) === 0)
                {
                    continue;
                }
                const object = objectForSemantic(device, guest.u32(at + ACTION.dwSemantic));
                if (!object)
                {
                    continue;
                }
                guest.setBytes(at + ACTION.guidInstance, ownBytes);
                answer32(at + ACTION.dwObjID, object.type);
                answer32(at + ACTION.dwHow, DIAH_DEFAULT);
                mapped++;
            }
            return mapped > 0 ? DI_OK : DI_NOEFFECT;
        },

        /**
         * HRESULT SetActionMap(LPDIACTIONFORMAT, LPCTSTR user, DWORD flags)
         *
         * The device's data format becomes the action map: a dword per action,
         * in the actions' order, each mapped one's object reported at its
         * action's place and with its action's uAppData; the format's buffer
         * size is the device's. Settled while nobody holds the device.
         */
        SetActionMap(device, [format, user, flags], descriptor){
            const actions = readActions(format);
            if (!actions)
            {
                return DIERR_INVALIDPARAM;
            }
            if (device.acquired)
            {
                return DIERR_ACQUIRED;
            }
            const own = guidOfDevice(device);
            /** @type {Map<number, number>} */
            const places = new Map();
            /** @type {Map<number, number>} */
            const appData = new Map();
            for (let index = 0; index < actions.count; index++)
            {
                const at = actions.at(index);
                const how = guest.u32(at + ACTION.dwHow);
                if (how === DIAH_UNMAPPED || (how & DIAH_ERROR) !== 0
                    || guidAt(at + ACTION.guidInstance) !== own)
                {
                    continue;
                }
                const object = objectNamed(device, guest.u32(at + ACTION.dwObjID), DIPH_BYID);
                if (typeof object === 'number' || places.has(object.offset))
                {
                    continue;
                }
                places.set(object.offset, index * 4);
                appData.set(index * 4, guest.ptr(at + ACTION.uAppData));
            }
            const dataSize = actions.count * 4;
            formats.set(device, { dataSize, places, appData });
            // The device is the user's from now on, as EnumDevicesBySemantics
            // tells a program asking whose it is.
            owners.set(/** @type {string} */ (instanceGuids.get(device)),
                readName(user, descriptor?.wide === true) || LOGGED_ON_USER);
            device.setDataSize(dataSize);
            if (actions.bufferSize > 0)
            {
                device.setBufferSize(actions.bufferSize);
            }
            // There is nowhere a user's map is kept, so one forced to be
            // saved is applied and not saved.
            return (flags & DIDSAM_FORCESAVE) !== 0 ? DI_SETTINGSNOTSAVED : DI_OK;
        },

        /**
         * HRESULT Initialize(HINSTANCE, DWORD version, REFGUID)
         *
         * The device becomes the one the GUID names among those of its own
         * kind -- the system device or one of its emulated twins -- as that
         * version makes it.
         */
        Initialize(device, [, version, guid]){
            if (guid === 0)
            {
                return E_POINTER;
            }
            const named = guidAt(guid);
            const kind = KEYBOARD_GUIDS.has(named) ? KEYBOARD
                : MOUSE_GUIDS.has(named) ? MOUSE : null;
            if (kind !== device.kind)
            {
                return DIERR_DEVICENOTREG;
            }
            instanceGuids.set(device, named);
            if ((version >>> 0) !== 0)
            {
                device.setVersion(version >>> 0);
            }
            return DI_OK;
        },

        /** HRESULT GetCapabilities(LPDIDEVCAPS) */
        GetCapabilities(device, [caps], descriptor){
            const size = caps === 0 ? 0 : guest.u32(caps + DIDEVCAPS.dwSize);
            if (size !== DIDEVCAPS.SIZE && size !== DIDEVCAPS.SIZE_DX3)
            {
                return DIERR_INVALIDPARAM;
            }
            if (size === DIDEVCAPS.SIZE)
            {
                // No force feedback, no firmware or hardware to name.
                guest.setBytes(caps + DIDEVCAPS.SIZE_DX3,
                    new Uint8Array(DIDEVCAPS.SIZE - DIDEVCAPS.SIZE_DX3));
            }
            const keyboard = device.kind === KEYBOARD;
            answer32(caps + DIDEVCAPS.dwFlags, DIDC_ATTACHED | DIDC_EMULATED);
            answer32(caps + DIDEVCAPS.dwDevType,
                devTypeOf(device.kind, descriptor?.legacy === true));
            answer32(caps + DIDEVCAPS.dwAxes, keyboard ? 0 : 3);
            answer32(caps + DIDEVCAPS.dwButtons, keyboard ? KEYBOARD_BUTTONS : MOUSE_BUTTONS);
            answer32(caps + DIDEVCAPS.dwPOVs, 0);
            return DI_OK;
        },

        /**
         * HRESULT GetDeviceInfo(LPDIDEVICEINSTANCE)
         *
         * The same description EnumDevices hands a callback, in the width of
         * the interface and with the type GetCapabilities gives.
         *
         * @param {any} device @param {number[]} args
         * @param {{ wide?: boolean, legacy?: boolean }} [descriptor]
         */
        GetDeviceInfo(device, [info], descriptor){
            const wide = descriptor?.wide === true;
            const keyboard = device.kind === KEYBOARD;
            const name = keyboard ? 'Keyboard' : 'Mouse';
            const whole = deviceInstanceBytes(guidOfDevice(device),
                devTypeOf(device.kind, descriptor?.legacy === true), name, name, wide);
            return fillSized(info, whole, wide
                ? [DIDEVICEINSTANCE.SIZE_DX3_W, DIDEVICEINSTANCE.SIZE_W]
                : [DIDEVICEINSTANCE.SIZE_DX3_A, DIDEVICEINSTANCE.SIZE_A]);
        },

        /**
         * HRESULT GetObjectInfo(LPDIDEVICEOBJECTINSTANCE, DWORD obj, DWORD how)
         *
         * @param {any} device @param {number[]} args
         * @param {{ wide?: boolean }} [descriptor]
         */
        GetObjectInfo(device, [info, which, how], descriptor){
            const wide = descriptor?.wide === true;
            /** @type {number[]} */
            const sizes = wide
                ? [DIDEVICEOBJECTINSTANCE.SIZE_DX3_W, DIDEVICEOBJECTINSTANCE.SIZE_W]
                : [DIDEVICEOBJECTINSTANCE.SIZE_DX3_A, DIDEVICEOBJECTINSTANCE.SIZE_A];
            if (info === 0)
            {
                return E_POINTER;
            }
            if (!sizes.includes(guest.u32(info)))
            {
                return DIERR_INVALIDPARAM;
            }
            const found = objectNamed(device, which >>> 0, how >>> 0);
            return typeof found === 'number'
                ? found
                : fillSized(info, objectInstanceBytes(found, wide), sizes);
        },

        /**
         * HRESULT EnumObjects(LPDIENUMDEVICEOBJECTSCALLBACK, LPVOID, DWORD flags)
         *
         * The callback is guest code, run once per object whose type the
         * filter's low byte includes (all of them for DIDFT_ALL), with the
         * caller parked meanwhile -- EnumDevices' shape. Only DIENUM_STOP ends
         * it; any other answer is taken as going on. One structure is written
         * over for each object: it is the callback's to read, not to keep.
         *
         * @param {any} device @param {number[]} args
         * @param {{ wide?: boolean }} [descriptor]
         * @returns {number | Promise<number>}
         */
        EnumObjects(device, [callback, context, flags], descriptor){
            if (callback === 0)
            {
                return DIERR_INVALIDPARAM;
            }
            const types = flags & 0xff;
            const wanted = (flags & DIDFT_ATTRIBUTES) !== 0 ? [] : objectsOf(device.kind)
                .filter(object=>types === 0 || (object.type & types) !== 0);
            const wide = descriptor?.wide === true;
            return listing.run(callback, wide ? DIDEVICEOBJECTINSTANCE.SIZE_W
                : DIDEVICEOBJECTINSTANCE.SIZE_A, wanted, (object, at)=>{
                guest.setBytes(at, objectInstanceBytes(object, wide));
                return [at, context];
            });
        },

        /**
         * HRESULT Poll(void)
         *
         * Nothing to poll: events arrive as they happen, and the device does
         * not claim DIDC_POLLEDDEVICE. Windows answers such a device with
         * DI_NOEFFECT from DirectInput 7 on and DI_OK before it, and a device
         * nobody holds with DIERR_NOTACQUIRED (Wine's joystick8.c).
         */
        Poll(device){
            if (!stillHeld(device))
            {
                return notHeld(device);
            }
            return device.version >= 0x0700 ? DI_NOEFFECT : DI_OK;
        },
    };

    /** The same, the device's row saying after each what holds then. */
    const toldMethods = Object.fromEntries(Object.entries(deviceMethods).map(([name, method])=>
        [name, (/** @type {any} */ device, /** @type {number[]} */ args,
            /** @type {any} */ descriptor)=>
        {
            const answer = method(device, args, descriptor);
            tellRow(device);
            return answer instanceof Promise ? toldLater(answer, device) : answer;
        }]));
    /** Apart, as a call that does not wait makes no closure. @param {Promise<any>} answer @param {any} device */
    const toldLater = (answer, device)=>answer.then(value=>{
        tellRow(device);
        return value;
    });

    // The generation and the width travel with the interface, as they do on
    // the roots: they are what GetCapabilities' device type and the string
    // structures are answered in.
    const deviceInterfaces = ()=>[
        describe(IID_IDirectInputDeviceA, IDIRECTINPUTDEVICE_SLOTS,
            handlersOf(IDIRECTINPUTDEVICE_SLOTS, toldMethods),
            { legacy: true }),
        describe(IID_IDirectInputDeviceW, IDIRECTINPUTDEVICE_SLOTS,
            handlersOf(IDIRECTINPUTDEVICE_SLOTS, toldMethods),
            { legacy: true, wide: true }),
        describe(IID_IDirectInputDevice2A, IDIRECTINPUTDEVICE2_SLOTS,
            handlersOf(IDIRECTINPUTDEVICE2_SLOTS, toldMethods),
            { legacy: true }),
        describe(IID_IDirectInputDevice2W, IDIRECTINPUTDEVICE2_SLOTS,
            handlersOf(IDIRECTINPUTDEVICE2_SLOTS, toldMethods),
            { legacy: true, wide: true }),
        describe(IID_IDirectInputDevice7A, IDIRECTINPUTDEVICE7_SLOTS,
            handlersOf(IDIRECTINPUTDEVICE7_SLOTS, toldMethods),
            { legacy: true }),
        describe(IID_IDirectInputDevice7W, IDIRECTINPUTDEVICE7_SLOTS,
            handlersOf(IDIRECTINPUTDEVICE7_SLOTS, toldMethods),
            { legacy: true, wide: true }),
        describe(IID_IDirectInputDevice8A, IDIRECTINPUTDEVICE8_SLOTS, toldMethods),
        describe(IID_IDirectInputDevice8W, IDIRECTINPUTDEVICE8_SLOTS, toldMethods,
            { wide: true }),
    ].map(described=>({ ...described, methods: described.methods.map(rows.inGuest) }));

    /** @param {string} guid  Whether it names a device this machine has. */
    const isDevice = guid=>KEYBOARD_GUIDS.has(guid) || MOUSE_GUIDS.has(guid);

    /**
     * The interfaces of one generation: a device made by IDirectInput8 is
     * reached as IDirectInputDevice8 and nothing older, one made by an
     * earlier root as the older ones and not as 8 (Wine's device8.c).
     *
     * @param {any} device
     */
    const generationOf = device=>(/** @type {string} */ id)=>
        (id === IID_IDirectInputDevice8A || id === IID_IDirectInputDevice8W)
            === (device.version >= 0x0800);

    /** The GUID each device was made or initialized as. @type {WeakMap<object, string>} */
    const instanceGuids = new WeakMap();

    /**
     * A new object of the device the GUID names, holding the one reference
     * its caller hands out, or null for a GUID that names none.
     *
     * @param {string} guid
     */
    const deviceFor = guid=>{
        if (!isDevice(guid))
        {
            return null;
        }
        const device = /** @type {any} */ (createInputDevice({
            kind: KEYBOARD_GUIDS.has(guid) ? KEYBOARD : MOUSE,
            now,
            cursor,
        }));
        device.offers = generationOf(device);
        device.guestState = ()=>rowOf(device);
        const release = device.release;
        device.release = ()=>{
            const left = release();
            if (left === 0)
            {
                rows.drop(device);
            }
            return left;
        };
        instanceGuids.set(device, guid);
        devices.set(guid, [...liveOf(guid), device]);
        return device;
    };

    /** How many times a program has asked what devices there are. */
    let enumerations = 0;

    /**
     * One DIDEVICEINSTANCE, in the width the interface asked about.
     *
     * @param {number} at @param {string} guid @param {number} devType
     * @param {string} name @param {string} product @param {boolean} wide
     */
    const writeInstance = (at, guid, devType, name, product, wide)=>
        guest.setBytes(at, deviceInstanceBytes(guid, devType, name, product, wide));

    /**
     * Describes the attached devices to a program's own callback, as Windows
     * does.
     *
     * For the class the caller asked (all, pointer or keyboard) each attached
     * device is written into a DIDEVICEINSTANCE in guest memory and the
     * callback is run on it; a callback that answers DIENUM_STOP ends the
     * enumeration there. The callback is guest code, so this runs the guest
     * from inside a host call and returns a promise the bridge parks the
     * caller on -- the same shape the sound seam's enumeration has.
     *
     * @param {number} type @param {number} callback @param {number} context
     * @param {number} flags @param {boolean} wide @param {boolean} legacy
     * @param {boolean} [initialized]  false for a root Initialize has not given a version
     * @returns {number | Promise<number>}
     */
    const enumerate = (type, callback, context, flags, wide, legacy, initialized = true)=>{
        if (callback === 0 || (flags & ~DIEDFL_KNOWN) !== 0 || !isDeviceKind(type))
        {
            return DIERR_INVALIDPARAM;
        }
        if (!initialized)
        {
            return DIERR_NOTINITIALIZED;
        }
        const requested = type >>> 0;
        // A class is 0..4; anything above that names one device type, and the
        // class it belongs to is then "all" with the type filtering.
        const byClass = requested <= DI8DEVCLASS_GAMECTRL;
        const deviceClass = byClass ? requested : DI8DEVCLASS_ALL;
        const deviceType = byClass ? 0 : requested;

        /** @type {{ guid: string, name: string, product: string,
         *           devType: number }[]} */
        const attached = [];
        if (deviceClass === DI8DEVCLASS_ALL || deviceClass === DI8DEVCLASS_POINTER)
        {
            attached.push({
                guid: GUID_SysMouse,
                name: 'Mouse',
                product: 'Mouse',
                devType: devTypeOf(MOUSE, legacy),
            });
        }
        if (deviceClass === DI8DEVCLASS_ALL || deviceClass === DI8DEVCLASS_KEYBOARD)
        {
            attached.push({
                guid: GUID_SysKeyboard,
                name: 'Keyboard',
                product: 'Keyboard',
                devType: devTypeOf(KEYBOARD, legacy),
            });
        }

        enumerations++;
        // Nothing here can rumble, so a force-feedback request matches
        // nothing: the guid a device would name its driver by is null.
        const offers = (flags & DIEDFL_FORCEFEEDBACK) !== 0 ? [] : attached.filter(offer=>
            deviceType === 0 || (offer.devType & 0xff) === deviceType);
        return listing.run(callback, wide ? DIDEVICEINSTANCE.SIZE_W
            : DIDEVICEINSTANCE.SIZE_A, offers, (offer, at)=>{
            writeInstance(at, offer.guid, offer.devType, offer.name,
                offer.product, wide);
            return [at, context];
        });
    };

    /** @type {Record<string, (target: any, args: number[], descriptor?: any) => any>} */
    const rootMethods = {
        /**
         * HRESULT CreateDevice(REFGUID, LPDIRECTINPUTDEVICE*, LPUNKNOWN)
         *
         * What comes back is the device interface the root is declared with:
         * IDirectInputDevice8 from IDirectInput8, IDirectInputDevice from
         * every earlier root, each in the root's width. A program holding an
         * IDirectInput8 calls Poll at slot 25 of what it is given without
         * asking for anything, so the shorter table is a call past its end.
         *
         * @param {any} root @param {number[]} args
         * @param {{ wide?: boolean, legacy?: boolean }} [descriptor]
         */
        CreateDevice(root, [guid, out], descriptor){
            if (out === 0)
            {
                return E_POINTER;
            }
            if (guid === 0)
            {
                answerPtr(out, 0);
                return E_POINTER;
            }
            if (!root.initialized)
            {
                answerPtr(out, 0);
                return DIERR_NOTINITIALIZED;
            }
            const device = deviceFor(guidAt(guid));
            if (!device)
            {
                answerPtr(out, 0);
                return DIERR_DEVICENOTREG;
            }
            const wide = descriptor?.wide === true;
            const id = descriptor?.legacy === false
                ? (wide ? IID_IDirectInputDevice8W : IID_IDirectInputDevice8A)
                : (wide ? IID_IDirectInputDeviceW : IID_IDirectInputDeviceA);
            device.setVersion(root.version);
            answerPtr(out, publisher.publish(device, deviceInterfaces(), id));
            return DI_OK;
        },

        /**
         * HRESULT CreateDeviceEx(REFGUID, REFIID, LPVOID*, LPUNKNOWN)
         *
         * The extra argument is which interface to hand back. It is honoured
         * rather than ignored: a program asking for IDirectInputDevice8 and
         * given an IDirectInputDevice calls slot 20 of a table with fifteen.
         */
        CreateDeviceEx(root, [guid, iid, out]){
            if (out === 0 || guid === 0 || iid === 0)
            {
                return DIERR_INVALIDPARAM;
            }
            if (!root.initialized)
            {
                answerPtr(out, 0);
                return DIERR_NOTINITIALIZED;
            }
            const device = deviceFor(guidAt(guid));
            if (!device)
            {
                answerPtr(out, 0);
                return DIERR_DEVICENOTREG;
            }
            const wanted = guidAt(iid);
            device.setVersion(root.version);
            const pointer = publisher.publish(device, deviceInterfaces(), wanted);
            if (pointer === 0)
            {
                answerPtr(out, 0);
                return 0x80004002 | 0; // E_NOINTERFACE
            }
            answerPtr(out, pointer);
            return DI_OK;
        },

        /**
         * HRESULT EnumDevices(DWORD, LPDIENUMDEVICESCALLBACK, LPVOID, DWORD)
         *
         * The callback is guest code and the instance structure is written in
         * the width of the vtable the call arrived on, which is the one thing
         * the descriptor carries that the arguments do not. A DI8 interface
         * answers with DI8DEVTYPE_* and a pre-8 one with DIDEVTYPE_*, as the
         * version the program created the object with decides.
         *
         * @param {any} root
         * @param {number[]} args
         * @param {{ wide?: boolean, legacy?: boolean }} descriptor
         */
        EnumDevices(root, args, descriptor){
            const [type, callback, context, flags] = args;
            return enumerate(
                type >>> 0, callback, context, flags >>> 0,
                descriptor?.wide === true, descriptor?.legacy === true, root.initialized);
        },

        /**
         * HRESULT EnumDevicesBySemantics(LPCTSTR user, LPDIACTIONFORMAT,
         *     LPDIENUMDEVICESBYSEMANTICSCB, LPVOID, DWORD flags)
         *
         * Each attached device is made and handed to the program's callback
         * with how the actions map to it and how many devices are still to
         * come; the program keeps one by taking a reference of its own, since
         * the one it was handed with is let go of after the callback.
         *
         * @param {any} root @param {number[]} args
         * @param {{ wide?: boolean }} descriptor
         */
        EnumDevicesBySemantics(root, [user, format, callback, context, flags], descriptor){
            const actions = readActions(format);
            if (!actions || callback === 0
                || guidAt(format + ACTION_FORMAT.guidActionMap) === GUID_NULL)
            {
                return DIERR_INVALIDPARAM;
            }
            if ((flags & DIEDBSFL_FORCEFEEDBACK) !== 0)
            {
                return DI_OK;
            }
            const wide = descriptor?.wide === true;
            const semantics = Array.from({ length: actions.count },
                (_, index)=>guest.u32(actions.at(index) + ACTION.dwSemantic));
            // Which devices, by whose they are (Wine's dinput.c
            // test_EnumDevicesBySemantics): a user's own are those a
            // SetActionMap gave that user -- any user's, when none is named --
            // and the available ones those nobody has.
            const asked = readName(user, wide);
            const mine = (/** @type {string} */ guid)=>{
                const owner = owners.get(guid);
                return owner !== undefined && (asked === '' || owner === asked);
            };
            const free = (/** @type {string} */ guid)=>!owners.has(guid);
            const wanted = (/** @type {string} */ guid)=>{
                switch (flags & (DIEDBSFL_THISUSER | DIEDBSFL_AVAILABLEDEVICES))
                {
                    case DIEDBSFL_THISUSER: return mine(guid);
                    case DIEDBSFL_AVAILABLEDEVICES: return free(guid);
                    case DIEDBSFL_THISUSER | DIEDBSFL_AVAILABLEDEVICES:
                        return mine(guid) || free(guid);
                    default: return true;
                }
            };
            const offers = /** @type {const} */ ([
                { guid: GUID_SysKeyboard, kind: KEYBOARD, name: 'Keyboard' },
                { guid: GUID_SysMouse, kind: MOUSE, name: 'Mouse' },
            ]).filter(offer=>wanted(offer.guid));
            enumerations++;
            // Each made as its turn comes, and let go of once the callback had it.
            const attached = function*(){
                for (const [index, offer] of offers.entries())
                {
                    const device = /** @type {any} */ (deviceFor(offer.guid));
                    device.setVersion(root.version);
                    try
                    {
                        yield { offer, device, left: offers.length - 1 - index };
                    }
                    finally
                    {
                        device.release();
                    }
                }
            };
            return listing.run(callback, wide ? DIDEVICEINSTANCE.SIZE_W
                : DIDEVICEINSTANCE.SIZE_A, attached(),
            ({ offer, device, left }, at)=>{
                writeInstance(at, offer.guid,
                    devTypeOf(offer.kind, false), offer.name, offer.name, wide);
                const pointer = publisher.publish(device, deviceInterfaces(),
                    wide ? IID_IDirectInputDevice8W : IID_IDirectInputDevice8A);
                const mapped = semantics.some(semantic=>objectForSemantic(device, semantic));
                return [at, pointer, mapped ? DIEDBS_MAPPEDPRI1 : 0, left, context];
            });
        },

        /** HRESULT GetDeviceStatus(REFGUID) */
        GetDeviceStatus(root, [guid]){
            if (guid === 0)
            {
                return E_POINTER;
            }
            if (!root.initialized)
            {
                return DIERR_NOTINITIALIZED;
            }
            return isDevice(guidAt(guid)) ? DI_OK : DIERR_DEVICENOTREG;
        },

        /**
         * HRESULT RunControlPanel(HWND, DWORD)
         *
         * There is no control panel to show; what can be refused is.
         */
        RunControlPanel(root, [owner, flags]){
            if ((owner >>> 0) !== 0 && windowKind?.(owner >>> 0) === null)
            {
                return E_HANDLE;
            }
            if ((flags >>> 0) !== 0)
            {
                return DIERR_INVALIDPARAM;
            }
            return root.initialized ? DI_OK : DIERR_NOTINITIALIZED;
        },
        /**
         * HRESULT Initialize(HINSTANCE, DWORD version)
         *
         * Refused as creation refuses, and checked again each time: a version
         * already taken does not make a bad one good.
         */
        Initialize(root, [instance, version]){
            const refused = versionRefusal(instance, version, root.eight);
            if (refused !== DI_OK)
            {
                return refused;
            }
            root.version = version >>> 0;
            root.initialized = true;
            return DI_OK;
        },
        /** HRESULT FindDevice(REFGUID, LPCSTR, LPGUID) */
        FindDevice(){
            return DIERR_DEVICENOTREG;
        },
    };

    // A root before 8 is one object with two tables, the ANSI and the wide
    // IDirectInput7; each earlier generation's pointer is the same table, which
    // holds its methods first, and the wide one is the object's IUnknown.
    const legacyA = describe(IID_IDirectInput7A, IDIRECTINPUT7_SLOTS,
        handlersOf(IDIRECTINPUT7_SLOTS, rootMethods),
        { legacy: true });
    const legacyW = describe(IID_IDirectInput7W, IDIRECTINPUT7_SLOTS,
        handlersOf(IDIRECTINPUT7_SLOTS, rootMethods),
        { legacy: true, wide: true, identity: true });
    /** @param {string} id @param {any} table */
    const sameAs = (id, table)=>({ ...table, id, sharedWith: table.id, identity: false });
    const legacyRootInterfaces = [
        sameAs(IID_IDirectInputA, legacyA), sameAs(IID_IDirectInput2A, legacyA), legacyA,
        sameAs(IID_IDirectInputW, legacyW), sameAs(IID_IDirectInput2W, legacyW), legacyW,
    ];
    const rootInterfaces8 = [
        describe(IID_IDirectInput8A, IDIRECTINPUT8_SLOTS,
            handlersOf(IDIRECTINPUT8_SLOTS, rootMethods)),
        describe(IID_IDirectInput8W, IDIRECTINPUT8_SLOTS,
            handlersOf(IDIRECTINPUT8_SLOTS, rootMethods), { wide: true }),
    ];
    const isRootOf = (/** @type {string} */ id, /** @type {boolean} */ eight)=>
        (eight ? rootInterfaces8 : legacyRootInterfaces).some(entry=>entry.id === id);
    // A root a program already holds also answers as the joystick
    // configuration interface; the configuration it would change is none
    // here, so each method is the not-implemented answer.
    const joyConfigInterface = describe(IID_IDirectInputJoyConfig8,
        IDIRECTINPUTJOYCONFIG8_SLOTS, {});

    /**
     * A new DirectInput object, as each creation call makes on Windows. It
     * remembers the version the program asked for: the devices it makes
     * answer as that version does.
     *
     * It counts its references as one object whichever interface each came
     * through, and the devices it made take none a program can see: Wine's
     * dinput tests release it to zero while a device is still held, and the
     * device goes on answering, since it keeps what it needs of its own.
     *
     * @param {Object} request
     * @param {number} request.instance
     * @param {number} request.version
     * @param {string} request.id
     * @param {number} request.out
     * @param {number} request.outer
     * @param {boolean} request.eight  DirectInput8Create's rather than an earlier call's.
     * @param {boolean} [request.initialized]  False for one a class factory makes,
     *        which takes its version from Initialize, so none is checked now.
     */
    const create = ({ instance, version, id, out, outer, eight, initialized = true })=>{
        if (wholeAddress(out) === 0)
        {
            return E_POINTER;
        }
        if (!isRootOf(id, eight))
        {
            answerPtr(out, 0);
            return DIERR_NOINTERFACE;
        }
        // Asked to be part of another object, Windows makes nothing and
        // says so only through the pointer it leaves null.
        if (wholeAddress(outer) !== 0)
        {
            answerPtr(out, 0);
            return DI_OK;
        }
        const refused = initialized ? versionRefusal(instance, version, eight) : DI_OK;
        if (refused !== DI_OK)
        {
            answerPtr(out, 0);
            return refused;
        }
        let references = 1;
        const root = {
            version: version >>> 0,
            // One a class factory made answers DIERR_NOTINITIALIZED until
            // Initialize gives it a version (Wine's dinput.c test_CoCreateInstance).
            initialized,
            eight,
            addRef: ()=>++references,
            release: ()=>(references = Math.max(0, references - 1)),
            get destroyed(){
                return references === 0;
            },
        };
        const pointer = publisher.publish(root,
            eight ? [...rootInterfaces8, joyConfigInterface] : legacyRootInterfaces, id);
        answerPtr(out, pointer);
        return pointer === 0 ? DIERR_NOINTERFACE : DI_OK;
    };

    /**
     * The class object CoCreateInstance reaches through a DirectInput class's
     * InprocServer32 key: its objects are made as the creation calls make
     * them, without a version, and wait for Initialize.
     */
    const factoryInterfaces = [describe(IID_IClassFactory, ICLASSFACTORY_SLOTS, {
        /** HRESULT CreateInstance(IUnknown *outer, REFIID, void **ppv) */
        CreateInstance(factory, [outer, iid, out]){
            if (out === 0)
            {
                return E_POINTER;
            }
            answerPtr(out, 0);
            if (outer !== 0)
            {
                return CLASS_E_NOAGGREGATION;
            }
            const asked = iid === 0 ? '' : guidAt(iid);
            // IUnknown is the first interface of the object's generation.
            const id = asked === IID_IUNKNOWN
                ? (factory.eight ? IID_IDirectInput8A : IID_IDirectInputA) : asked;
            return create({ instance: 0, version: 0, id, out, outer: 0, eight: factory.eight,
                initialized: false });
        },
        /** HRESULT LockServer(BOOL): nothing here is unloaded to be kept. */
        LockServer: ()=>DI_OK,
    })];

    /**
     * HRESULT DllGetClassObject(REFCLSID, REFIID, LPVOID *ppv), for the one
     * class a library makes.
     *
     * @param {string} served  The library's class.
     * @param {boolean} eight
     */
    const classObject = (served, eight)=>({
        sig: 'HRESULT DllGetClassObject(REFCLSID rclsid, REFIID riid, LPVOID *ppv)',
        /** @param {number[]} args */
        handler: ([clsid, iid, out])=>{
            if (wholeAddress(out) === 0)
            {
                return E_POINTER;
            }
            answerPtr(out, 0);
            if (wholeAddress(clsid) === 0 || guidAt(clsid) !== served)
            {
                return CLASS_E_CLASSNOTAVAILABLE;
            }
            const wanted = wholeAddress(iid) === 0 ? '' : guidAt(iid);
            if (wanted !== IID_IClassFactory && wanted !== IID_IUNKNOWN)
            {
                return DIERR_NOINTERFACE;
            }
            let references = 1;
            const factory = {
                eight,
                addRef: ()=>++references,
                release: ()=>(references = Math.max(0, references - 1)),
                get destroyed(){
                    return references === 0;
                },
            };
            answerPtr(out, publisher.publish(factory, factoryInterfaces,
                wanted === IID_IUNKNOWN ? IID_IClassFactory : wanted));
            return DI_OK;
        },
    });

    return {
        publisher,

        /**
         * Feeds one event to whichever device it belongs to.
         *
         * This is the layer's whole input side: whoever is driving the machine
         * -- a browser listener, a test, a replay -- calls it, and nothing here
         * knows or cares which. An event for a device no program has created
         * is dropped, because there is nowhere to keep it that a later
         * CreateDevice would look.
         *
         * @param {import('./devices.js').InputEvent} event
         */
        post(event){
            // The system device and its emulated twins all hear the keyboard,
            // or the mouse, each taking it as its own state allows.
            const guids = event.kind === 'key' ? KEYBOARD_GUIDS : MOUSE_GUIDS;
            let taken = false;
            for (const device of [...guids].flatMap(liveOf))
            {
                const keyed = event.scanned !== undefined && device?.version >= 0x0800
                    ? { ...event, code: event.scanned } : event;
                if (keyed.kind === 'key' && keyed.code === 0)
                {
                    // No key of its own, but input it heard all the same.
                    if (device?.acquired && device.notifyEvent !== 0)
                    {
                        signal?.(device.notifyEvent);
                    }
                    continue;
                }
                if (!device || device.destroyed || !device.post(keyed))
                {
                    continue;
                }
                tellRow(device);
                taken = true;
                if (device.notifyEvent !== 0)
                {
                    signal?.(device.notifyEvent);
                }
            }
            return taken;
        },

        /**
         * The newest live object of a device, for a caller outside the
         * program that reads its state.
         *
         * @param {string} guid
         */
        device: guid=>liveOf(guid).at(-1) ?? null,

        /**
         * Whether a program holds this device exclusively right now: acquired
         * at a cooperative level with DISCL_EXCLUSIVE. While it does, the
         * device's input reaches the program through DirectInput alone --
         * Windows takes it as raw input with RIDEV_NOLEGACY, and the window's
         * own mouse or key messages stop, so one click is not read twice.
         *
         * @param {'keyboard' | 'mouse'} kind
         */
        exclusive(kind){
            return liveOf(kind === KEYBOARD ? GUID_SysKeyboard : GUID_SysMouse)
                .some(device=>device.exclusive && stillHeld(device));
        },

        libraries: {
            'DINPUT.dll': {
                DirectInputCreateA: {
                    sig: 'HRESULT DirectInputCreateA(HINSTANCE, DWORD version, LPDIRECTINPUTA*, '
                        + 'LPUNKNOWN)',
                    /** @param {number[]} args */
                    handler: ([instance, version, out, outer])=>create(
                        { instance, version, id: IID_IDirectInputA, out, outer, eight: false }),
                },
                DirectInputCreateW: {
                    sig: 'HRESULT DirectInputCreateW(HINSTANCE, DWORD version, LPDIRECTINPUTA*, '
                        + 'LPUNKNOWN)',
                    /** @param {number[]} args */
                    handler: ([instance, version, out, outer])=>create(
                        { instance, version, id: IID_IDirectInputW, out, outer, eight: false }),
                },
                /**
                 * The interface the caller names is the one it gets, for the
                 * reason CreateDeviceEx honours its own: handing back a shorter
                 * vtable than it expects is a jump off the end of one. One that
                 * is no IDirectInput before 8 is refused before anything else
                 * is looked at, the pointer left as it was.
                 */
                DirectInputCreateEx: {
                    sig: 'HRESULT DirectInputCreateEx(HINSTANCE, DWORD, REFIID, LPVOID*, '
                        + 'LPUNKNOWN)',
                    /** @param {number[]} args */
                    handler: ([instance, version, iid, out, outer])=>{
                        const id = wholeAddress(iid) === 0 ? '' : guidAt(iid);
                        return isRootOf(id, false)
                            ? create({ instance, version, id, out, outer, eight: false })
                            : DIERR_NOINTERFACE;
                    },
                },
                DllGetClassObject: classObject(CLSID_DirectInput, false),
                DllCanUnloadNow: { sig: 'HRESULT DllCanUnloadNow(void)', handler: ()=>DI_OK },
            },
            'DINPUT8.dll': {
                DirectInput8Create: {
                    sig: 'HRESULT DirectInput8Create(HINSTANCE, DWORD, REFIID, LPVOID*, LPUNKNOWN)',
                    /** @param {number[]} args */
                    handler: ([instance, version, iid, out, outer])=>create({
                        instance, version, id: wholeAddress(iid) === 0 ? '' : guidAt(iid), out,
                        outer, eight: true,
                    }),
                },
                DllGetClassObject: classObject(CLSID_DirectInput8, true),
                DllCanUnloadNow: { sig: 'HRESULT DllCanUnloadNow(void)', handler: ()=>DI_OK },
            },
        },

        diagnostics: ()=>({
            devices: [...devices.keys()].flatMap(guid=>liveOf(guid).map(device=>({
                guid,
                kind: device.kind,
                acquired: device.acquired,
                buffered: device.bufferSize,
                queued: device.queued,
            }))),
            // The same, flat, where a report drops the list: each device's
            // kind, whether the program holds it, and what waits in its buffer.
            held: [...devices.keys()].flatMap(liveOf).map(device=>{
                const level = cooperation.get(device);
                const answer = acquireAnswers.get(device);
                return `${device.kind}:${device.acquired ? 'acquired' : 'not acquired'}`
                    + `:${device.queued ?? 0}`
                    + (level ? `:window ${level.window.toString(16)}`
                        + `${level.background ? ' background' : ' foreground'}`
                        + `${device.exclusive ? ' exclusive' : ''}` : ':no level')
                    + (answer === undefined ? '' : `:acquire ${(answer >>> 0).toString(16)}`);
            }).join(' '),
            foreground: foreground?.()?.toString(16) ?? 'unknown',
            published: publisher.count(),
            // Reads of a buffer with nothing in it that the guest answered.
            emptyInGuest: rows.answered(),
            // How often a program asked what devices there are. A program that
            // enumerates and then creates nothing is the question this answers.
            enumerations,
        }),
    };
}
