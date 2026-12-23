/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The installation engine's shape, apart from the actions that use it: the
 * standard actions and the custom ones each take an engine, and neither file
 * may lean on the other for what one is.
 */

/**
 * What an installation needs from outside: the volume and the registry, the
 * user interface, and running the program's own code.
 *
 * @typedef {Object} EngineHost
 * @property {any} files   The volume, as kernel32's file calls see it.
 * @property {import('../kernel32/vfs.js').ProgramMemory} memory
 *           The process's heap and memory, where a file the installer reads to parse
 *           (`vfs.js` withFile) is put.
 * @property {import('./registration.js').Hive} hive
 * @property {ReturnType<typeof import('./registration.js').createRegistration>} registration
 * @property {(type: number, record: import('./record.js').Record)
 *     => number | Promise<number>} message
 *           A message for the user interface; its answer (an IDOK...) or 0.
 * @property {(session: import('./session.js').Session, deferred: string | null)
 *     => number} openHandle
 *           A handle a custom action is given; a deferred one sees only its data.
 * @property {(handle: number) => void} closeHandle
 * @property {(path: string, entry: string, args: number[]) => Promise<number | null>} callDll
 *           Loads a library, calls an export stdcall and frees it; null when it is not there.
 * @property {(path: string, entry: string, args: number[])
 *     => Promise<{ done: Promise<number | null>, stop: () => void,
 *         free: () => Promise<unknown> } | null>} startDll
 *           The same on a thread of its own, which goes on while this returns: the answer when it
 *           ends, a way to end it, and the library freed when the installation asks -- where its
 *           own thread stands still. Null when it cannot be started.
 * @property {(commandLine: string, directory: string | null, wait: boolean)
 *     => Promise<number | null>} runExe
 *           Starts a program; its exit code when waited for, null when it could not start.
 * @property {(commandLine: string, directory: string | null)
 *     => Promise<{ settle: () => Promise<number> } | null>} [startExe]
 *           Starts one that runs beside the installation: `settle` waits for it and answers its
 *           exit code. Null when it could not start.
 * @property {(path: string, helpDir: string | null) => Promise<number | null>} [registerTypeLib]
 *     oleaut32's registration of a type library file, as RegisterTypeLib makes it; its
 *     HRESULT, or null with no oleaut32 to ask.
 * @property {(libId: string, major: number, minor: number, language: number)
 *     => Promise<number | null>} [unregisterTypeLib]
 * @property {(kind: 'storage' | 'path' | 'product', source: string, commandLine: string)
 *     => Promise<number>} [installNested]
 *     A nested installation: a package stored in this one, one beside its source, or an
 *     installed product; answers as MsiInstallProduct does.
 * @property {(packagePath: string, folder: string) => Promise<string | null>} [cachePackage]
 *     The package copied where the machine keeps installed packages; its path, or null.
 * @property {(productCode: string, features: string) => Promise<number>} [removeProduct]
 *     Another installed product's removal, from the package the machine kept for it.
 * @property {(path: string) => Promise<string | null>} [fileVersion]
 *     A file's version resource's version, "1.2.3.4"; null for a file without one.
 * @property {() => Promise<import('./database.js').Database | null>} [sourcePackage]
 *     The package the product was installed from, found through its source list, for
 *     what the machine's own copy of it left out.
 * @property {(productCode: string, folder: string) => Promise<void>} [registerPatches]
 *     Records the patches the installation applied -- each new one kept in the machine's
 *     Installer folder -- and forgets the ones it removed.
 * @property {(old: Uint8Array, delta: Uint8Array,
 *     output: import('../../../system/byte-range.js').ByteRange)
 *     => { code: number, bytes: Uint8Array | null }} [applyDelta]
 *     The Patch API's application of a delta to the file it was made against, at once,
 *     the new file made in `output`.
 * @property {(script: { language: 'jscript' | 'vbscript', text: string, entry: string | null,
 *     data: string | null, action: string }) => Promise<number>} [runScript]
 *     A script custom action run with the Session object; its answer as a library's.
 * @property {(api: string, detail: string, severity?: 'loss') => void} [divergence]
 * @property {(text: string) => void} [log]
 */

/**
 * What an installation changed, to be undone (`rollback.js`).
 *
 * @typedef {Object} Rollback
 * @property {(what: string, undo: () => unknown) => void} step  Work an undoing does, last
 *     first; `what` is said where it fails.
 * @property {(path: string) => void} created  A file made past the recorder.
 * @property {() => Promise<void>} undo  Everything back as it was.
 * @property {() => void} settle  The changes stay: what was kept to undo them goes.
 */

/**
 * @typedef {Object} Engine
 * @property {import('./session.js').Session} session
 * @property {unknown} thread  Whose call the installation answers, where its libraries run.
 * @property {EngineHost} host
 * @property {Set<string>} ran   Custom actions that ran, for the once-only kinds.
 * @property {boolean} executing  In the execute sequence rather than the UI one.
 * @property {Rollback | null} [rollback]  What is changed, to be
 *     undone, from InstallInitialize until InstallFinalize.
 * @property {{ run: () => Promise<number> }[]} commit  Commit custom actions, after the script.
 * @property {{ name: string, wait: boolean, over: boolean, done: Promise<number | null>,
 *     stop: () => void, finish?: () => Promise<unknown>,
 *     settle?: () => Promise<number | null> }[]} async  Library actions and programs that run
 *     beside the installation, until it is over; `finish` gives back what one held, and a
 *     program is waited for by its `settle` rather than `done`.
 */

export {};
