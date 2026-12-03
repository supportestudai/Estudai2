# API

Base: mesma origem do site (`/api`). Autenticação por cookie `estudai_sid` (HttpOnly, SameSite=Lax).
Erros seguem sempre o formato `{ "error": { "code", "message", "fields"? } }`.

| Método | Rota | Auth | Descrição |
| --- | --- | --- | --- |
| GET | `/api/health` | não | Verificação de saúde |
| POST | `/api/auth/register` | não | Cria conta `{name, email, password}` → 201 |
| POST | `/api/auth/login` | não | `{email, password, remember?}` → cria sessão |
| POST | `/api/auth/logout` | — | Encerra a sessão → 204 |
| GET | `/api/auth/me` | sim | Usuário logado |
| POST | `/api/auth/forgot-password` | não | `{email}` → mensagem genérica (não revela se o e-mail existe). Envia link por SMTP |
| GET | `/api/auth/reset-password/validate?token=` | não | `{valid, reason?}` |
| POST | `/api/auth/reset-password` | não | `{token, password}` → nova senha; invalida token e sessões |
| GET | `/api/materials?q=&category=` | sim | Lista `{items, total}` (busca sem acento/caixa; máx. 500) |
| POST | `/api/materials` | sim | `multipart/form-data`: `title, discipline, category, description?, file` |
| GET | `/api/materials/:id/download` | sim | Baixa o arquivo e soma 1 ao contador |
| DELETE | `/api/materials/:id` | autor | Exclui apostila e arquivo |
| GET | `/api/communities?q=&joined=1` | sim | Lista comunidades |
| POST | `/api/communities` | sim | `{name, description}`; criador entra como membro |
| PUT / DELETE | `/api/communities/:id/membership` | sim | Entrar / sair (idempotentes) |
| DELETE | `/api/communities/:id` | criador | Exclui comunidade |
| GET | `/api/communities/:id/messages` | membro | Chat. Sem filtros: últimas 100. `?since=<data ISO>` só a partir daquele instante (o app manda o início do dia = "mensagens de hoje"); `?before=<id>&limit=<1-100, padrão 50>` as anteriores (botão "Ver mensagens anteriores"). Resposta: `{items, hasMore}` (`hasMore` = ainda há algo mais antigo) |
| GET | `/api/reader/source?material=<id>` ou `?c=<comunidade>&m=<mensagem>` | sim | Leitor de PDF: título, `url` para o pdf.js (link assinado de 10 min), `downloadUrl`, `source` e `mySet` (código das marcações da pessoa, se houver). Anexo de chat exige ser membro |
| POST | `/api/reader/sets` | sim | `{material}` ou `{c, m}` → `{code}` (201 se criou, 200 se já existia). 1 conjunto por pessoa e arquivo; o `code` vai no link `/leitor/marcacoes/<code>` (o formato antigo `/leitor?marcacoes=<code>` continua funcionando) |
| GET | `/api/reader/sets/:code` | sim | `{set, source, annotations}`. Quem pode ver o PDF pode abrir o link |
| POST | `/api/reader/sets/:code/annotations` | sim | `{page, kind: highlight\|underline\|pen\|comment, color?, note?, data}` → 201. `data`: `rects` `[x,y,w,h]` (marca-texto/sublinhado), `points` `[x,y]` + `width` (caneta), `x`,`y` (comentário); tudo entre 0 e 1 (proporção da página). Máx. 3000 por conjunto |
| DELETE | `/api/reader/sets/:code/annotations/:id` | autor / dono do link / admin | Apaga uma marcação → 204 |
| POST | `/api/feedback` | sim | `{rating (1-5), category, area, message (10-1000), allowContact?}` → 201. Máx. 5 envios / 10 min por usuário |
| GET | `/api/feedback/mine` | sim | Feedbacks enviados pelo próprio usuário (20 mais recentes) |
| GET | `/api/admin/stats` | admin | Dashboard: usuários (mês / ao vivo), comunidades, totais e listas recentes |

O campo `isAdmin` (boolean) entra nas respostas de `/api/auth/me`, login e registro. Rotas `/api/admin/*` exigem `is_admin = true` no banco (403 caso contrário).

Códigos de erro usados pelo front: `EMAIL_NOT_FOUND`, `WRONG_PASSWORD`, `EMAIL_TAKEN`, `NAME_TAKEN`,
`FILE_TOO_LARGE`, `INVALID_FILE_TYPE`, `RATE_LIMITED`, `VALIDATION_ERROR`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`.

Feedback: `category` ∈ `Elogio | Sugestão | Problema | Outro`; `area` ∈ `Geral | Apostilas | Comunidades | Chat | Conta e login`.
