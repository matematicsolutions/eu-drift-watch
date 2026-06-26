#!/usr/bin/env node
/**
 * eu-drift-watch / check.mjs - cross-EU statute-watch (wzor: Saadosvahti Aku, x9 jurysdykcji).
 *
 * Dla rejestru kotwicowych aktow danej jurysdykcji odpytuje konektor eli-mcp (uvx, MCP stdio)
 * i sprawdza, czy akt nadal istnieje pod oczekiwana nazwa.
 *
 * Rejestr jest CZYSTA DANA: kazdy akt niesie {id, tool?, args, expect, mode?}. Harness
 * przekazuje `args` verbatim jako `arguments` do tools/call - kazdy kraj rozni sie tylko
 * plikiem JSON (de_get_act{eli} / fi_get_act{year,number} / se_get_act{sfs_number}...).
 *
 * KLASYFIKACJA (kluczowa dla monitora zywych API):
 *   - OK    : akt zwrocony i `expect` znaleziony.
 *   - DRIFT : akt zwrocony ALE `expect` nieobecny -> prawdziwa zmiana (rename/repeal). Twardy sygnal.
 *   - ERROR : zrodlo nie odpowiedzialo / blad upstream / timeout -> nieosiagalne, NIE drift.
 *             Ponawiane (per-call timeout + retry); jesli dalej pada = transient/awaria zrodla.
 *
 * Tryby: "get" (domyslny, deterministyczny, skan wszystkich stringow) / "search" (fallback, tytuly top-N).
 *
 * Uzycie: node check.mjs registry/de.json
 * Exit: 0 = wszystko OK, 1 = DRIFT (prawdziwa zmiana), 3 = tylko ERROR (zrodlo nieosiagalne), 2 = blad startu.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const regPath = process.argv[2];
if (!regPath) { console.error('usage: node check.mjs <registry.json>'); process.exit(2); }
const reg = JSON.parse(readFileSync(regPath, 'utf-8'));

const CALL_TIMEOUT_MS = 40000; // per pojedyncze tools/call - zbyt wolne zrodlo = retry, nie blokada
const ATTEMPTS = 2;            // proby per akt wewnatrz tego procesu (aggregate ponawia jurysdykcje raz wiecej)
const GLOBAL_TIMEOUT_MS = 360000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function collectTitles(node, out = []) {
  if (node == null) return out;
  if (Array.isArray(node)) { for (const x of node) collectTitles(x, out); return out; }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === 'string' && /(title|name|kurztitel|amtabk|heading|titel|citation|citeertitel)/i.test(k)) out.push(v);
      else collectTitles(v, out);
    }
  }
  return out;
}
function collectStrings(node, out = []) {
  if (node == null) return out;
  if (typeof node === 'string') { out.push(node); return out; }
  if (Array.isArray(node)) { for (const x of node) collectStrings(x, out); return out; }
  if (typeof node === 'object') { for (const v of Object.values(node)) collectStrings(v, out); }
  return out;
}
const norm = (s) => (s || '').normalize('NFC').toLowerCase();

function argsFor(reg, act) {
  if (act.args && typeof act.args === 'object') return act.args;
  if (act.eli) return { eli: act.eli };
  if (act.term) return { query: { search_term: act.term, size: 5 } };
  return {};
}
function toolFor(reg, act) {
  return act.tool || (act.mode === 'search' ? reg.searchTool : reg.getTool) || reg.getTool || reg.searchTool;
}

function run(reg) {
  return new Promise((resolve) => {
    const child = spawn('uvx', [reg.package], { stdio: ['pipe', 'pipe', 'pipe'], shell: true });
    let buf = '';
    let nextId = 2;
    const pending = new Map();
    const result = { jurisdiction: reg.jurisdiction, checks: [], error: null };
    const timeout = setTimeout(() => { result.error = result.error || 'timeout(global)'; cleanup(); }, GLOBAL_TIMEOUT_MS);
    const send = (o) => { try { child.stdin.write(JSON.stringify(o) + '\n'); } catch {} };
    function cleanup() { clearTimeout(timeout); try { child.kill(); } catch {} resolve(result); }
    function call(method, params) {
      return new Promise((res) => { const id = nextId++; pending.set(id, res); send({ jsonrpc: '2.0', id, method, params }); });
    }
    function callTimed(method, params) {
      return Promise.race([call(method, params), sleep(CALL_TIMEOUT_MS).then(() => ({ __timeout: true }))]);
    }

    child.stdout.on('data', (d) => {
      buf += d.toString(); let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1 && m.result) { send({ jsonrpc: '2.0', method: 'notifications/initialized' }); driver(); }
        else if (m.id && pending.has(m.id)) { const r = pending.get(m.id); pending.delete(m.id); r(m); }
      }
    });
    child.on('error', (e) => { result.error = e.message; cleanup(); });
    child.on('exit', (c) => { if (result.checks.length === 0 && !result.error) { result.error = 'exit ' + c; } cleanup(); });

    function payloadFromResp(resp) {
      const r = resp && resp.result;
      const nodes = [];
      if (r) {
        if (r.structuredContent) nodes.push(r.structuredContent);
        if (Array.isArray(r.content)) {
          for (const c of r.content) if (c.type === 'text') { try { nodes.push(JSON.parse(c.text)); } catch {} }
        }
      }
      return nodes;
    }

    async function driver() {
      for (const act of reg.acts) {
        const mode = act.mode || 'get';
        const tool = toolFor(reg, act);
        const args = argsFor(reg, act);

        let resp, nodes = [];
        for (let a = 0; a < ATTEMPTS; a++) {
          resp = await callTimed('tools/call', { name: tool, arguments: args });
          if (resp && resp.__timeout) { if (a < ATTEMPTS - 1) { await sleep(1500 * (a + 1)); continue; } break; }
          nodes = payloadFromResp(resp);
          const retryable = (resp && resp.error) || nodes.length === 0; // blad upstream lub brak tresci = transient
          if (retryable && a < ATTEMPTS - 1) { await sleep(1500 * (a + 1)); continue; }
          break;
        }

        const unreachable = (resp && (resp.__timeout || resp.error)) || nodes.length === 0;
        let status, sample;
        if (unreachable) {
          status = 'ERROR';
          sample = [resp && resp.__timeout ? 'timeout' : (resp && resp.error && (resp.error.message || JSON.stringify(resp.error))) || 'brak odpowiedzi'];
        } else if (mode === 'search') {
          const titles = nodes.flatMap((n) => collectTitles(n));
          const hit = titles.some((t) => norm(t).includes(norm(act.expect)));
          status = hit ? 'OK' : 'DRIFT';
          sample = titles.slice(0, 2);
        } else {
          const strings = nodes.flatMap((n) => collectStrings(n));
          const matchStr = strings.find((t) => norm(t).includes(norm(act.expect)));
          status = matchStr ? 'OK' : 'DRIFT';
          sample = matchStr ? [matchStr] : collectTitles(nodes[0] || {}).slice(0, 2);
        }
        result.checks.push({ id: act.id, mode, expect: act.expect, status, sampleTitles: sample });
      }
      cleanup();
    }

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'eu-drift-watch', version: '0.1' } } });
  });
}

const out = await run(reg);
console.log(`\n===== DRIFT-WATCH ${out.jurisdiction} (${reg.source}) =====`);
if (out.error && out.checks.length === 0) {
  // konektor w ogole nie wystartowal / nie odpowiedzial = nieosiagalny, NIE drift
  console.error(`ERROR: ${out.error} (zrodlo nieosiagalne, nie drift)`);
  console.log(`\n${out.jurisdiction}: 0/0 zgodnych z rejestrem - ERROR (zrodlo nieosiagalne)`);
  process.exit(3);
}
let drift = 0, errs = 0;
for (const c of out.checks) {
  if (c.status === 'DRIFT') drift++;
  else if (c.status === 'ERROR') errs++;
  const mark = c.status === 'OK' ? 'OK   ' : c.status === 'DRIFT' ? 'DRIFT' : 'ERR  ';
  const tail = c.status === 'OK' ? (c.sampleTitles[0] || 'znaleziono')
    : c.status === 'DRIFT' ? 'BRAK zgodnej nazwy ' + JSON.stringify(c.sampleTitles)
    : 'zrodlo nieosiagalne: ' + JSON.stringify(c.sampleTitles);
  console.log(`[${mark}] ${c.id.padEnd(8)} (${c.mode}) -> ${tail}`);
}
const ok = out.checks.length - drift - errs;
const tags = [];
if (drift) tags.push(`${drift} DRIFT`);
if (errs) tags.push(`${errs} ERROR`);
console.log(`\n${out.jurisdiction}: ${ok}/${out.checks.length} zgodnych z rejestrem` + (tags.length ? ` - ${tags.join(', ')}` : ''));
// exit: prawdziwy DRIFT > nieosiagalnosc > OK
process.exit(drift ? 1 : errs ? 3 : 0);
