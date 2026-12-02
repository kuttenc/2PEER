-- Efeito: guarda no painel os textos editaveis do fluxo inicial do chatbot 2PEER.
-- Reversao: primeiro publique a versao anterior da funcao; depois remova somente
-- as colunas entrada_* adicionadas por esta migration.
set role peixeiro_2peer;

alter table public.barber_config
  add column if not exists entrada_menu text not null default '',
  add column if not exists entrada_pergunta_nome text not null default '',
  add column if not exists entrada_nome_invalido text not null default '',
  add column if not exists entrada_cadastro_erro text not null default '',
  add column if not exists entrada_cadastro_publicado text not null default '',
  add column if not exists entrada_cadastro_pendente text not null default '',
  add column if not exists entrada_pergunta_equipe text not null default '',
  add column if not exists entrada_equipe_invalida text not null default '',
  add column if not exists entrada_pergunta_fotos text not null default '',
  add column if not exists entrada_foto_salao text not null default '',
  add column if not exists entrada_foto_profissionais text not null default '',
  add column if not exists entrada_sem_fotos text not null default '',
  add column if not exists entrada_menu_controle text not null default '',
  add column if not exists entrada_funcionario_nome text not null default '',
  add column if not exists entrada_nome_funcionario_invalido text not null default '',
  add column if not exists entrada_funcionario_estabelecimento text not null default '',
  add column if not exists entrada_funcionario_registrado text not null default '',
  add column if not exists entrada_suporte text not null default '',
  add column if not exists entrada_cliente_indisponivel text not null default '',
  add column if not exists entrada_cliente_sem_agenda text not null default '',
  add column if not exists entrada_cliente_agenda text not null default '',
  add column if not exists entrada_cliente_reconhecido text not null default '',
  add column if not exists entrada_cliente_agenda_ajuda text not null default '',
  add column if not exists entrada_cliente_horario_mudou text not null default '',
  add column if not exists entrada_cliente_contato_estabelecimento text not null default '',
  add column if not exists entrada_cliente_cancelamento_confirmacao text not null default '',
  add column if not exists entrada_cliente_cancelado text not null default '',
  add column if not exists entrada_cliente_cancelamento_falhou text not null default '',
  add column if not exists entrada_cliente_horario_invalido text not null default '',
  add column if not exists entrada_cliente_horario_indisponivel text not null default '',
  add column if not exists entrada_cliente_alteracao_cancelada text not null default '',
  add column if not exists entrada_cliente_confirmacao text not null default '',
  add column if not exists entrada_cliente_numero_invalido text not null default '',
  add column if not exists entrada_cliente_remarcacao_invalida text not null default '',
  add column if not exists entrada_cliente_remarcar_confirmacao text not null default '',
  add column if not exists entrada_cliente_remarcado text not null default '',
  add column if not exists entrada_cliente_remarcacao_falhou text not null default '';

reset role;
