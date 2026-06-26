#!/usr/bin/env node
/**
 * eu-drift-watch / check.mjs - cross-EU statute-watch (wzor: Saadosvahti Aku, x9 jurysdykcji).
 *
 * Dla rejestru kotwicowych aktow danej jurysdykcji odpytuje konektor eli-mcp (uvx, MCP stdio)
 * i sprawdza, czy akt nadal istnieje pod oczekiwana nazwa. Uchylony/przemianowany = flaga.
 *
 * Rejestr jest CZYSTA DANA: kazdy akt niesie {id, tool?, args, expect, mode?}. Harness
 * przekazuje `args` verbatim jako `arguments` do tools/call - dzieki temu kazdy kraj rozni
 * sie tylko plikiem JSON (de_get_act{eli} / fi_get_act{year,number} / se_get_act{dok_id}...),
 * zero zmian w kodzie.
 *
 * Tryby:
 *   - "get"    (domyslny, deterministyczny): pobiera DOKLADNIE ten akt po stabilnym ID i
 *              sprawdza `expect` jako podlancuch w DOWOLNYM stringu odpowiedzi (metadata jest
 *              mala, jest tylko jeden akt -> brak ryzyka pomylki miedzy aktami).
 *   - "search" (fallback, gdy brak stabilnego ID): sprawdza `expect` tylko w polach tytulowych
 *              z top-N wynikow (zaszumione - search lapie inne akty z fraza w tytule).
 *
 * Uzycie: node check.mjs registry/de.json
 * Exit: 0 = wszystko OK, 1 = drift/blad checku, 2 = blad uruchomienia.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const regPath = process.argv[2];
if (!regPath) { console.error('usage: node check.mjs <registry.json>'); process.exit(2); }
const reg = JSON.parse(readFileSync(regPath, 'utf-8'));

// zbierz stringi spod kluczy tytulowych (title/name/kurztitel/...) z dowolnie zagniezdzonego obiektu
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
// zbierz WSZYSTKIE stringi (tryb get - pobralismy jeden akt, mozemy szukac szeroko)
function collectStrings(node, out = []) {
  if (node == null) return out;
  if (typeof node === 'string') { out.push(node); return out; }
  if (Array.isArray(node)) { for (const x of node) collectStrings(x, out); return out; }
  if (typeof node === 'object') { for (const v of Object.values(node)) collectStrings(v, out); }
  return out;
}
const norm = (s) => (s || '').normalize('NFC').toLowerCase();

// zbuduj arguments dla tools/call z definicji aktu (kompat wsteczna z de.json: eli + getTool)
function argsFor(reg, act) {
  if (act.args && typeof act.args === 'object') return act.args;
  if (act.eli) return { eli: act.eli };                                    // kompat de.json
  if (act.term) return { query: { search_term: act.term, size: 5 } };      // kompat search-mode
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
    const timeout = setTimeout(() => { result.error = result.error || 'timeout(180s)'; cleanup(); }, 180000);
    const send = (o) => { try { child.stdin.write(JSON.stringify(o) + '\n'); } catch {} };
    function cleanup() { clearTimeout(timeout); try { child.kill(); } catch {} resolve(result); }
    function call(method, params) {
      return new Promise((res) => { const id = nextId++; pending.set(id, res); send({ jsonrpc: '2.0', id, method, params }); });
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
        const resp = await call('tools/call', { name: tool, arguments: args });
        const nodes = payloadFromResp(resp);
        let hit, sample;
        if (mode === 'search') {
          const titles = nodes.flatMap((n) => collectTitles(n));
          hit = titles.some((t) => norm(t).includes(norm(act.expect)));
          sample = titles.slice(0, 2);
        } else {
          const strings = nodes.flatMap((n) => collectStrings(n));
          hit = strings.some((t) => norm(t).includes(norm(act.expect)));
          // do podgladu wez najkrotszy string zawierajacy expect, albo pierwszy tytul
          const matchStr = strings.find((t) => norm(t).includes(norm(act.expect)));
          sample = matchStr ? [matchStr] : collectTitles(nodes[0] || {}).slice(0, 2);
        }
        const status = resp && resp.error ? 'ERROR' : hit ? 'OK' : 'DRIFT';
        result.checks.push({ id: act.id, mode, expect: act.expect, status, sampleTitles: sample });
      }
      cleanup();
    }

    // start: initialize
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'eu-drift-watch', version: '0.1' } } });
  });
}

const out = await run(reg);
console.log(`\n===== DRIFT-WATCH ${out.jurisdiction} (${reg.source}) =====`);
if (out.error && out.checks.length === 0) { console.error('BLAD: ' + out.error); process.exit(2); }
let drift = 0;
for (const c of out.checks) {
  if (c.status !== 'OK') drift++;
  const mark = c.status === 'OK' ? 'OK   ' : c.status === 'DRIFT' ? 'DRIFT' : 'ERR  ';
  console.log(`[${mark}] ${c.id.padEnd(8)} (${c.mode}) -> ${c.status === 'OK' ? (c.sampleTitles[0] || 'znaleziono') : 'BRAK zgodnej nazwy ' + JSON.stringify(c.sampleTitles)}`);
}
const ok = out.checks.length - drift;
console.log(`\n${out.jurisdiction}: ${ok}/${out.checks.length} zgodnych z rejestrem` + (drift ? ` - ${drift} DRIFT` : ''));
process.exit(drift ? 1 : 0);
