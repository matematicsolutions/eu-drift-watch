#!/usr/bin/env node
/**
 * eu-drift-watch / aggregate.mjs - uruchamia check.mjs dla kazdego rejestru, sklada
 * raport cross-EU + badge "EU: N/N zgodnych, K jurysdykcji, stan DD.MM".
 *
 * Domyslnie POMIJA rejestry z "requiresCreds": true (np. FR/PISTE - brak sekretu w CI).
 * Flaga --all wlacza je (gdy srodowisko ma credentials).
 *
 * ODPORNOSC NA TRANSIENTY: jurysdykcja, ktora wraca jako ERROR (zrodlo nieosiagalne,
 * exit 3/2 z check.mjs), jest PONAWIANA raz - rzadowe API miewa chwilowe timeouty.
 * Rozroznienie wyniku:
 *   - OK     : wszystkie akty zgodne.
 *   - DRIFT  : co najmniej jeden akt zmienil nazwe / zniknal -> TWARDY sygnal (badge czerwony, exit 1).
 *   - ERROR  : zrodlo nieosiagalne po retry -> badge zolty, exit 0 (NIE mailujemy porazka o awarii API).
 *
 * Exit: 1 = prawdziwy DRIFT w ktorejkolwiek jurysdykcji; 0 = OK lub tylko nieosiagalne zrodla.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));
const regDir = join(root, 'registry');
const includeCreds = process.argv.includes('--all');

const files = readdirSync(regDir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();

function runCheck(path) {
  const r = spawnSync('node', [join(root, 'check.mjs'), path], { encoding: 'utf-8' });
  const out = (r.stdout || '') + (r.stderr || '');
  const m = out.match(/^([A-Za-z]{2}): (\d+)\/(\d+) zgodnych/m);
  const ok = m ? Number(m[2]) : 0;
  const total = m ? Number(m[3]) : 0;
  // exit z check.mjs: 0=OK, 1=DRIFT, 3=ERROR (nieosiagalne), 2=blad startu (tez nieosiagalne)
  let kind;
  if (r.status === 1) kind = 'DRIFT';
  else if (r.status === 0 && total > 0) kind = 'OK';
  else kind = 'ERROR';
  return { ok, total, kind, exit: r.status };
}

const results = [];
let driftJur = 0, errJur = 0, totalOk = 0, totalActs = 0, skipped = [];

for (const f of files) {
  const path = join(regDir, f);
  let reg;
  try { reg = JSON.parse(readFileSync(path, 'utf-8')); } catch (e) { console.error(`skip ${f}: parse error ${e.message}`); continue; }
  if (reg.requiresCreds && !includeCreds) { skipped.push(reg.jurisdiction || f); continue; }

  let res = runCheck(path);
  // transient: zrodlo nieosiagalne -> ponow raz (rzadowe API miewa chwilowe timeouty)
  if (res.kind === 'ERROR') {
    console.log(`  ${(reg.jurisdiction || f).padEnd(4)} ERROR - ponawiam (zrodlo nieosiagalne)...`);
    res = runCheck(path);
  }

  if (res.kind === 'DRIFT') driftJur++;
  else if (res.kind === 'ERROR') errJur++;
  totalOk += res.ok; totalActs += res.total;
  results.push({ jurisdiction: reg.jurisdiction || f.replace('.json', '').toUpperCase(), source: reg.source, acts: res.total, ok: res.ok, status: res.kind, exit: res.exit });
  console.log(`  ${(reg.jurisdiction || f).padEnd(4)} ${String(res.ok).padStart(2)}/${String(res.total).padEnd(2)}  ${res.kind}`);
}

const date = new Date().toISOString().slice(0, 10);
const jurisdictions = results.length;
const allOk = driftJur === 0 && errJur === 0 && totalActs > 0;

const report = {
  generated: date, jurisdictions, total_acts: totalActs, total_ok: totalOk,
  drift_jurisdictions: driftJur, unreachable_jurisdictions: errJur, all_green: allOk, skipped, results,
};
writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n');

let color, message;
if (driftJur > 0) {
  color = 'red';
  message = `${totalOk}/${totalActs} · ${driftJur} drift · ${jurisdictions} jur · ${date}`;
} else if (errJur > 0) {
  color = 'yellow';
  message = `${totalOk}/${totalActs} · ${errJur} source unreachable · ${jurisdictions} jur · ${date}`;
} else {
  color = 'brightgreen';
  message = `${totalOk}/${totalActs} OK · ${jurisdictions} jur · ${date}`;
}
writeFileSync(join(root, 'badge.json'), JSON.stringify({ schemaVersion: 1, label: 'EU statute-watch', message, color }, null, 2) + '\n');

console.log(`\n===== EU DRIFT-WATCH =====`);
console.log(`EU: ${totalOk}/${totalActs} zgodnych z rejestrem, ${jurisdictions} jurysdykcji, stan ${date}`
  + (driftJur ? ` - ${driftJur} jurysdykcja(e) z DRIFTEM` : '')
  + (errJur ? ` - ${errJur} jurysdykcja(e) NIEOSIAGALNA (nie drift)` : ''));
if (skipped.length) console.log(`(pominieto wymagajace credentials: ${skipped.join(', ')} - uruchom z --all gdy masz sekrety)`);
console.log(`-> report.json, badge.json zapisane`);
// Tylko prawdziwy DRIFT przerywa CI (mail). Nieosiagalne zrodlo = zolty badge, exit 0 (bez alarmu).
process.exit(driftJur > 0 ? 1 : 0);
