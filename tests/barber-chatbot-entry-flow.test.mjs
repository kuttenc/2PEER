import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const [barbearia, actions, schema, migration, html, app] = await Promise.all([
  readFile(new URL("supabase/functions/peixeiro/barbearia.ts", root), "utf8"),
  readFile(new URL("supabase/functions/peixeiro/acoes.ts", root), "utf8"),
  readFile(new URL("tools/_barber_schema.sql", root), "utf8"),
  readFile(new URL("tools/20261201_barber_chatbot_entry_messages.sql", root), "utf8"),
  readFile(new URL("painel/index.html", root), "utf8"),
  readFile(new URL("painel/app.js", root), "utf8"),
]);

const defaults = barbearia.match(/const MENSAGENS_ENTRADA_PADRAO = \{([\s\S]*?)\} as const;/)?.[1] || "";
const fields = [...defaults.matchAll(/^\s{2}(entrada_[a-z0-9_]+):/gm)].map((match) => match[1]);

test("the unknown-contact menu retains the requested options and support command", () => {
  for (const text of [
    "Ainda não reconheço este número",
    "1 — Tenho um estabelecimento e quero cadastrar",
    "2 — Trabalho em um estabelecimento e quero pedir acesso",
    "3 — Sou cliente e quero consultar ou mudar meu horário",
    "4 — Quero conhecer o menu de controle",
    "FALAR COM SUPORTE",
  ]) assert.ok(defaults.includes(text), `menu must include ${text}`);
});

test("the new-establishment path publishes the page before replying with its link", () => {
  const start = barbearia.indexOf('if (estado.estado === "novo_estabelecimento_nome")');
  const end = barbearia.indexOf('if (estado.estado === "novo_estabelecimento_equipe")', start);
  const branch = barbearia.slice(start, end);
  assert.ok(start >= 0 && end > start);
  const publicar = branch.indexOf("const pagina = await publicarPagina(telefone)");
  const respostaComLink = branch.indexOf("return await responderEntrada(telefone, mensagem,", publicar);
  assert.ok(publicar >= 0 && respostaComLink > publicar);
  assert.match(branch, /pagina\.ok\s*\?\s*mensagemEntrada\(textos, "entrada_cadastro_publicado"/);
  assert.match(branch, /site: pagina\.url \|\| ""/);
  assert.match(defaults, /entrada_cadastro_publicado:[\s\S]*?\{site\}/);
  assert.match(defaults, /entrada_cadastro_pendente:[\s\S]*?não consegui publicar/);
});

test("every editable entry message is persisted and exposed in the flow editor", () => {
  assert.ok(fields.length > 30);
  for (const field of fields) {
    assert.ok(migration.includes(`add column if not exists ${field} `), `${field} is in the additive migration`);
    assert.ok(schema.includes(`${field} text not null`), `${field} is in the base schema`);
    assert.ok(actions.includes(`"${field}"`), `${field} is accepted by the panel save action`);
    assert.ok(app.includes(`"${field}"`), `${field} is loaded and saved by the editor`);
  }
  assert.match(html, /data-tela="chatbot">Fluxo do Chatbot/);
  assert.match(html, /id="formChatbotFluxo"/);
  assert.match(app, /CARREGA\.chatbot = carregarFluxoChatbot/);
});

test("the chatbot flow hash is accepted by the panel router", () => {
  const routes = app.match(/var TELAS = \[([^\]]+)\]/)?.[1] || "";
  assert.match(routes, /"chatbot"/);
});

test("the initial menu flow makes all choices and their editable messages discoverable", () => {
  for (const step of [
    "Fluxo completo do menu inicial",
    "Opção 1 — cadastrar estabelecimento",
    "Opção 2 — pedir acesso",
    "Opção 3 — consultar agenda",
    "Opção 4 — menu de controle",
    "FALAR COM SUPORTE",
  ]) assert.ok(html.includes(step), `flow map must include ${step}`);
  for (const target of [
    "cfMenuEntrada",
    "cfPerguntaNome",
    "cfFuncionarioNome",
    "cfClienteAgenda",
    "cfMenuControle",
    "cfSuporte",
  ]) {
    assert.ok(html.includes(`data-chatbot-scroll="${target}"`), `${target} has a shortcut`);
    assert.ok(html.includes(`id="${target}"`), `${target} is a real editable field`);
  }
  assert.match(app, /data-chatbot-scroll/);
});
