import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { HttpError, badRequest, forbidden, notFound } from '../lib/errors.js';
import { parse, parseId } from '../lib/validation.js';
import { requireAuth } from '../middleware/auth.js';
import { READER_SCHEMA_SQL, isConstraintError } from '../db/index.js';

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supabase = supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey) : null;

const READ_URL_TTL_S = 600; // o leitor baixa o PDF aos poucos: o link vale 10 minutos
const MAX_ANNOTATIONS_PER_SET = 3000;
const SET_CODE = /^[A-Za-z0-9_-]{6,32}$/;
const CHAT_BUCKET = 'chat-attachments';

/* ---- validação das marcações: coordenadas sempre entre 0 e 1 (proporção da página) ---- */
const unit = z.number().min(0).max(1);
const annotationSchema = z
  .object({
    page: z.number().int().min(1).max(20000),
    kind: z.enum(['highlight', 'underline', 'pen', 'comment']),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'Cor inválida.')
      .default('#F5C542'),
    note: z.string().trim().max(500, 'O texto deve ter no máximo 500 caracteres.').default(''),
    data: z.object({
      rects: z.array(z.tuple([unit, unit, unit, unit])).min(1).max(80).optional(),
      points: z.array(z.tuple([unit, unit])).min(2).max(1500).optional(),
      width: z.number().min(0.0005).max(0.02).optional(),
      x: unit.optional(),
      y: unit.optional(),
    }),
  })
  .superRefine((value, ctx) => {
    const { kind, data, note } = value;
    const fail = (message) => ctx.addIssue({ code: 'custom', path: ['data'], message });
    if ((kind === 'highlight' || kind === 'underline') && !data.rects) fail('Marque um trecho de texto.');
    if (kind === 'pen' && !data.points) fail('Traço inválido.');
    if (kind === 'comment' && (data.x === undefined || data.y === undefined)) fail('Posição do comentário inválida.');
    if (kind === 'comment' && !note) ctx.addIssue({ code: 'custom', path: ['note'], message: 'Escreva o comentário.' });
  });

const sourceSchema = z.object({
  material: z.coerce.number().int().min(1).optional(),
  c: z.coerce.number().int().min(1).optional(),
  m: z.coerce.number().int().min(1).optional(),
});

/** Tira o prefixo "uuid-" que o chat põe no nome do arquivo. */
const chatFileName = (storagePath) =>
  String(storagePath || '')
    .split('/')
    .pop()
    .replace(/^[0-9a-f-]{36}-/i, '') || 'arquivo.pdf';

const toIso = (date) => new Date(date).toISOString().replace(/\.\d{3}Z$/, 'Z');

export function readerRouter({ db, config }) {
  const router = Router();
  const localStorage = config.nodeEnv === 'test';

  const limiter = config.rateLimit.enabled
    ? rateLimit({
        windowMs: 60_000,
        limit: 120,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        message: { error: { code: 'RATE_LIMITED', message: 'Muitas marcações seguidas. Aguarde um instante.' } },
      })
    : (_req, _res, next) => next();

  router.use(requireAuth);

  // Garante que as tabelas das marcações existem. Se faltarem (ex.: o contador de migrações do banco já
  // passou do número de migrações do código), cria na hora: o SQL é idempotente.
  let tablesReady = false;
  const hasTables = async () => Boolean((await db.get("SELECT to_regclass('annotation_sets') AS t"))?.t);
  router.use(async (_req, _res, next) => {
    try {
      if (!tablesReady) {
        if (!(await hasTables())) {
          console.warn('[leitor] tabelas das marcações ausentes; criando agora...');
          await db.pool.query(READER_SCHEMA_SQL);
        }
        tablesReady = true;
      }
      next();
    } catch (err) {
      next(err);
    }
  });

  /* ---------- origem do PDF (apostila ou anexo do chat) ---------- */

  /** Confere que o PDF existe e que a pessoa pode vê-lo. Devolve um resumo + como identificá-lo nas tabelas. */
  async function loadSource(ref, user) {
    const { material, c, m } = parse(sourceSchema, ref);
    if (material !== undefined) {
      const row = await db.get('SELECT id, title, file_name, storage_key FROM materials WHERE id = $1', [material]);
      if (!row) throw notFound('Apostila não encontrada.');
      if (!/\.pdf$/i.test(row.file_name)) throw badRequest('O leitor abre apenas arquivos PDF.');
      return {
        kind: 'material',
        title: row.title,
        fileName: row.file_name,
        storageKey: row.storage_key,
        ref: { material: row.id },
        column: 'material_id',
        value: row.id,
      };
    }
    if (c !== undefined && m !== undefined) {
      const row = await db.get(
        `SELECT m.id, m.community_id, m.attachment_url, m.attachment_type
           FROM community_messages m WHERE m.id = $1 AND m.community_id = $2`,
        [m, c],
      );
      if (!row || !row.attachment_url) throw notFound('Arquivo não encontrado.');
      const member = await db.get('SELECT 1 AS ok FROM community_members WHERE community_id = $1 AND user_id = $2', [
        c,
        user.id,
      ]);
      if (!member) throw forbidden('Entre na comunidade para abrir este arquivo.');
      if (row.attachment_type !== 'application/pdf') throw badRequest('O leitor abre apenas arquivos PDF.');
      const fileName = chatFileName(row.attachment_url);
      return {
        kind: 'chat',
        title: fileName,
        fileName,
        storageKey: row.attachment_url,
        ref: { c: row.community_id, m: row.id },
        column: 'message_id',
        value: row.id,
      };
    }
    throw badRequest('Informe qual arquivo abrir.');
  }

  async function signedUrl(bucket, key, options) {
    if (!supabase) throw new HttpError(503, 'STORAGE_UNAVAILABLE', 'Armazenamento indisponível.');
    const { data, error } = await supabase.storage.from(bucket).createSignedUrl(key, READ_URL_TTL_S, options);
    if (error?.statusCode === '404' || error?.code === 'NoSuchKey' || /not found/i.test(error?.message || '')) {
      throw notFound('O arquivo não está mais no armazenamento.');
    }
    if (error || !data?.signedUrl) {
      console.error('Erro ao gerar link do PDF:', error);
      throw new HttpError(502, 'STORAGE_ERROR', 'Não foi possível acessar o arquivo.');
    }
    return data.signedUrl;
  }

  const mySetOf = async (source, userId) =>
    (
      await db.get(`SELECT code FROM annotation_sets WHERE owner_id = $1 AND ${source.column} = $2`, [
        userId,
        source.value,
      ])
    )?.code ?? null;

  router.get('/source', async (req, res) => {
    const source = await loadSource(req.query, req.user);
    let url;
    let downloadUrl;
    if (source.kind === 'material') {
      downloadUrl = `/api/materials/${source.value}/download`;
      url = localStorage
        ? `/api/reader/file/material/${source.value}`
        : await signedUrl('materials', source.storageKey);
    } else {
      // anexos antigos guardam o endereço completo; os novos guardam só o caminho no armazenamento
      const direct = /^https?:\/\//i.test(source.storageKey);
      url = direct ? source.storageKey : await signedUrl(CHAT_BUCKET, source.storageKey);
      downloadUrl = direct
        ? source.storageKey
        : await signedUrl(CHAT_BUCKET, source.storageKey, { download: source.fileName });
    }
    res.json({
      kind: source.kind,
      title: source.title,
      fileName: source.fileName,
      url,
      downloadUrl,
      source: source.ref,
      mySet: await mySetOf(source, req.user.id),
    });
  });

  /** Só para testes e desenvolvimento local (o disco da Vercel não guarda arquivos). */
  router.get('/file/material/:id', async (req, res) => {
    if (!localStorage) throw notFound();
    const row = await db.get('SELECT file_name, storage_key FROM materials WHERE id = $1', [parseId(req.params.id)]);
    if (!row) throw notFound('Apostila não encontrada.');
    const file = path.join(config.uploadDir, path.basename(row.storage_key));
    if (!fs.existsSync(file)) throw notFound('Arquivo não encontrado.');
    res.type('application/pdf').set('Content-Disposition', 'inline').sendFile(file);
  });

  /* ---------- conjuntos de marcações (o link que se compartilha) ---------- */

  const loadSet = async (code, user) => {
    if (!SET_CODE.test(code)) throw notFound('Link de marcações não encontrado.');
    const set = await db.get(
      `SELECT s.*, u.name AS owner_name
         FROM annotation_sets s JOIN users u ON u.id = s.owner_id
        WHERE s.code = $1`,
      [code],
    );
    if (!set) throw notFound('Link de marcações não encontrado.');
    // quem pode ver o PDF pode ver e marcar o conjunto
    const source = await loadSource(
      set.material_id
        ? { material: set.material_id }
        : {
            c: (await db.get('SELECT community_id FROM community_messages WHERE id = $1', [set.message_id]))
              ?.community_id,
            m: set.message_id,
          },
      user,
    );
    return { set, source };
  };

  const toAnnotation = (row, me, setOwnerId, isAdmin) => ({
    id: row.id,
    page: row.page,
    kind: row.kind,
    color: row.color,
    data: row.data,
    note: row.note,
    createdAt: toIso(row.created_at),
    author: { id: row.user_id, name: row.author },
    mine: row.user_id === me,
    canDelete: row.user_id === me || setOwnerId === me || Boolean(isAdmin),
  });

  const annotationsOf = (setId) =>
    db.all(
      `SELECT a.*, u.name AS author
         FROM annotations a JOIN users u ON u.id = a.user_id
        WHERE a.set_id = $1
        ORDER BY a.id ASC`,
      [setId],
    );

  router.post('/sets', limiter, async (req, res) => {
    const source = await loadSource(req.body, req.user);
    let created = false;
    let code = await mySetOf(source, req.user.id);
    for (let attempt = 0; !code && attempt < 5; attempt++) {
      try {
        const row = await db.get(
          `INSERT INTO annotation_sets (code, ${source.column}, owner_id)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING code`,
          [randomBytes(8).toString('base64url'), source.value, req.user.id],
        );
        created = Boolean(row);
        code = row?.code ?? (await mySetOf(source, req.user.id));
      } catch (err) {
        if (!isConstraintError(err)) throw err;
      }
    }
    if (!code) throw new HttpError(500, 'SET_FAILED', 'Não foi possível criar o link de marcações.');
    res.status(created ? 201 : 200).json({ code });
  });

  router.get('/sets/:code', async (req, res) => {
    const { set, source } = await loadSet(req.params.code, req.user);
    const rows = await annotationsOf(set.id);
    res.json({
      set: {
        code: set.code,
        owner: { id: set.owner_id, name: set.owner_name },
        mine: set.owner_id === req.user.id,
        createdAt: toIso(set.created_at),
      },
      source: source.ref,
      annotations: rows.map((row) => toAnnotation(row, req.user.id, set.owner_id, req.user.is_admin)),
    });
  });

  router.post('/sets/:code/annotations', limiter, async (req, res) => {
    const { set } = await loadSet(req.params.code, req.user);
    const input = parse(annotationSchema, req.body);
    const { n } = await db.get('SELECT COUNT(*)::int AS n FROM annotations WHERE set_id = $1', [set.id]);
    if (n >= MAX_ANNOTATIONS_PER_SET) throw badRequest('Este conjunto já tem marcações demais.');
    const { id } = await db.get(
      `INSERT INTO annotations (set_id, user_id, page, kind, color, data, note)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) RETURNING id`,
      [set.id, req.user.id, input.page, input.kind, input.color, JSON.stringify(input.data), input.note],
    );
    const row = await db.get(
      `SELECT a.*, u.name AS author FROM annotations a JOIN users u ON u.id = a.user_id WHERE a.id = $1`,
      [id],
    );
    res.status(201).json({ item: toAnnotation(row, req.user.id, set.owner_id, req.user.is_admin) });
  });

  router.delete('/sets/:code/annotations/:id', async (req, res) => {
    const { set } = await loadSet(req.params.code, req.user);
    const id = parseId(req.params.id);
    const row = await db.get('SELECT id, user_id FROM annotations WHERE id = $1 AND set_id = $2', [id, set.id]);
    if (!row) throw notFound('Marcação não encontrada.');
    if (row.user_id !== req.user.id && set.owner_id !== req.user.id && !req.user.is_admin) {
      throw forbidden('Você só pode apagar as suas marcações.');
    }
    await db.run('DELETE FROM annotations WHERE id = $1', [id]);
    res.status(204).end();
  });

  // Erros inesperados aparecem no terminal com o contexto (os esperados, como 403/404, não).
  router.use((err, req, _res, next) => {
    if (!(err instanceof HttpError)) console.error('[leitor]', req.method, req.originalUrl, err);
    next(err);
  });

  return router;
}
