/* Seletor de jogo do botão "Ranking BR" (index.html).
   Abre um modal com os jogos; o visitante escolhe e vai para ranking.html?jogo=<slug>.
   Jogos sem ranking publicado em data/ranking/index.json aparecem desabilitados ("Em breve").
   Arquivo independente: não altera script.js. */
(function () {
    'use strict';

    // gameId do Start.gg -> logo e nome exibidos no seletor
    var JOGOS = [
        { id: 43868,  label: 'Street Fighter 6',              logo: 'imagens/logos/logosf6.png' },
        { id: 48599,  label: 'Mortal Kombat 1',               logo: 'imagens/logos/logomk1.png' },
        { id: 3200,   label: 'Mortal Kombat 11',              logo: 'imagens/logos/logomk11.webp' },
        { id: 49783,  label: 'Tekken 8',                      logo: 'imagens/logos/logotkk8.png' },
        { id: 64423,  label: '2XKO',                          logo: 'imagens/logos/logo2xko.png' },
        { id: 73221,  label: 'Fatal Fury: City of the Wolves', logo: 'imagens/logos/logoffcotw.png' },
        { id: 48548,  label: 'Granblue Fantasy Versus: Rising', logo: 'imagens/logos/logogbvsr.png' },
        { id: 33945,  label: 'Guilty Gear Strive',            logo: 'imagens/logos/logoggst.png' },
        { id: 107706, label: 'Marvel Tokon: Fighting Souls',  logo: 'imagens/logos/logomtfs.png' }
    ];

    var modal = null, lastFocus = null, rankings = null;

    function esc(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
        });
    }

    // gameId -> primeiro slug de ranking (o ranking.html mostra as outras abas do mesmo jogo)
    function carregarRankings() {
        if (rankings) return Promise.resolve(rankings);
        return fetch('data/ranking/index.json', { cache: 'no-cache' })
            .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
            .then(function (j) {
                var m = {};
                (j.games || []).forEach(function (g) { if (!(g.gameId in m)) m[g.gameId] = g.slug; });
                return (rankings = m);
            })
            .catch(function () { return (rankings = {}); });
    }

    function montar() {
        modal = document.createElement('div');
        modal.id = 'ranking_picker_modal';
        modal.className = 'fixed inset-0 z-50 hidden bg-black/70 items-center justify-center p-4';
        modal.innerHTML =
            '<div class="bg-slate-900 border border-slate-700 rounded-xl p-5 max-w-md w-full max-h-[85vh] overflow-y-auto" role="dialog" aria-modal="true" aria-labelledby="ranking_picker_title">' +
                '<div class="flex items-start justify-between mb-1">' +
                    '<h3 id="ranking_picker_title" class="text-lg font-black text-white uppercase tracking-wide">Ranking BR</h3>' +
                    '<button type="button" id="ranking_picker_close" class="text-slate-400 hover:text-white text-xl leading-none px-1" aria-label="Fechar">&times;</button>' +
                '</div>' +
                '<p class="text-sm text-slate-400 mb-4">Escolha o jogo para ver o ranking.</p>' +
                '<div id="ranking_picker_grid" class="grid grid-cols-2 gap-3"></div>' +
            '</div>';
        document.body.appendChild(modal);

        modal.addEventListener('click', function (e) { if (e.target === modal) fechar(); });
        modal.querySelector('#ranking_picker_close').addEventListener('click', fechar);
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && modal && !modal.classList.contains('hidden')) fechar();
        });
    }

    function desenhar(map) {
        var grid = modal.querySelector('#ranking_picker_grid');
        // jogos com ranking primeiro
        var lista = JOGOS.slice().sort(function (a, b) { return (b.id in map) - (a.id in map); });
        grid.innerHTML = lista.map(function (g) {
            var slug = map[g.id];
            var ok = !!slug;
            var inner =
                '<img src="' + g.logo + '" alt="" class="max-w-full h-12 object-contain" loading="lazy">' +
                '<span class="text-sm text-center leading-tight ' + (ok ? 'text-slate-200' : 'text-slate-500') + '">' + esc(g.label) + '</span>' +
                (ok ? '' : '<span class="text-[10px] uppercase tracking-wider text-slate-500">Em breve</span>');
            if (ok) {
                return '<a href="ranking.html?jogo=' + encodeURIComponent(slug) + '" class="flex flex-col items-center justify-center gap-2 p-3 min-h-[7.5rem] rounded-xl border border-slate-700 bg-slate-800/50 hover:border-red-500 transition">' + inner + '</a>';
            }
            return '<div class="flex flex-col items-center justify-center gap-2 p-3 min-h-[7.5rem] rounded-xl border border-slate-800 bg-slate-900/40 opacity-50" aria-disabled="true">' + inner + '</div>';
        }).join('');
    }

    function abrir() {
        if (!modal) montar();
        lastFocus = document.activeElement;
        modal.classList.remove('hidden');
        modal.classList.add('flex');
        document.body.style.overflow = 'hidden';
        modal.querySelector('#ranking_picker_grid').innerHTML = '<p class="col-span-2 text-center text-slate-500 text-sm py-6">Carregando…</p>';
        carregarRankings().then(function (map) {
            desenhar(map);
            var primeiro = modal.querySelector('#ranking_picker_grid a') || modal.querySelector('#ranking_picker_close');
            if (primeiro) primeiro.focus();
        });
    }

    function fechar() {
        modal.classList.add('hidden');
        modal.classList.remove('flex');
        document.body.style.overflow = '';
        if (lastFocus && lastFocus.focus) lastFocus.focus();
    }

    document.addEventListener('click', function (e) {
        var a = e.target.closest && e.target.closest('[data-ranking-picker]');
        if (!a) return;
        // clique normal abre o modal; ctrl/cmd/botão do meio mantém o link (ranking.html)
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
        e.preventDefault();
        abrir();
    });
})();
