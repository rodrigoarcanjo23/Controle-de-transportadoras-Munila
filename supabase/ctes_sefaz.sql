-- =====================================================================
-- CT-e automático da SEFAZ (função api/ctes-sefaz.ts, agendada na Vercel)
-- Rode UMA vez no Supabase › SQL Editor. Pode rodar de novo sem problema.
-- =====================================================================

-- 1) Chave de acesso do PRÓPRIO CT-e (44 dígitos).
--    A coluna chave_acesso continua guardando as chaves das NF-e transportadas.
--    Com esta coluna, o mesmo CT-e nunca é lançado duas vezes.
alter table public.ctes add column if not exists chave_cte text;
create unique index if not exists ctes_chave_cte_unica on public.ctes (chave_cte) where chave_cte is not null;

-- 2) De onde veio o lançamento: 'SEFAZ' (automático) ou nulo (tela / XML manual).
alter table public.ctes add column if not exists origem text;

-- 3) Controle da consulta à SEFAZ: último NSU lido (a próxima consulta começa dele).
--    Começa em 0 = a SEFAZ devolve os documentos dos últimos 90 dias.
insert into public.configuracoes (chave, valor)
values ('cte_sefaz', '{"ultNSU": "000000000000000"}'::jsonb)
on conflict (chave) do nothing;
