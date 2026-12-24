/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two runs of the stand, or a baseline and a run, by failing line: a total can stand still while
 * one check breaks and another is cured.
 *
 *     node wine-stand/compare.mjs <before> <after>      an <out> folder or a baseline file, each
 *     node wine-stand/compare.mjs --write <out> <file>  a run as a baseline: a line a test
 *
 * A line that fails in <after> alone is a loss only where the test got as far before: one that
 * ended early and now goes on shows many. Repeat what is left; README.md has what comes and goes.
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';

/**
 * @typedef {Object} Row
 * @property {string} test @property {string} status @property {number | null} checks
 * @property {number} failures @property {string} end
 * @property {Record<string, [number, string]>} lines  file:line -> how often, the first message
 */

/** @param {any} report @returns {Row} */
function rowOf(report){
    /** @type {Record<string, [number, string]>} */
    const lines = {};
    for (const check of report.failed)
    {
        const where = `${check.file}:${check.line}`;
        const [count, message] = lines[where] ?? [0, check.message.slice(0, 100)];
        lines[where] = [count + 1, message];
    }
    const end = [report.lastSeen ? `after ${report.lastSeen}` : '',
        (report.error?.message ?? report.died?.split('\n')[0] ?? report.exceptions[0] ?? '')
            .replace(/file:\/\/\/\S*?\/modules\//g, 'modules/').slice(0, 160)]
        .filter(Boolean).join(' ');
    return { test: `${report.module}:${report.test}`, status: report.status,
        checks: report.executed, failures: report.failures, end, lines };
}

/** @param {string} path @returns {Map<string, Row>} */
function read(path){
    const rows = statSync(path).isDirectory()
        ? readdirSync(`${path}/json`).filter(name=>name.endsWith('.json')).sort()
            .map(name=>rowOf(JSON.parse(readFileSync(`${path}/json/${name}`, 'utf8'))))
        : readFileSync(path, 'utf8').trim().split('\n').slice(1).map(line=>JSON.parse(line));
    return new Map(rows.map(row=>[row.test, row]));
}

const [first, second, third] = process.argv.slice(2);
if (first === '--write')
{
    const rows = [...read(second).values()];
    const build = readFileSync(`${second}/build.txt`, 'utf8').trim();
    writeFileSync(third, `${[{ build, tests: rows.length }, ...rows]
        .map(row=>JSON.stringify(row)).join('\n')}\n`);
    console.log(`${third}: ${rows.length} tests`);
}
else
{
    const before = read(first);
    /** @type {{ ended: string[], lines: string[], other: string[] }} */
    const found = { ended: [], lines: [], other: [] };
    let same = 0;
    /** @param {Row} row */
    const finished = row=>row.checks !== null && row.status !== 'timeout';
    /** @param {Row} row */
    const say = row=>`${row.status} ${row.checks ?? '-'}/${row.failures}`
        + (row.end ? ` ${row.end.slice(0, 90)}` : '');
    for (const [test, now] of read(second))
    {
        const was = before.get(test);
        if (!was)
        {
            continue;
        }
        /** @param {string} line */
        const past = line=>was.lines[line]?.[0] ?? 0;
        const worse = Object.entries(now.lines).filter(([line, [count]])=>count > past(line));
        const text = `${test} | ${say(was)} -> ${say(now)}${worse.map(([line, [count, message]])=>
            `\n    ${line} ${past(line)} -> ${count}  ${message}`).join('')}`;
        if (finished(was) && !finished(now) || was.status !== 'empty' && now.status === 'empty')
        {
            found.ended.push(text);
        }
        else if (worse.length)
        {
            found.lines.push(text);
        }
        else if (say(was) === say(now))
        {
            same++;
        }
        else
        {
            found.other.push(text);
        }
    }
    for (const [title, list] of /** @type {[string, string[]][]} */ ([
        ['came to their end before, not now', found.ended],
        ['lines that fail more often', found.lines],
        ['better, or only the end reads differently', found.other]]))
    {
        console.log(`## ${title}: ${list.length}\n${list.join('\n')}\n`);
    }
    console.log(`\nthe same to the line: ${same}`);
}
