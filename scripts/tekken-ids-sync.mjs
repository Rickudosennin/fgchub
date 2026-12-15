#!/usr/bin/env node
// Varre os eventos de Tekken 8 e salva o Tekken ID informado na inscrição (connectedAccounts.tekken)
// em data/tekken-ids.json -> { updatedAt, ids: { "<Start.gg player.id>": "<Tekken ID>" }, events: { "<eventId>": <epoch> } }
//
// Eventos: lidos de data/ranking/cache-t8.json e cache-t8-fn.json (mantidos pelo workflow "Atualizar rankings").
// Incremental: evento já varrido só é reconsultado enquanto é recente (inscrições ainda mudando).
// Uso: STARTGG_TOKEN=xxx node scripts/tekken-ids-sync.mjs   (FORCE=true reescaneia tudo)
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const API = 'https://api.start.gg/gql/alpha';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const OUT_FILE = path.join(DATA_DIR, 'tekken-ids.json');
const RECENT_SECONDS = 3 * 24 * 3600; // reconsulta eventos dos últimos 3 dias (e futuros)
const ID_RE = /^[A-Za-z0-9]{1,20}$/;

const sleep = ms => new Promise(r => setTimeout(r, ms));

const QUERY = `query($id:ID!,$page:Int!){event(id:$id){id entrants(query:{page:$page,perPage:50}){pageInfo{totalPages} nodes{participants{player{id} connectedAccounts}}}}}`;

async function gql(query, variables, token) {
  for (let i = 0; i < 6; i++) {
    let r;
    try {
      r = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ query, variables })
      });
    } catch (_) { await sleep(5000 * (i + 1)); continue; }
    if (r.status === 429 || r.status >= 500) { await sleep(5000 * (i + 1)); continue; }
    const j = await r.json();
    if (j.errors) throw new Error(j.errors[0].message);
    await sleep(800);
    return j.data;
  }
  throw new Error('Start.gg: falhou após várias tentativas (rate limit?)');
}

// Mesma extração e validação usadas no site (players.js)
export function extrairTekkenId(connectedAccounts) {
  let accounts = connectedAccounts;
  if (typeof accounts === 'string') { try { accounts = JSON.parse(accounts); } catch { return ''; } }
  const entry = accounts?.tekken;
  const raw = typeof entry === 'string' ? entry : entry?.value ?? entry?.tekkenId ?? entry?.externalId ?? entry?.id ?? entry?.username;
  const id = String(raw ?? '').trim().replace(/[-\s]/g, '');
  return ID_RE.test(id) ? id : '';
}

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
}

async function listarEventos() {
  const eventos = new Map();
  for (const f of ['cache-t8.json', 'cache-t8-fn.json']) {
    const cache = await readJson(path.join(DATA_DIR, 'ranking', f), { events: {} });
    for (const [id, e] of Object.entries(cache.events || {})) {
      if (!eventos.has(id)) eventos.set(id, { id, startAt: Number(e.startAt) || 0, name: e.name || '' });
    }
  }
  return [...eventos.values()].sort((a, b) => a.startAt - b.startAt); // antigos primeiro: o mais recente vence
}

export async function main() {
  const token = process.env.STARTGG_TOKEN;
  if (!token) throw new Error('Falta STARTGG_TOKEN');
  const force = String(process.env.FORCE || '').toLowerCase() === 'true';
  const now = Math.floor(Date.now() / 1000);
  const saved = await readJson(OUT_FILE, {});
  const ids = { ...(saved.ids || {}) };
  const scanned = { ...(saved.events || {}) };
  const eventos = await listarEventos();
  if (!eventos.length) throw new Error('Nenhum evento em data/ranking/cache-t8*.json');

  const stats = { eventos: eventos.length, varridos: 0, pulados: 0, falhas: 0, inscritos: 0, comId: 0, novos: 0, alterados: 0 };
  for (const ev of eventos) {
    const recente = ev.startAt > now - RECENT_SECONDS;
    if (!force && scanned[ev.id] && !recente) { stats.pulados++; continue; }
    try {
      let page = 1, total = 1;
      while (page <= total) {
        const d = await gql(QUERY, { id: ev.id, page }, token);
        const entrants = d?.event?.entrants;
        if (!entrants) throw new Error('evento sem entrants');
        total = entrants.pageInfo?.totalPages || 1;
        for (const n of entrants.nodes || []) {
          for (const p of n.participants || []) {
            stats.inscritos++;
            const playerId = String(p.player?.id ?? '').trim();
            const tekken = extrairTekkenId(p.connectedAccounts);
            if (!playerId || !tekken) continue;
            stats.comId++;
            if (!(playerId in ids)) stats.novos++;
            else if (ids[playerId] !== tekken) stats.alterados++;
            ids[playerId] = tekken;
          }
        }
        page++;
      }
      if (!scanned[ev.id]) scanned[ev.id] = now; // data da 1ª varredura (não muda a cada execução -> sem commits vazios)
      stats.varridos++;
    } catch (e) {
      stats.falhas++;
      console.warn(`Evento ${ev.id} (${ev.name}) falhou:`, e.message);
    }
  }

  const sortedIds = Object.fromEntries(Object.entries(ids).sort(([a], [b]) => Number(a) - Number(b)));
  const out = { updatedAt: new Date().toISOString(), total: Object.keys(sortedIds).length, ids: sortedIds, events: scanned };
  await mkdir(DATA_DIR, { recursive: true });
  // updatedAt só muda o arquivo se houve conteúdo novo (evita commits vazios)
  const mudou = JSON.stringify({ ids: saved.ids || {}, events: saved.events || {} }) !== JSON.stringify({ ids: out.ids, events: out.events });
  if (mudou || !saved.ids) await writeFile(OUT_FILE, JSON.stringify(out, null, 1) + '\n');
  console.log('Tekken ID sync:', JSON.stringify({ ...stats, totalIds: out.total, arquivoAtualizado: mudou }));
  return { stats, out };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e); process.exit(1); });
}
