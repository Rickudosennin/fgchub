(() => {
    'use strict';
    // Head to Head EWGF (Tekken 8). Módulo isolado: só escuta eventos disparados pelo h2h.js
    // e desenha dentro de #h2h_ewgf. Plano Free da API: últimas 50 batalhas por player, 24h de atraso.
    // Só aparece resultado se os DOIS players tiverem Tekken ID cadastrado (Firestore, campo ewgfTekkenId).
    const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
    const CACHE_PREFIX = 'fgchub:ewgf:h2h:v1:';
    const CONTAINER_ID = 'h2h_ewgf';
    const MAX_ROWS = 20;
    let seq = 0;

    const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const normId = v => String(v ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();
    const pretty = s => String(s ?? '').trim().replace(/[_-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) || '—';
    const pct = (w, t) => (t ? Math.round((w / t) * 1000) / 10 : 0);

    function parseTime(v) {
        if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
        const t = Date.parse(String(v ?? ''));
        return Number.isFinite(t) ? t : 0;
    }

    // ---------- API ----------
    function readCache(id) {
        try {
            const item = JSON.parse(localStorage.getItem(CACHE_PREFIX + id) || 'null');
            const age = Date.now() - Number(item?.cachedAt || 0);
            if (item?.payload && age >= 0 && age < CACHE_TTL_MS) return item.payload;
        } catch (_) { /* sem cache */ }
        return null;
    }

    async function fetchBattles(id) {
        const cached = readCache(id);
        if (cached) return cached;
        const cfg = window.FGC_EWGF_CONFIG || {};
        const token = String(cfg.apiToken || '').trim();
        const base = String(cfg.apiBaseUrl || 'https://api.ewgf.gg').replace(/\/$/, '');
        if (!token) throw Object.assign(new Error('token_not_configured'), { code: 'token_not_configured' });
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 15000);
        let res;
        try {
            res = await fetch(`${base}/external/battles/${encodeURIComponent(id)}`, {
                headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
                signal: ctrl.signal
            });
        } catch (e) {
            const code = e?.name === 'AbortError' ? 'request_timeout' : 'network_or_cors_error';
            throw Object.assign(new Error(code), { code });
        } finally { clearTimeout(timer); }
        let payload;
        try { payload = await res.json(); } catch (_) { throw Object.assign(new Error('invalid_api_response'), { code: 'invalid_api_response' }); }
        if (!res.ok) {
            const code = typeof payload?.error?.code === 'string' ? payload.error.code : `http_${res.status}`;
            throw Object.assign(new Error(code), { code, status: res.status });
        }
        try { localStorage.setItem(CACHE_PREFIX + id, JSON.stringify({ cachedAt: Date.now(), payload })); } catch (_) { /* quota */ }
        return payload;
    }

    // ---------- Processamento ----------
    function findBattles(payload) {
        const seen = new Set();
        let found = null;
        const visit = (v, d = 0) => {
            if (found || !v || typeof v !== 'object' || d > 6 || seen.has(v)) return;
            seen.add(v);
            if (Array.isArray(v)) {
                if (v.some(x => x && typeof x === 'object' && ('p1_name' in x || 'p1_tekken_id' in x || 'p1_char' in x))) { found = v; return; }
                v.forEach(x => visit(x, d + 1));
                return;
            }
            Object.values(v).forEach(x => visit(x, d + 1));
        };
        visit(payload?.data ?? payload);
        return found || [];
    }

    function modeName(t) {
        const u = String(t ?? '').toUpperCase();
        if (u.includes('RANK')) return 'Ranked';
        if (u.includes('QUICK')) return 'Quick';
        if (u.includes('GROUP')) return 'Group';
        if (u.includes('PLAYER')) return 'Player';
        return pretty(t || 'Outro');
    }

    function side(b, n) {
        const p = `p${n}_`;
        return {
            id: b[`${p}tekken_id`] ?? b[`${p}polaris_id`] ?? null,
            name: b[`${p}name`] ?? '',
            char: b[`${p}char`] ?? b[`${p}character`] ?? '',
            rounds: Number(b[`${p}rounds_won`])
        };
    }

    // retorna 1, 2 ou 0 (empate/indefinido)
    function winnerSide(b, s1, s2) {
        const ws = String(b.winner ?? '').trim().toLowerCase();
        if (ws === '1' || ws === 'p1' || ws === 'player1' || ws === 'player 1') return 1;
        if (ws === '2' || ws === 'p2' || ws === 'player2' || ws === 'player 2') return 2;
        if (ws && s1.id && normId(ws) === normId(s1.id)) return 1;
        if (ws && s2.id && normId(ws) === normId(s2.id)) return 2;
        if (Number.isFinite(s1.rounds) && Number.isFinite(s2.rounds) && s1.rounds !== s2.rounds) return s1.rounds > s2.rounds ? 1 : 2;
        return 0;
    }

    // Une as batalhas dos dois players e mantém só as que foram entre eles.
    // Perspectiva fixa: "a" = Player 1, "b" = Player 2.
    function analyzeH2H(payloads, idA, idB) {
        const A = normId(idA), B = normId(idB);
        const dedupe = new Set();
        const list = [];
        let nameA = '', nameB = '', latestTs = 0;
        payloads.forEach(payload => {
            findBattles(payload).forEach(b => {
                if (!b || typeof b !== 'object') return;
                latestTs = Math.max(latestTs, parseTime(b.battle_at ?? b.date ?? b.timestamp));
                const s1 = side(b, 1), s2 = side(b, 2);
                const i1 = normId(s1.id), i2 = normId(s2.id);
                let a, o;
                if (i1 === A && i2 === B) { a = s1; o = s2; }
                else if (i1 === B && i2 === A) { a = s2; o = s1; }
                else return;
                const ts = parseTime(b.battle_at ?? b.date ?? b.timestamp);
                const key = `${ts}|${i1}|${i2}`;
                if (dedupe.has(key)) return;
                dedupe.add(key);
                const aIsP1 = a === s1;
                const w = winnerSide(b, s1, s2);
                const result = w === 0 ? 'D' : ((w === 1) === aIsP1 ? 'W' : 'L');
                if (a.name) nameA = a.name;
                if (o.name) nameB = o.name;
                list.push({ ts, type: modeName(b.battle_type), result, a, o });
            });
        });
        list.sort((x, y) => y.ts - x.ts);
        const winsA = list.filter(x => x.result === 'W').length;
        const winsB = list.filter(x => x.result === 'L').length;
        return {
            total: list.length, winsA, winsB, draws: list.length - winsA - winsB,
            wrA: pct(winsA, winsA + winsB), nameA, nameB, latestTs, battles: list
        };
    }

    // ---------- Renderização ----------
    // Mensagens ao usuário sem jargão técnico (nada de API/token); o detalhe vai para o console.
    const ERRORS = {
        http_404: 'Tekken ID não encontrado na EWGF. Confira o ID cadastrado no perfil.',
        http_429: 'Muitas consultas à EWGF agora. Tente novamente mais tarde.'
    };
    const errText = e => {
        console.error('H2H EWGF:', e?.code || e?.message || e);
        return ERRORS[e?.code] || 'Dados da EWGF indisponíveis no momento. Tente novamente mais tarde.';
    };

    const box = inner => `<div class="glass-card p-6 rounded-xl mb-2">
        <div class="text-xs font-bold uppercase text-red-500 mb-3"><i class="fa-solid fa-chart-line" aria-hidden="true"></i> EWGF · Tekken 8 · Ranked/Casual</div>${inner}</div>`;
    const note = msg => box(`<p class="text-slate-400 text-sm">${msg}</p>`);
    const fmtDateTime = ts => new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    const fmtDate = ts => ts ? new Date(ts).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' }) : '';

    function renderResult(r, nameA, nameB, partialNote) {
        const nA = esc(r.nameA || nameA || 'Player 1'), nB = esc(r.nameB || nameB || 'Player 2');
        const aviso = `<p class="text-slate-500 text-[11px] text-center mb-4">Considera as últimas 50 partidas de cada player, com 24h de atraso. Não é o histórico completo.${r.latestTs ? ' Dados disponíveis até ' + esc(fmtDateTime(r.latestTs)) + '.' : ''}${partialNote ? ' ' + esc(partialNote) : ''}</p>`;
        if (!r.total) {
            return box(`<p class="text-slate-400 text-sm text-center py-4">Nenhuma partida entre esses dois nas últimas 50 de cada um.</p>${aviso}`);
        }
        const rows = r.battles.slice(0, MAX_ROWS).map(x => {
            const ra = Number.isFinite(x.a.rounds) ? x.a.rounds : '';
            const ro = Number.isFinite(x.o.rounds) ? x.o.rounds : '';
            return `<div class="h2h-set-row">
                <div class="h2h-set-score ${x.result === 'W' ? 'h2h-winner' : (x.result === 'L' ? 'h2h-loser' : '')}">${ra}</div>
                <div class="h2h-set-info">
                    <div class="h2h-set-torneio">${esc(pretty(x.a.char))} vs ${esc(pretty(x.o.char))}</div>
                    <div class="h2h-set-sub">${esc(x.type)}${x.ts ? ' · ' + esc(fmtDate(x.ts)) : ''}</div>
                </div>
                <div class="h2h-set-score ${x.result === 'L' ? 'h2h-winner' : (x.result === 'W' ? 'h2h-loser' : '')}">${ro}</div>
            </div>`;
        }).join('');
        return box(`
            <div class="h2h-summary" style="margin-bottom:.5rem">
                <div class="h2h-summary-player"><span class="h2h-name">${nA}</span>
                    <span class="h2h-score h2h-score-${r.winsA >= r.winsB ? 'lead' : 'behind'}">${r.winsA}</span></div>
                <div class="h2h-summary-vs">VS</div>
                <div class="h2h-summary-player h2h-summary-player-right">
                    <span class="h2h-score h2h-score-${r.winsB >= r.winsA ? 'lead' : 'behind'}">${r.winsB}</span>
                    <span class="h2h-name">${nB}</span></div>
            </div>
            ${aviso}<div class="h2h-list">${rows}</div>`);
    }

    // ---------- Fluxo ----------
    async function run(detail) {
        const root = document.getElementById(CONTAINER_ID);
        if (!root) return;
        const mine = ++seq;
        const stale = () => mine !== seq;
        const { id1, id2, tag1, tag2 } = detail || {};
        root.innerHTML = box('<div class="loading-attendees"><div class="spinner"></div><p style="margin-top:15px;">Consultando EWGF...</p></div>');

        let t1 = '', t2 = '';
        try {
            if (typeof _lerEwgfTekkenId !== 'function') throw new Error('sem_leitor');
            [t1, t2] = await Promise.all([_lerEwgfTekkenId(id1), _lerEwgfTekkenId(id2)]);
        } catch (_) {
            if (!stale()) root.innerHTML = note('Não foi possível ler os Tekken IDs cadastrados.');
            return;
        }
        if (stale()) return;

        const missing = [];
        if (!t1) missing.push(esc(tag1 || 'Player 1'));
        if (!t2) missing.push(esc(tag2 || 'Player 2'));
        if (missing.length) {
            root.innerHTML = box(`<p class="text-slate-400 text-sm mb-2">Falta o Tekken ID de: <strong class="text-slate-300">${missing.join(' e ')}</strong>.</p>
                <p class="text-slate-400 text-sm">Acesse seu perfil, escolha o jogo Tekken 8 e adicione seu Tekken ID.</p>
                <a href="buscar.html" class="inline-block mt-4 text-sm font-bold text-red-500 hover:text-red-400 underline">
                    <i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i> Buscar player</a>`);
            return;
        }
        if (normId(t1) === normId(t2)) {
            root.innerHTML = note('Os dois players têm o mesmo Tekken ID cadastrado. Confira os perfis.');
            return;
        }

        const settled = await Promise.allSettled([fetchBattles(t1), fetchBattles(t2)]);
        if (stale()) return;
        const ok = settled.filter(s => s.status === 'fulfilled').map(s => s.value);
        if (!ok.length) {
            root.innerHTML = note(errText(settled[0].reason));
            return;
        }
        const partial = ok.length < 2 ? 'Só um dos lados respondeu; o resultado pode estar incompleto.' : '';
        root.innerHTML = renderResult(analyzeH2H(ok, t1, t2), tag1, tag2, partial);
    }

    document.addEventListener('fgc:h2h-reset', () => {
        seq++;
        const root = document.getElementById(CONTAINER_ID);
        if (root) root.innerHTML = '';
    });
    document.addEventListener('fgc:h2h-players', e => { void run(e.detail); });

    window.FGCEwgfH2H = Object.freeze({ _analyze: analyzeH2H });
})();
