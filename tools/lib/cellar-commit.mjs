/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether a tree stands with the Cellar it needs: the one reader of
 * `tools/checks/cellar-commit.json`, which names Cellar's commit this tree is written against
 * and what of it is needed, and the version once one has it (`version`). Cellar's version
 * stays the same from release to release, so a link left on an older commit looked right and a
 * whole run passed over the wrong Cellar.
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

/** Of the root. */
export const NEEDED = 'tools/checks/cellar-commit.json';

/** @typedef {{ commit: string, needs: string, version?: string }} Needed */
/** @typedef {{ state: 'right' | 'wrong' | 'not measured', line: string }} Standing */

/**
 * What git answers in `cwd`: its text, or null where it answers none.
 *
 * @param {string} cwd @param {string[]} args @param {string} git
 */
function asked(cwd, args, git){
    // A hook's or a worktree's own git variables name another repository.
    const env = Object.fromEntries(Object.entries(process.env)
        .filter(([name])=>!name.startsWith('GIT_')));
    const { status, stdout } = spawnSync(git, args, { cwd, env, encoding: 'utf8' });
    return status === 0 ? stdout.trim() : null;
}

/**
 * How the Cellar in the root's node_modules stands to the one needed.
 *
 * @param {{ root: string, git?: string }} options
 * @returns {Standing}
 */
export function cellarStanding({ root, git = 'git' }){
    const needed = /** @type {Needed} */ (JSON.parse(readFileSync(join(root, NEEDED), 'utf8')));
    const { commit, needs } = needed;
    const installed = join(root, 'node_modules/@bottlify/cellar');
    /** @param {Standing['state']} state @param {string} line */
    const said = (state, line)=>({ state, line: `Cellar: ${line}` });
    if (!existsSync(installed))
    {
        return said('wrong', `none is installed; ${commit} is needed (${needs})`);
    }
    const there = realpathSync(installed);
    const { version } = JSON.parse(readFileSync(join(there, 'package.json'), 'utf8'));
    if (!lstatSync(installed).isSymbolicLink())
    {
        return needed.version !== undefined && version === needed.version
            ? said('right', `npm's ${version}, as needed`)
            : said('wrong', `commit ${commit} is needed, npm's ${version} has it not (${needs})`);
    }
    const top = asked(there, ['rev-parse', '--show-toplevel'], git);
    // A folder with no repository of its own answers with the one it lies in, or none.
    if (top === null || realpathSync(top) !== there)
    {
        return said('not measured', `${there} is no git tree of its own or git does not answer;`
            + ` ${commit} is needed`);
    }
    const head = asked(there, ['rev-parse', '--short', 'HEAD'], git);
    const changed = asked(there, ['status', '--porcelain'], git);
    if (head === null || changed === null)
    {
        return said('not measured', `git does not read ${there}; ${commit} is needed`);
    }
    // Of a commit this repository has never seen, git answers as of one that is no ancestor.
    const whole = asked(there, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], git);
    if (whole === null
        || asked(there, ['merge-base', '--is-ancestor', whole, 'HEAD'], git) === null)
    {
        return said('wrong', `${head} is linked, ${commit} is needed (${needs}): ${there}`);
    }
    if (changed !== '')
    {
        const files = changed.split('\n').length;
        return said('wrong', `${head} is linked with ${files} changed or new files, ${commit} is`
            + ` needed as committed: ${there}`);
    }
    return whole === asked(there, ['rev-parse', 'HEAD'], git) ? said('right', `${head}, as needed`)
        : said('right', `${head}, a descendant of ${commit}, which is needed`);
}

/**
 * Stops a build over another Cellar than the tree is written against: what it made started, and
 * a page said no more than that the program had stopped. One that cannot be told goes on, loudly.
 *
 * @param {Standing} standing @param {(text: string) => void} warn
 */
export function refuseWrongCellar({ state, line }, warn){
    if (state === 'wrong')
    {
        throw new Error(`not built: ${line}. Check the commit out there, build it (npm run build)`
            + ' and build again');
    }
    if (state === 'not measured')
    {
        warn(`!!! built over a Cellar that cannot be told: ${line} !!!`);
    }
}
