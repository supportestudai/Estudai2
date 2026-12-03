import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { HttpError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { notifyUser } from '../lib/notifications.js';
import { recordActivity } from '../lib/activities.js';
import { parse, parseId, schemas } from '../lib/validation.js';
import { requireAuth } from '../middleware/auth.js';
import { isConstraintError } from '../db/index.js';

const CHAT_PAGE = 100; // máximo de mensagens por resposta
const CHAT_OLDER_PAGE = 50; // quantas "mensagens anteriores" vêm por clique
const CHAT_BUCKET = 'chat-attachments';

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

const supabase = supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey) : null;

function cleanChatFileName(raw) {
  return (
    String(raw || 'arquivo')
      .replace(/\\/g, '/')
      .split('/')
      .pop()
      .replace(/[^\w.-]/g, '_')
      .slice(0, 120) || 'arquivo'
  );
}

const toApi = (row) => ({
  id: row.id,
  name: row.name,
  description: row.description,
  members: row.members,
  joined: Boolean(row.joined),
  mine: Boolean(row.mine),
});

// Mesmo formato de antes (sem milissegundos): 2026-11-13T17:54:52Z
const toIso = (date) => new Date(date).toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * Links assinados dos anexos valem 1 hora. Guardamos cada um por 30 min (por instância),
 * assim o chat — que atualiza sozinho — não pede ao Supabase um link novo a cada ciclo.
 */
const SIGNED_TTL_S = 3600;
const SIGNED_CACHE_MS = 30 * 60 * 1000;
const SIGNED_CACHE_MAX = 2000;
const signedCache = new Map(); // caminho -> { url, exp }

const cachedSignedUrl = (key) => {
  const hit = signedCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.url;
  if (hit) signedCache.delete(key);
  return null;
};

const rememberSignedUrl = (key, url) => {
  if (signedCache.size >= SIGNED_CACHE_MAX) signedCache.delete(signedCache.keys().next().value);
  signedCache.set(key, { url, exp: Date.now() + SIGNED_CACHE_MS });
};

/** Gera de uma vez (1 chamada) os links dos anexos que ainda não estão no cache. */
async function prefetchSignedUrls(keys) {
  if (!supabase) return;
  const missing = [...new Set(keys)].filter((k) => k && !k.startsWith('http') && !cachedSignedUrl(k));
  if (missing.length < 2) return; // com 0 ou 1, o caminho normal já resolve
  const { data, error } = await supabase.storage.from(CHAT_BUCKET).createSignedUrls(missing, SIGNED_TTL_S);
  if (error || !Array.isArray(data)) return; // se falhar, cada mensagem tenta sozinha (como antes)
  for (const item of data) {
    if (!item.error && item.signedUrl && item.path) rememberSignedUrl(item.path, item.signedUrl);
  }
}

export function communitiesRouter({ db, config }) {
  const router = Router();

  // $1 = id do usuário logado
  const select = `
    SELECT c.id, c.name::text AS name, c.description,
           (SELECT COUNT(*) FROM community_members cm WHERE cm.community_id = c.id)::int AS members,
           EXISTS (SELECT 1 FROM community_members cm WHERE cm.community_id = c.id AND cm.user_id = $1) AS joined,
           COALESCE(c.created_by = $1, false) AS mine
      FROM communities c`;

  // Filtros: q (texto), joined (participo), owned (administro), sort (recent|popular|name)
  const list = (me, q, joined, owned, sort) => {
    const order =
      sort === 'popular'
        ? `members DESC, c.created_at DESC`
        : sort === 'name'
          ? `c.name::text ASC`
          : sort === 'recent'
            ? `c.created_at DESC, c.id DESC`
            : `c.is_official, CASE WHEN c.is_official THEN c.id ELSE -c.id END`;
    return db.all(
      `${select}
     WHERE ($2::text = '' OR position(lower(unaccent($2::text)) IN lower(unaccent(c.name::text || ' ' || c.description))) > 0)
       AND ($3::int = 0 OR EXISTS (SELECT 1 FROM community_members cm WHERE cm.community_id = c.id AND cm.user_id = $1))
       AND ($4::int = 0 OR c.created_by = $1)
     ORDER BY ${order}`,
      [me, q, joined, owned],
    );
  };
  const byId = (id, me) => db.get(`${select} WHERE c.id = $2`, [me, id]);

  const join = (communityId, userId) =>
    db.run('INSERT INTO community_members (community_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
      communityId,
      userId,
    ]);

  const listMembers = (communityId) =>
    db.all(
      `SELECT u.id, u.name, COALESCE(c.created_by = u.id, false) AS owner
         FROM community_members cm
         JOIN users u ON u.id = cm.user_id
         JOIN communities c ON c.id = cm.community_id
        WHERE cm.community_id = $1
        ORDER BY owner DESC, cm.joined_at ASC, u.id ASC`,
      [communityId],
    );

  /**
   * Mensagens do chat em ordem cronológica.
   * - sem filtros: as últimas CHAT_PAGE;
   * - since: só as mensagens a partir desse instante (o app manda o início do dia: "mensagens de hoje");
   * - before: só as anteriores a esse id (botão "Ver mensagens anteriores").
   * hasMore diz se ainda existe algo mais antigo que o primeiro item devolvido.
   */
  const listMessages = async (communityId, { since = null, before = null, limit = CHAT_PAGE } = {}) => {
    const rows = await db.all(
      `SELECT * FROM (
       SELECT m.id, m.body, m.created_at, m.user_id, u.name AS author, m.attachment_url, m.attachment_type
         FROM community_messages m JOIN users u ON u.id = m.user_id
        WHERE m.community_id = $1
          AND ($2::timestamptz IS NULL OR m.created_at >= $2::timestamptz)
          AND ($3::int IS NULL OR m.id < $3::int)
        ORDER BY m.id DESC LIMIT ${limit + 1}
     ) recent ORDER BY id ASC`,
      [communityId, since, before],
    );
    const overflow = rows.length > limit;
    if (overflow) rows.shift();
    let hasMore = overflow;
    if (!hasMore) {
      const older = await db.get(
        `SELECT EXISTS (
           SELECT 1 FROM community_messages
            WHERE community_id = $1
              AND ($2::int IS NOT NULL AND id < $2::int
                   OR $2::int IS NULL AND $3::timestamptz IS NOT NULL AND created_at < $3::timestamptz)
         ) AS found`,
        [communityId, rows.length ? rows[0].id : null, since],
      );
      hasMore = Boolean(older?.found);
    }
    return { rows, hasMore };
  };

  const messageById = (id, communityId) =>
    db.get(
      `SELECT m.id, m.body, m.created_at, m.user_id, u.name AS author, m.attachment_url, m.attachment_type
       FROM community_messages m JOIN users u ON u.id = m.user_id
      WHERE m.id = $1 AND m.community_id = $2`,
      [id, communityId],
    );

  const load = async (id, me) => {
    const row = await byId(id, me);
    if (!row) throw notFound('Comunidade não encontrada.');
    return row;
  };

  /** Só quem participa da comunidade lê e escreve no chat. */
  const loadAsMember = async (id, me) => {
    const row = await load(id, me);
    if (!row.joined) {
      throw forbidden('Entre na comunidade para ver o chat e os participantes.');
    }
    return row;
  };

  const toMessage = async (row, me, isOwner) => {
    let attachmentUrl = row.attachment_url || null;

    if (attachmentUrl && !attachmentUrl.startsWith('http')) {
      const cached = cachedSignedUrl(attachmentUrl);
      if (cached) {
        attachmentUrl = cached;
      } else {
        const { data, error } = await supabase.storage
          .from(CHAT_BUCKET)
          .createSignedUrl(attachmentUrl, SIGNED_TTL_S);

        if (error) {
          console.error('Erro ao gerar link do anexo:', error);
          throw new HttpError(502, 'STORAGE_ERROR', 'Não foi possível acessar o anexo.');
        }

        rememberSignedUrl(attachmentUrl, data.signedUrl);
        attachmentUrl = data.signedUrl;
      }
    }

    return {
      id: row.id,
      body: row.body,
      createdAt: toIso(row.created_at),
      author: { id: row.user_id, name: row.author },
      mine: row.user_id === me,
      canDelete: row.user_id === me || isOwner,
      attachmentUrl,
      attachmentType: row.attachment_type || null,
    };
  };

  const chatLimiter = config.rateLimit.enabled
    ? rateLimit({
        windowMs: 60_000,
        limit: 40,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        message: {
          error: {
            code: 'RATE_LIMITED',
            message: 'Você está enviando mensagens rápido demais. Aguarde um instante.',
          },
        },
      })
    : (_req, _res, next) => next();

  router.use(requireAuth);

  router.get('/', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const joined = req.query.joined === '1' || req.query.joined === 'true' ? 1 : 0;
    const owned = req.query.owned === '1' || req.query.owned === 'true' ? 1 : 0;
    const sort = ['recent', 'popular', 'name', 'default'].includes(req.query.sort)
      ? req.query.sort
      : 'default';
    const items = (await list(req.user.id, q, joined, owned, sort)).map(toApi);
    res.json({ items });
  });

  router.post('/', async (req, res) => {
    const { name, description } = parse(schemas.community, req.body);
    let id;
    try {
      id = await db.transaction(async (tx) => {
        const created = await tx.get(
          'INSERT INTO communities (name, description, created_by) VALUES ($1, $2, $3) RETURNING id',
          [name, description, req.user.id],
        );
        // quem cria já é membro
        await tx.run('INSERT INTO community_members (community_id, user_id) VALUES ($1, $2)', [
          created.id,
          req.user.id,
        ]);
        return created.id;
      });
    } catch (err) {
      if (isConstraintError(err)) {
        throw conflict(
          'NAME_TAKEN',
          'Já existe uma comunidade com esse nome. Entre nela ou escolha outro nome.',
        );
      }
      throw err;
    }
    res.status(201).json({ item: toApi(await load(id, req.user.id)) });
  });

  router.get('/:id', async (req, res) => {
    res.json({ item: toApi(await load(parseId(req.params.id), req.user.id)) });
  });

  router.put('/:id/membership', async (req, res) => {
    const id = parseId(req.params.id);
    await load(id, req.user.id);
    const inserted = await join(id, req.user.id);
    if (inserted > 0) {
      const joinedTo = await db.get('SELECT name FROM communities WHERE id = $1', [id]);
      await recordActivity(db, { userId: req.user.id, type: 'join', title: joinedTo?.name });
    }

    // Notifica o criador da comunidade (sem som; só no sininho)
    if (inserted > 0) {
      try {
        const community = await db.get(
          'SELECT id, name, created_by FROM communities WHERE id = $1',
          [id],
        );
        if (community?.created_by && community.created_by !== req.user.id) {
          await notifyUser(db, {
            userId: community.created_by,
            type: 'community_join',
            title: 'Novo membro na sua comunidade',
            body: `${req.user.name || 'Alguém'} entrou em “${community.name}”.`,
            link: 'plataforma.html#comunidades',
          });
        }
      } catch (err) {
        console.error('[notif] community_join:', err.message);
      }
    }

    res.json({ item: toApi(await load(id, req.user.id)) });
  });

  router.delete('/:id/membership', async (req, res) => {
    const id = parseId(req.params.id);
    const community = await load(id, req.user.id);
    const removed = await db.run('DELETE FROM community_members WHERE community_id = $1 AND user_id = $2', [
      id,
      req.user.id,
    ]);
    if (removed > 0) {
      await recordActivity(db, { userId: req.user.id, type: 'leave', title: community.name });
    }
    res.json({ item: toApi(await load(id, req.user.id)) });
  });

  router.delete('/:id', async (req, res) => {
    const row = await load(parseId(req.params.id), req.user.id);
    if (!row.mine && !req.user.is_admin)
      throw forbidden('Só quem criou a comunidade ou um administrador pode excluí-la.');
    await db.run('DELETE FROM communities WHERE id = $1', [row.id]);
    res.status(204).end();
  });

  /* ---- Participantes e chat (somente membros) ---- */

  router.get('/:id/members', async (req, res) => {
    const id = parseId(req.params.id);
    await loadAsMember(id, req.user.id);
    const items = (await listMembers(id)).map((m) => ({
      id: m.id,
      name: m.name,
      owner: Boolean(m.owner),
      me: m.id === req.user.id,
    }));
    res.json({ items });
  });

  /** Lê ?since=<data ISO>, ?before=<id> e ?limit=<n> do chat. */
  const messageFilters = (query) => {
    let since = null;
    if (query.since !== undefined) {
      const date = typeof query.since === 'string' ? new Date(query.since) : null;
      if (!date || Number.isNaN(date.getTime())) throw badRequest('Data inválida.');
      since = date.toISOString();
    }
    let before = null;
    let limit = CHAT_PAGE;
    if (query.before !== undefined) {
      before = parseId(query.before);
      const asked = Number.parseInt(query.limit, 10);
      limit = Number.isFinite(asked) ? Math.min(Math.max(asked, 1), CHAT_PAGE) : CHAT_OLDER_PAGE;
    }
    return { since, before, limit };
  };

  router.get('/:id/messages', async (req, res) => {
    const id = parseId(req.params.id);
    const community = await loadAsMember(id, req.user.id);
    const { rows, hasMore } = await listMessages(id, messageFilters(req.query));
    await prefetchSignedUrls(rows.map((m) => m.attachment_url));

    const items = await Promise.all(rows.map((m) => toMessage(m, req.user.id, community.mine)));

    res.json({ items, hasMore });
  });
  router.post('/:id/attachments/upload-url', chatLimiter, async (req, res) => {
    const id = parseId(req.params.id);
    await loadAsMember(id, req.user.id);

    if (!supabase) {
      throw new HttpError(503, 'STORAGE_UNAVAILABLE', 'Armazenamento indisponível.');
    }

    const fileName = cleanChatFileName(req.body?.fileName);
    const contentType =
      typeof req.body?.contentType === 'string'
        ? req.body.contentType.slice(0, 150)
        : 'application/octet-stream';

    const size = Number(req.body?.size);

    if (!Number.isFinite(size) || size <= 0 || size > config.uploadMaxBytes) {
      throw badRequest('Arquivo inválido ou maior que o limite permitido.');
    }

    const path = `${id}/${req.user.id}/${randomUUID()}-${fileName}`;

    const { data, error } = await supabase.storage
      .from(CHAT_BUCKET)
      .createSignedUploadUrl(path, { upsert: false });

    if (error) {
      console.error('Erro ao criar autorização de upload:', error);
      throw new HttpError(502, 'STORAGE_ERROR', 'Não foi possível preparar o envio do arquivo.');
    }

    res.json({ path, token: data.token, contentType });
  });

  router.post('/:id/attachments/complete', chatLimiter, async (req, res) => {
    const id = parseId(req.params.id);
    const community = await loadAsMember(id, req.user.id);

    if (!supabase) {
      throw new HttpError(503, 'STORAGE_UNAVAILABLE', 'Armazenamento indisponível.');
    }

    const { path, body, attachmentType } = req.body || {};
    const prefix = `${id}/${req.user.id}/`;

    if (typeof path !== 'string' || !path.startsWith(prefix) || path.slice(prefix.length).includes('/')) {
      throw badRequest('Caminho do anexo inválido.');
    }

    const { data: fileInfo, error: infoError } = await supabase.storage.from(CHAT_BUCKET).info(path);

    if (infoError || !fileInfo) {
      throw badRequest('O arquivo não foi encontrado no armazenamento.');
    }

    const { error: urlError } = await supabase.storage.from(CHAT_BUCKET).createSignedUrl(path, 3600);

    if (urlError) {
      console.error('Erro ao gerar link do anexo:', urlError);
      throw new HttpError(502, 'STORAGE_ERROR', 'Não foi possível gerar o link do arquivo.');
    }

    const messageBody = typeof body === 'string' ? body.slice(0, 5000) : '';
    const type =
      typeof attachmentType === 'string' ? attachmentType.slice(0, 150) : 'application/octet-stream';

    const { id: messageId } = await db.get(
      `INSERT INTO community_messages
      (community_id, user_id, body, attachment_url, attachment_type)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
      [id, req.user.id, messageBody, path, type],
    );

    const row = await messageById(messageId, id);
    const item = await toMessage(row, req.user.id, community.mine);

    res.status(201).json({ item });
  });

  router.post('/:id/messages', chatLimiter, async (req, res) => {
    const id = parseId(req.params.id);
    const community = await loadAsMember(id, req.user.id);
    const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';

    if (!body) {
      throw badRequest('A mensagem não pode estar vazia.');
    }
    if (body.length > 1000) {
      throw badRequest('A mensagem deve ter no máximo 1000 caracteres.');
    }

    const { id: messageId } = await db.get(
      `INSERT INTO community_messages
      (community_id, user_id, body, attachment_url, attachment_type)
     VALUES ($1, $2, $3, NULL, NULL)
     RETURNING id`,
      [id, req.user.id, body],
    );

    const row = await messageById(messageId, id);
    const item = await toMessage(row, req.user.id, community.mine);

    res.status(201).json({ item });
  });

  router.delete('/:id/messages/:messageId', async (req, res) => {
    const id = parseId(req.params.id);
    const community = await loadAsMember(id, req.user.id);
    const messageId = parseId(req.params.messageId);

    const row = await messageById(messageId, id);

    if (!row) {
      throw notFound('Mensagem não encontrada.');
    }

    if (row.user_id !== req.user.id && !community.mine) {
      throw forbidden('Você só pode excluir as suas mensagens.');
    }

    await db.run('DELETE FROM community_messages WHERE id = $1', [messageId]);

    res.status(204).end();
  });

  return router;
}