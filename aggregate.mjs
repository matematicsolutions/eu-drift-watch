#!/usr/bin/env node
/**
 * eu-drift-watch / aggregate.mjs - uruchamia check.mjs dla kazdego rejestru, sklada
 * raport cross-EU + badge "EU: N/N zgodnych, K jurysdykcji, stan DD.MM".
 *
 * Domyslnie POMIJA rejestry z "requiresCreds": true (np. FR/PISTE - brak sekretu w CI).
 * Flaga --all wlacza je (gdy srodowisko ma credentials).
 *
 * Wyjscie:
 *   - stdout: tabela per jurysdykcja + linia zbiorcza
 *   - report.json: pelny wynik strukturalny
 *   - badge.json: endpoint shields.io ({schemaVersion,label,message,color})
 * Exit: 0 = wszystkie zgodne, 1 = drift/blad w ktorejkolwiek jurysdykcji.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));
const regDir = join(root, 'registry');
const includeCreds = process.argv.includes('--all');

const files = readdirSync(regDir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();

const results = [];
let totalOk = 0, totalActs = 0, jurFail = 0, skipped = [];

for (const f of files) {
  const path = join(regDir, f);
  let reg;
  try { reg = JSON.parse(readFileSync(path, 'utf-8')); } catch (e) { console.error(`skip ${f}: parse error ${e.message}`); continue; }
  if (reg.requiresCreds && !includeCreds) { skipped.push(reg.jurisdiction || f); continue; }

  const r = spawnSync('node', [join(root, 'check.mjs'), path], { encoding: 'utf-8' });
  const out = (r.stdout || '') + (r.stderr || '');
  const m = out.match(/^([A-Za-z]{2}): (\d+)\/(\d+) zgodnych/m);
  const ok = m ? Number(m[2]) : 0;
  const total = m ? Number(m[3]) : 0;
  const status = r.status === 0 && total > 0 ? 'OK' : 'DRIFT';
  if (status !== 'OK') jurFail++;
  totalOk += ok; totalActs += total;
  results.push({ jurisdiction: reg.jurisdiction || f.replace('.json', '').toUpperCase(), source: reg.source, acts: total, ok, status, exit: r.status });
  console.log(`  ${(reg.jurisdiction || f).padEnd(4)} ${String(ok).padStart(2)}/${String(total).padEnd(2)}  ${status}`);
}

const date = new Date().toISOString().slice(0, 10);
const allGreen = jurFail === 0 && totalActs > 0;
const jurisdictions = results.length;

const report = { generated: date, jurisdictions, total_acts: totalActs, total_ok: totalOk, all_green: allGreen, skipped, results };
writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n');

const badge = {
  schemaVersion: 1,
  label: 'EU statute-watch',
  message: `${totalOk}/${totalActs} OK · ${jurisdictions} jur · ${date}`,
  color: allGreen ? 'brightgreen' : 'red',
};
writeFileSync(join(root, 'badge.json'), JSON.stringify(badge, null, 2) + '\n');

console.log(`\n===== EU DRIFT-WATCH =====`);
console.log(`EU: ${totalOk}/${totalActs} zgodnych z rejestrem, ${jurisdictions} jurysdykcji, stan ${date}` + (jurFail ? ` - ${jurFail} jurysdykcja(e) z driftem` : ''));
if (skipped.length) console.log(`(pominieto wymagajace credentials: ${skipped.join(', ')} - uruchom z --all gdy masz sekrety)`);
console.log(`-> report.json, badge.json zapisane`);
process.exit(allGreen ? 0 : 1);
