/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * rollback - what an installation changes between InstallInitialize and InstallFinalize,
 * written down as it is done, so that one that fails or is cancelled leaves the machine as
 * it was. The engine's volume, registry and registration are stood in for by ones that
 * record; a file about to be replaced or removed is moved into its drive's Config.Msi, as
 * Windows Installer keeps one. What a custom action's own code changes is not seen: a
 * package undoes that with a rollback action.
 */

import { createRegistration, removeKeyTree } from './registration.js';

/** Where a drive's replaced files stand until the installation is over. */
const KEPT_FOLDER = 'Config.Msi';

/**
 * The volume as a recorder: every change through it adds the step that undoes it.
 *
 * @param {any} files @param {import('./engine.js').Rollback['step']} step
 * @param {(detail: string) => void} lost  A file that could not be kept.
 */
function recordFiles(files, step, lost){
    /** The paths whose first state is known. @type {Set<string>} */
    const known = new Set();
    /** @type {string[]} */
    const kept = [];
    /** The folders made here to keep files in. @type {Set<string>} */
    const folders = new Set();
    /** @param {string} path */
    const thereIs = path=>{
        const stat = files.stat(path);
        return stat && stat.exists !== false ? stat : null;
    };
    /** Takes a file away, whatever its attributes; throws where it stays. @param {string} path */
    const takeAway = path=>{
        if (thereIs(path))
        {
            files.setAttributes?.(path, null);
            if (files.remove(path) === false)
            {
                throw new Error('it cannot be removed');
            }
        }
    };
    /**
     * A file before its first change: moved aside where it exists, to be
     * removed where it does not. The kept path, or null.
     *
     * @param {string} path @returns {string | null}
     */
    const before = path=>{
        const name = path.toLowerCase();
        const stat = thereIs(path);
        if (known.has(name) || stat?.isDirectory)
        {
            return null;
        }
        known.add(name);
        if (!stat)
        {
            step(`the new file ${path}`, ()=>takeAway(path));
            return null;
        }
        const folder = `${path.slice(0, 3)}${KEPT_FOLDER}`;
        if (!thereIs(folder))
        {
            files.mkdir(folder);
            folders.add(folder);
        }
        const aside = `${folder}\\${(kept.length + 1).toString(16)}`
            + `${Math.floor(Math.random() * 0x100000000).toString(16)}.rbf`;
        let moved = false;
        try
        {
            moved = files.rename(path, aside) === true;
        }
        catch (e){
            // A bundle's file whose blocks are not on this device cannot be moved at once.
            if (/** @type {{ code?: string }} */ (e)?.code !== 'BLOCK_MISS')
            {
                throw e;
            }
        }
        if (!moved)
        {
            lost(`${path} is changed with no copy kept to put back`);
            return null;
        }
        kept.push(aside);
        step(`${path}, kept as ${aside}`, ()=>{
            // Put back already where the open that would have replaced it was refused.
            if (!thereIs(aside))
            {
                return;
            }
            // The last copy there is, until it stands in its place again.
            kept.splice(kept.indexOf(aside), 1);
            takeAway(path);
            if (files.rename(aside, path) !== true)
            {
                throw new Error('it cannot be moved back');
            }
        });
        return aside;
    };
    const recorder = Object.assign(Object.create(files), {
        /** @param {string} path @param {any} options */
        open: (path, options)=>{
            const aside = options?.write ? before(path) : null;
            const node = files.open(path, options);
            if (!node && aside)
            {
                files.rename(aside, path);
                known.delete(path.toLowerCase());
            }
            return node;
        },
        /** @param {string} path */
        remove: path=>{
            const directory = thereIs(path)?.isDirectory;
            if (before(path))
            {
                return true;
            }
            const removed = files.remove(path);
            if (removed && directory)
            {
                step(`the folder ${path}`, ()=>files.mkdir(path));
            }
            return removed;
        },
        /** @param {string} path @param {any[]} rest */
        mkdir: (path, ...rest)=>{
            const missing = !thereIs(path);
            const made = files.mkdir(path, ...rest);
            if (missing)
            {
                // Refused where something else has put a file in it since.
                step(`the new folder ${path}`, ()=>files.remove(path));
            }
            return made;
        },
        /** @param {string} from @param {string} to @param {any[]} rest */
        rename: (from, to, ...rest)=>{
            before(to);
            const renamed = files.rename(from, to, ...rest);
            if (renamed === true)
            {
                step(`${from}, moved to ${to}`, ()=>{
                    if (files.rename(to, from) !== true)
                    {
                        throw new Error('it cannot be moved back');
                    }
                });
                // Another file than the one known: an installation within this one drops
                // what it kept, which is what this one puts back.
                known.delete(to.toLowerCase());
                known.delete(from.toLowerCase());
            }
            return renamed;
        },
        /** @param {string} path @param {number | null} attributes */
        setAttributes: (path, attributes)=>{
            const old = thereIs(path)?.attributes ?? null;
            step(`the attributes of ${path}`, ()=>files.setAttributes?.(path, old));
            return files.setAttributes?.(path, attributes);
        },
    });
    return {
        files: recorder,
        /** The files kept go, with the folders made for them. */
        forget: ()=>{
            for (const path of kept.splice(0))
            {
                if (thereIs(path))
                {
                    files.setAttributes?.(path, null);
                    files.remove(path);
                }
            }
            for (const folder of folders)
            {
                files.remove(folder);
            }
            folders.clear();
        },
    };
}

/**
 * The registry as a recorder.
 *
 * @param {any} hive @param {import('./engine.js').Rollback['step']} step
 */
function recordHive(hive, step){
    /** What a removed key was made again as: another object. @type {Map<any, any>} */
    const again = new Map();
    /** @param {any} key @returns {any} */
    const standing = key=>(again.has(key) ? standing(again.get(key)) : key);
    /** @param {any} key @param {string} name */
    const valueBefore = (key, name)=>{
        const old = hive.getValue(key, name);
        step(`the registry value "${name}"`, ()=>(old
            ? hive.setValue(standing(key), old.name, old.type, old.data, true)
            : hive.deleteValue(standing(key), name)));
    };
    return Object.assign(Object.create(hive), {
        /** @param {any} key @param {string | null} [path] @param {any[]} rest */
        create: (key, path, ...rest)=>{
            const parts = (path ?? '').split('\\').filter(Boolean);
            const depth = parts.findIndex((_, index)=>
                !hive.open(key, parts.slice(0, index + 1).join('\\')));
            const made = hive.create(key, path, ...rest);
            if (depth >= 0)
            {
                step(`the new registry key ${path}`, ()=>removeKeyTree(hive, standing(key),
                    parts.slice(0, depth + 1).join('\\')));
            }
            return made;
        },
        /** @param {any} key @param {string} name @param {any[]} rest */
        setValue: (key, name, ...rest)=>{
            valueBefore(key, name);
            return hive.setValue(key, name, ...rest);
        },
        /** @param {any} key @param {string} name */
        deleteValue: (key, name)=>{
            valueBefore(key, name);
            return hive.deleteValue(key, name);
        },
        /** @param {any} key @param {string | null} [path] */
        remove: (key, path)=>{
            const doomed = hive.open(key, path);
            const values = doomed ? [...hive.values(doomed)] : [];
            const keyClass = doomed ? hive.classOf(doomed) : '';
            const answer = hive.remove(key, path);
            if (answer === 'deleted')
            {
                step(`the registry key ${path}`, ()=>{
                    const made = hive.create(standing(key), path, keyClass).key;
                    again.set(doomed, made);
                    for (const { name, type, data } of values)
                    {
                        hive.setValue(made, name, type, data, true);
                    }
                });
            }
            return answer;
        },
    });
}

/**
 * Begins recording what an installation's engine changes: its volume, registry and
 * registration are the recorders until the changes are undone or settled.
 *
 * @param {import('./engine.js').EngineHost} host
 * @returns {import('./engine.js').Rollback}
 */
export function beginRollback(host){
    const { files, hive, registration } = host;
    /** @type {{ what: string, undo: () => unknown }[]} */
    const steps = [];
    /** @type {import('./engine.js').Rollback['step']} */
    const step = (what, undo)=>void steps.push({ what, undo });
    const volume = recordFiles(files, step, detail=>host.divergence?.('MSI', detail));
    host.files = volume.files;
    host.hive = recordHive(hive, step);
    host.registration = createRegistration(host.hive);
    const release = ()=>Object.assign(host, { files, hive, registration });
    return {
        step,
        created: path=>step(`the new file ${path}`, ()=>files.remove(path)),
        undo: async()=>{
            release();
            // Each on its own: what one cannot put back is said, and the rest goes on.
            for (const { what, undo } of steps.splice(0).reverse())
            {
                try
                {
                    await undo();
                }
                catch (e){
                    host.divergence?.('MSI', `${what} is not as it was before the installation:`
                        + ` ${/** @type {Error} */ (e)?.message ?? e}`, 'loss');
                }
            }
            volume.forget();
        },
        settle: ()=>{
            release();
            volume.forget();
        },
    };
}
