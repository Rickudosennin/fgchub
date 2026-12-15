#!/usr/bin/env node
// Atualiza data/ranking/*.json a partir da API do Start.gg.
// Uso: STARTGG_TOKEN=xxx node scripts/update-ranking.js [slug ...]
// Sem argumentos -> atualiza todos os jogos com enabled:true em scripts/ranking-config.json
'use strict';

const fs = require('fs');
const path = require('path');

const API = 'https://api.start.gg/gql/alpha';
const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'data', 'ranking');
const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, 'ranking-config.json'), 'utf8'));

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Pontuação por colocação (mesma do ranking-t8-br.html)
function points(p) {
  if (p === 1) return 16;
  if (p === 2) return 12;
  if (p === 3) return 10;
  if (p === 4) return 8;
  if (p >= 5 && p <= 7) return 6;
  if (p >= 8 && p <= 12) return 4;
  if (p >= 13 && p <= 16) return 2;
  return 0;
}

async function gql(query, variables) {
  const token = process.env.STARTGG_TOKEN;
  if (!token) throw new Error('Falta STARTGG_TOKEN');
  for (let i = 0; i < 6; i++) {
    let r;
    try {
      r = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ query, variables })
      });
    } catch (e) {
      await sleep(5000 * (i + 1));
      continue;
    }
    if (r.status === 429 || r.status >= 500) { await sleep(5000 * (i + 1)); continue; }
    const j = await r.json();
    if (j.errors) throw new Error(j.errors[0].message);
    await sleep(800);
    return j.data;
  }
  throw new Error('Start.gg: falhou após várias tentativas (rate limit?)');
}

// Filtros e campos validados no HTML t8-eventos-2026.html (que já funciona com o token):
//  - filtro hasOnlineEvents:true acha torneio online mesmo sem countryCode
//  - isOnline é por EVENTO (torneio pode ser misto); owner.location.country ajuda a achar BR
const Q_TOURN = (gameId, f = {}) => `query($page:Int!,$after:Timestamp,$before:Timestamp){
  tournaments(query:{page:$page,perPage:50,sortBy:"startAt asc",filter:{${f.br ? 'countryCode:"BR",' : ''}${f.online ? 'hasOnlineEvents:true,' : ''}${f.nome ? 'name:' + JSON.stringify(f.nome) + ',' : ''}${f.ownerId ? 'ownerId:' + JSON.stringify(String(f.ownerId)) + ',' : ''}videogameIds:[${gameId}],afterDate:$after,beforeDate:$before}}){
    pageInfo{totalPages}
    nodes{ id name slug isOnline hasOnlineEvents startAt timezone countryCode
      owner{ location{ country } }
      events(filter:{videogameId:[${gameId}]}){ id name numEntrants state isOnline }
    }
  }
}`;

const BR_TZ = /^America\/(Sao_Paulo|Bahia|Fortaleza|Manaus|Recife|Belem|Cuiaba|Campo_Grande|Maceio|Araguaina|Porto_Velho|Boa_Vista|Rio_Branco|Noronha|Santarem|Eirunepe)$/;
const isBR = t => t.countryCode === 'BR' || BR_TZ.test(t.timezone || '') ||
  (t.owner && t.owner.location && t.owner.location.country === 'Brazil');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

async function collect(game, cache) {
  const after = Math.floor(new Date(game.from + 'T00:00:00-03:00').getTime() / 1000);
  const before = Math.floor(Date.now() / 1000) + 86400; // até o fim de hoje, como no HTML base
  const min = game.minEntrants ?? 8;

  const todo = [];
  const stats = { torneios: 0, eventos: 0, minEntrants: 0, jaNoCache: 0, emAndamento: 0, online: 0, casouNome: 0, recusadoNaoBR: 0 };
  const STALE = 2 * 24 * 3600; // evento não finalizado e recente -> reconsulta na próxima execução
  const seen = new Set();
  async function scan(f, accept, afterTs = after) {
    let page = 1, total = 1;
    while (page <= total) {
      console.log(`[${game.slug}] listando torneios${f.ownerId ? ' do dono ' + f.ownerId : f.nome ? ' "' + f.nome + '"' : f.br ? ' (countryCode BR)' : ' (hasOnlineEvents)'} ${page}/${total}`);
      const d = await gql(Q_TOURN(game.gameId, f), { page, after: afterTs, before });
      total = d.tournaments.pageInfo.totalPages || 1;
      for (const t of d.tournaments.nodes || []) {
        if (!accept(t)) continue;
        stats.torneios++;
        for (const e of t.events || []) {
          if (seen.has(e.id)) continue;
          seen.add(e.id);
          stats.eventos++;
          if ((e.numEntrants || 0) < min) { stats.minEntrants++; continue; }
          const c = cache.events[e.id];
          if (c && !c.recheck) { stats.jaNoCache++; continue; }
          const recente = (t.startAt || 0) > before - STALE;
          if (e.state !== 'COMPLETED' && recente) stats.emAndamento++; // entra, mas será reconsultado
          const evOnline = e.isOnline === true || (e.isOnline == null && t.isOnline === true);
          if (evOnline) stats.online++;
          todo.push({
            id: e.id, name: e.name, entrants: e.numEntrants, tName: t.name,
            online: evOnline, startAt: t.startAt,
            recheck: e.state !== 'COMPLETED' && recente
          });
        }
      }
      page++;
    }
  }

  const brOk = isBR;
  const JANELA = 14 * 24 * 3600;
  const incremental = !!cache.onlineScanOk;
  const afterOnline = incremental ? Math.max(after, before - JANELA) : after;
  if (incremental) console.log(`[${game.slug}] varredura online incremental (últimos 14 dias)`);

  if (game.donoSlug || game.donoId) {
    // Torneios de um organizador específico (ex.: quem faz os Fight Nights)
    let ownerId = game.donoId;
    if (!ownerId) {
      const u = await gql('query($s:String){user(slug:$s){id name}}', { s: game.donoSlug });
      if (!u.user) throw new Error(`usuário não encontrado: ${game.donoSlug}`);
      ownerId = u.user.id;
      console.log(`[${game.slug}] dono: ${u.user.name} (id ${ownerId})`);
    }
    const nomes = (game.nomes || []).map(n => n.toLowerCase());
    const soOnline = game.apenasOnline !== false;
    await scan({ ownerId }, t => {
      const okNome = !nomes.length || nomes.some(n => (t.name || '').toLowerCase().includes(n));
      const okOn = !soOnline || t.isOnline === true || t.hasOnlineEvents === true;
      console.log(`[${game.slug}] torneio do dono: ${t.name} | online=${t.isOnline} | ${okNome && okOn ? 'ENTRA' : 'recusado'}`);
      return okNome && okOn;
    }, after);
  } else
  if (game.nomes && game.nomes.length) {
    // Série específica (ex.: Fight Night): só online, só torneios cujo nome contém o termo
    const nomes = game.nomes.map(n => n.toLowerCase());
    const exigirBR = game.exigirBR !== false;
    const accept = t => {
      if (!(t.isOnline === true || t.hasOnlineEvents === true)) return false;
      if (!nomes.some(n => (t.name || '').toLowerCase().includes(n))) return false;
      stats.casouNome++;
      if (exigirBR && !brOk(t)) { stats.recusadoNaoBR++; console.log(`[${game.slug}] recusado (fora do BR): ${t.name} | tz=${t.timezone} cc=${t.countryCode}`); return false; }
      return true;
    };
    for (const n of game.nomes) {
      try {
        await scan({ online: true, nome: n }, accept, afterOnline);   // filtros no servidor
      } catch (e) {
        console.error(`[${game.slug}] filtro de nome no servidor falhou (${e.message}); varrendo sem ele (mais lento)`);
        await scan({ online: true }, accept, afterOnline);
        break;
      }
    }
    cache.onlineScanOk = true;
  } else {
    await scan({ br: true }, () => true);
    if (game.onlineSemPais !== false) {
      try {
        await scan({ online: true }, t => brOk(t), afterOnline);
        cache.onlineScanOk = true;
      } catch (e) {
        console.error(`[${game.slug}] AVISO: varredura online sem país falhou (${e.message}); seguindo só com countryCode BR`);
      }
    }
  }

  // Cache antigo (sem sponsor/país): reconsulta só os standings, usando os dados já guardados
  const naFila = new Set(todo.map(t => t.id));
  let upgrade = 0;
  for (const c of Object.values(cache.events)) {
    if (c.v === 2 || naFila.has(c.id)) continue;
    todo.push({ id: c.id, name: c.name, entrants: c.entrants, tName: c.tName, online: c.online, startAt: c.startAt, recheck: c.recheck });
    upgrade++;
  }
  stats.atualizandoCache = upgrade;
  console.log(`[${game.slug}] diag:`, JSON.stringify(stats));
  const B = 5;
  for (let i = 0; i < todo.length; i += B) {
    const batch = todo.slice(i, i + B);
    console.log(`[${game.slug}] standings ${Math.min(i + B, todo.length)}/${todo.length}`);
    const q = 'query{' + batch.map((e, k) =>
      `e${k}:event(id:${e.id}){id standings(query:{page:1,perPage:16}){nodes{placement entrant{participants{prefix user{location{country}} player{id gamerTag}}}}}}`
    ).join('') + '}';
    const d = await gql(q, {});
    batch.forEach((e, k) => {
      const nodes = (d['e' + k] && d['e' + k].standings && d['e' + k].standings.nodes) || [];
      const rows = [];
      let team = false;
      for (const n of nodes) {
        const ps = (n.entrant && n.entrant.participants) || [];
        if (ps.length !== 1) { team = true; break; }
        const pl = ps[0].player;
        if (!pl || !pl.id) continue;
        const u = ps[0].user && ps[0].user.location;
        rows.push({ p: n.placement, id: pl.id, tag: pl.gamerTag, x: ps[0].prefix || '', c: (u && u.country) || '' });
      }
      e.rows = team ? [] : rows;
      e.team = team;
      e.v = 2; // v2 = standings com prefixo (sponsor) e país
      cache.events[e.id] = e;
    });
  }
  return todo.length;
}

function compute(events, mode, min) {
  const map = new Map();
  let evCount = 0;
  const evs = events
    .filter(e => !e.team && (e.entrants || 0) >= min &&
      (mode === 'online' ? e.online : mode === 'offline' ? !e.online : true))
    .sort((a, b) => a.startAt - b.startAt);
  for (const e of evs) {
    evCount++;
    for (const r of e.rows) {
      const pts = points(r.p);
      if (!pts) continue;
      let o = map.get(r.id);
      if (!o) { o = { id: r.id, tag: r.tag, px: '', cc: '', pts: 0, best: 99, list: [] }; map.set(r.id, o); }
      o.tag = r.tag; // tag mais recente
      o.px = r.x || '';            // sponsor do evento mais recente
      if (r.c) o.cc = r.c;          // último país informado
      o.pts += pts;
      o.best = Math.min(o.best, r.p);
      o.list.push({ n: e.tName + ' — ' + e.name, p: r.p, pts, e: e.entrants, d: e.startAt });
    }
  }
  const arr = [...map.values()].sort((a, b) => b.pts - a.pts || a.best - b.best || a.tag.localeCompare(b.tag));
  let pos = 0, last = null;
  const players = arr.map((o, i) => {
    if (o.pts !== last) { pos = i + 1; last = o.pts; }
    o.list.sort((a, b) => b.d - a.d);
    return { pos, id: o.id, tag: o.tag, px: o.px, cc: o.cc, pts: o.pts, n: o.list.length, best: o.best, list: o.list };
  });
  return { events: evCount, players };
}

// Ano do evento no horário de Brasília (UTC-3)
const yearOf = ts => new Date(ts * 1000 - 3 * 3600 * 1000).getUTCFullYear();

// Movimento: pv = posição anterior do player (0 = entrou agora).
// Por player: só troca o pv quando a posição DELE mudou (subiu/desceu);
// se a posição dele é a mesma, mantém a seta que já estava.
function applyMovement(out, old) {
  for (const [m, cur] of Object.entries(out.modes)) {
    const op = old && old.modes && old.modes[m] && old.modes[m].players;
    if (!op || !op.length) continue;
    const oldById = new Map(op.map(x => [x.id, x]));
    for (const x of cur.players) {
      const o = oldById.get(x.id);
      if (!o) { x.pv = 0; continue; }                 // entrou agora
      if (o.pos !== x.pos) { x.pv = o.pos; continue; } // mexeu: nova seta
      if (o.pv !== undefined) x.pv = o.pv;             // parado: preserva a seta anterior
    }
  }
}

// Gera um ranking por ano (<slug>-<ano>.json). <slug>.json = ano atual (compatível com player.html e script.js).
function writeOutputs(game, cache) {
  const min = game.minEntrants ?? 8;
  // Regra de nome vale também para eventos que já estavam no cache (de execuções sem o filtro)
  const nomesLc = (game.nomes || []).map(n => n.toLowerCase());
  const events = Object.values(cache.events).filter(e =>
    !nomesLc.length || nomesLc.some(n => (e.tName || '').toLowerCase().includes(n)));
  const fromYear = Number(String(game.from).slice(0, 4));
  const curYear = yearOf(Math.floor(Date.now() / 1000));
  const years = new Set([curYear]);
  for (const e of events) if (e.startAt) { const y = yearOf(e.startAt); if (y >= fromYear && y <= curYear) years.add(y); }

  const legacyFile = path.join(OUT_DIR, `${game.slug}.json`);
  const legacy = readJson(legacyFile, null);
  let curOut = null;
  for (const y of [...years].sort()) {
    const evY = events.filter(e => e.startAt && yearOf(e.startAt) === y);
    const yFile = path.join(OUT_DIR, `${game.slug}-${y}.json`);
    // 1ª execução com anos: usa o arquivo antigo (sem ano) como base do movimento
    const old = readJson(yFile, null) || (legacy && String(legacy.from || '').startsWith(String(y)) ? legacy : null);
    const out = {
      slug: game.slug,
      name: game.name,
      year: y,
      updatedAt: new Date().toISOString(),
      from: y === fromYear ? game.from : `${y}-01-01`,
      minEntrants: min,
      modes: Object.fromEntries((game.modos || ['online', 'offline', 'ambos']).map(m => [m, compute(evY, m, min)]))
    };
    applyMovement(out, old);
    fs.writeFileSync(yFile, JSON.stringify(out));
    if (y === curYear) curOut = out;
  }
  fs.writeFileSync(legacyFile, JSON.stringify(curOut));
  return events.length;
}

async function updateGame(game) {
  const cacheFile = path.join(OUT_DIR, `cache-${game.slug}.json`);
  const cache = readJson(cacheFile, { events: {} });
  const added = await collect(game, cache);
  fs.writeFileSync(cacheFile, JSON.stringify(cache));
  const n = writeOutputs(game, cache);
  console.log(`[${game.slug}] OK: +${added} eventos novos, ${n} no ranking (${Object.keys(cache.events).length} no cache)`);
}

function writeIndex() {
  const files = fs.readdirSync(OUT_DIR);
  const games = CONFIG.games
    .filter(g => g.enabled)
    .filter(g => fs.existsSync(path.join(OUT_DIR, `${g.slug}.json`)))
    .map(g => {
      const re = new RegExp('^' + g.slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-(\\d{4})\\.json$');
      const years = files.map(f => (f.match(re) || [])[1]).filter(Boolean).map(Number).sort();
      return { slug: g.slug, name: g.name, gameId: g.gameId, nomes: g.nomes || null, rotulo: g.rotulo || null, estrelas: !!g.estrelas, years };
    });
  fs.writeFileSync(path.join(OUT_DIR, 'index.json'), JSON.stringify({ games }, null, 2));
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const only = process.argv.slice(2);
  const games = CONFIG.games.filter(g => g.enabled && (!only.length || only.includes(g.slug)));
  let failed = 0;
  for (const g of games) {
    try { await updateGame(g); }
    catch (e) { failed++; console.error(`[${g.slug}] ERRO: ${e.message}`); }
  }
  writeIndex();
  if (failed) process.exit(1);
}

if (require.main === module) main();
module.exports = { points, compute, collect, writeOutputs, writeIndex };
