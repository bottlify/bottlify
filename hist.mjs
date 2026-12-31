// node hist.mjs run.log : the history of each texture said never given, by both threads.
import { readFileSync } from 'node:fs';
const lines = readFileSync(process.argv[2], 'utf8').split('\n').map(line=>line.slice(Math.max(0, line.indexOf('HIST-')))).filter(line=>line.startsWith('HIST-'));
const never = lines.filter(line=>line.includes(' NEVER '));
const span = line=>{ const at = / (0x[0-9a-f]+) (\d+|null)/.exec(line.replace(' base ', ' ')); return at && [Number(at[1]), at[2] === 'null' ? 1 : Number(at[2])]; };
const counts = {};
for (const line of lines) { const what = line.split(' ')[2]; counts[what] = (counts[what] ?? 0) + 1; }
console.log(JSON.stringify(counts), 'never', never.length);
for (const line of never.slice(0, Number(process.argv[3] ?? 8))) {
  const base = Number(/base (0x[0-9a-f]+)/.exec(line)[1]);
  console.log(`\n== ${line}`);
  const near = lines.filter(one=>{ const at = span(one); return at && at[0] < base + 65536 && at[0] + at[1] > base; });
  console.log([...near.slice(0, 25), ...near.length > 45 ? [`... ${near.length - 45} more`, ...near.slice(-20)] : near.slice(25)].join('\n'));
}
