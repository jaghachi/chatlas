// Installed in GBrain's src/core/ops by install.mjs. No schema or search changes.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { hasScope } from '../scope.ts';
import { resolveReadEligibility } from '../eligibility/policy.ts';
import { resolveActiveEmbeddingColumnFromEngine } from '../search/embedding-column.ts';
import { readHnswIterativeScan } from '../search/hnsw-iterative-scan.ts';
import { resolvePostgresHalfvecStage1 } from '../search/vector-halfvec-index.ts';
import { supportsHnswIterativeScan } from '../vector-index.ts';
import { buildVisibilityClause } from '../search/sql-ranking.ts';
import { relationshipFilterSql } from '../link-validity.ts';
import { resolveEdgeTemporal } from './edge-temporal.ts';
import { OperationError, type Operation, type OperationContext } from './contract.ts';
import { parseSourceIdParam, readPolicyOpts } from './context.ts';
import { requestSourceScope } from './search-source-scope.ts';
import { scopedRawRead } from './scoped-raw-read.ts';

const id = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const ref = z.strictObject({
  slug: z.string().regex(new RegExp(`^chatlas/${id}/conversations/${id}/messages/${id}$`)),
  revision: z.string().regex(new RegExp(`^${id}$`)),
});
const input = z.strictObject({
  source_id: z.string().min(1).max(32),
  session: z.uuid(),
  phase: z.enum(['stage', 'rank', 'link_stage', 'links']),
  link_offset: z.int().nonnegative().optional(),
  offset: z.int().min(0),
  total: z.int().min(1).max(100_000),
  pages: z.array(ref).max(512),
});
type Ref = z.infer<typeof ref>;
type Batch = z.infer<typeof input>;
type Entry = Ref & { page: number | null };
type Match = {a: number; b: number | null; score: number | null};
interface Run {
  total: number;
  index: string;
  refs: Entry[];
  slugs: Set<string>;
  ranked: number;
  busy: boolean;
  last: number;
  timer?: ReturnType<typeof setTimeout>;
}
// Do not put manifests, credentials or vectors in storage. An interrupted
// traversal can safely start a new session. Keep concurrent work bounded.
const runs = new Map<string, Run>();
const ttl = 10 * 60_000;
const expire = () => {
  for (const [key, run] of runs) if (!run.busy && Date.now() - run.last >= ttl) {
    clearTimeout(run.timer);
    runs.delete(key);
  }
};
function invalid(): never {
  throw new OperationError('invalid_params', 'Invalid or expired Chatlas map request.', 'Start a new map session.');
}
function denied(): never {
  throw new OperationError('permission_denied', 'This connection cannot read the requested map.', 'Check the source and read grants.');
}
function grantKey(ctx: OperationContext, batch: Batch): string {
  const a = ctx.auth;
  if (!ctx.remote || !a?.clientId || !a.principal?.id || !hasScope(a.scopes, 'read') || a.workOnly ||
      a.sourceActive === false || a.fenceProjectionDegraded || a.grantProjectionDegraded ||
      a.delegatedSlugPrefixes ||
      !(a.allowedSources ?? [a.sourceId]).includes(batch.source_id)) denied();
  for (const list of [a.allowedOperations, a.boundTools]) {
    if (list && !['get_page', 'chatlas_neighbors'].every(op => list.includes(op))) denied();
    if (list && batch.phase.startsWith('link') && !list.includes('traverse_graph')) denied();
  }
  return createHash('sha256').update(JSON.stringify([
    a.clientId, a.principal, a.member, a.grantRevision, a.scopes, a.allowedOperations, a.boundTools,
    a.sourceId, a.allowedSources, a.minTrust, a.privatePages, batch.source_id,
  ])).digest('hex');
}

// The graph has its own manifest so it works even if vector ranking is
// disabled. Return only positions in that manifest and a relationship type.
async function links(ctx: OperationContext, b: Batch, run: Run, scope: {sourceId: string},
                     visibility: string, key: string) {
  const header = { protocol_version: 1, source_id: scope.sourceId, session: b.session,
    phase: b.phase, offset: b.offset, total: b.total, link_offset: b.link_offset };
  if (b.phase === 'link_stage') {
    if (b.link_offset !== 0 || run.refs.length !== b.offset || b.pages.some(p => run.slugs.has(p.slug))) invalid();
    for (const p of b.pages) {
      run.refs.push({ ...p, page: null });
      run.slugs.add(p.slug);
    }
    return { ...header, rows: [], more: true };
  }
  if (run.refs.length !== b.total || b.offset !== b.total || b.link_offset !== run.ranked) invalid();
  const temporal = await resolveEdgeTemporal(ctx, {}, 'chatlas_neighbors');
  const policy = await readPolicyOpts(ctx, scope);
  // The endpoints and any page that supplied the link must still be
  // readable. Resolve both revisions in the very same statement.
  const rows = await scopedRawRead<{a: number; b: number; kind: string}>(ctx.engine, scope, `
    WITH visible AS MATERIALIZED (
      SELECT (m.n - 1)::int AS n, p.id
      FROM unnest($2::text[], $3::uuid[]) WITH ORDINALITY AS m(slug, revision, n)
      JOIN pages p ON p.source_id = $1 AND p.slug = m.slug AND p.knowledge_revision = m.revision
      JOIN sources s ON s.id = p.source_id
      WHERE true ${visibility}
    )
    SELECT DISTINCT f.n AS a, t.n AS b, left(COALESCE(NULLIF(l.link_type,''),'reference'),80) AS kind
    FROM links l JOIN visible f ON f.id = l.from_page_id JOIN visible t ON t.id = l.to_page_id
    WHERE f.n <> t.n AND (l.origin_page_id IS NULL OR EXISTS (
      SELECT 1 FROM pages p JOIN sources s ON s.id = p.source_id
      WHERE p.id = l.origin_page_id AND p.source_id = $1 ${visibility}
    )) AND (${relationshipFilterSql('l', { ...temporal, excludePrivate: policy.excludePrivate })})
    ORDER BY a,b,kind LIMIT 513 OFFSET $4`,
    [scope.sourceId, run.refs.map(p => p.slug), run.refs.map(p => p.revision), run.ranked]);
  const more = rows.length > 512;
  if (!more) runs.delete(key);
  run.ranked += Math.min(rows.length, 512);
  return { ...header, rows: rows.slice(0, 512), more };
}

async function handle(ctx: OperationContext, params: Record<string, unknown>) {
  const b = input.safeParse(params).data;
  if (!b || b.offset + b.pages.length > b.total || (b.phase === 'links') !== (b.pages.length === 0) ||
      b.phase.startsWith('link') !== (b.link_offset !== undefined) ||
      (b.phase === 'stage' && b.pages.length > 128) || (b.phase === 'rank' && b.pages.length > 64) ||
      new Set(b.pages.map(p => p.slug)).size !== b.pages.length) invalid();
  const grant = grantKey(ctx, b);
  const key = grant + '/' + b.session;
  const sourceId = parseSourceIdParam(b.source_id, 'chatlas_neighbors');
  if (!sourceId) invalid();
  // Check the live source, the current grant, reader privacy, read floor and
  // sealed chunk generation again on every request, including the last one.
  await requestSourceScope(ctx, sourceId, undefined);
  const scope = { sourceId };
  const policy = await readPolicyOpts(ctx, scope);
  const { floor } = await resolveReadEligibility(ctx);
  const visibility = buildVisibilityClause('p', 's', { ...policy, minTrust: floor, chunkAlias: 'cc' });
  const graph = b.phase.startsWith('link');
  const column = graph ? null : await resolveActiveEmbeddingColumnFromEngine(ctx.engine);
  const model = column?.embeddingModel || ctx.config.embedding_model;
  if (!graph && (column?.name !== 'embedding' || !model || model.length > 200)) invalid();
  const dims = column?.embeddingModel ? column.dimensions : ctx.config.embedding_dimensions;
  const index = graph ? 'links' : `embedding/${model}/${dims ?? 'native'}`;
  // Keep the generation and freshness gates from GBrain's text-vector arm.
  const filter = `
    WHERE p.source_id = $1 AND cc.modality = 'text' AND cc.model = $2
      AND cc.embedding IS NOT NULL AND vector_norm(cc.embedding) > 0
      AND ($3::int IS NULL OR vector_dims(cc.embedding) = $3)
      AND (cc.embedded_text_hash = md5(cc.chunk_text) OR cc.embedded_text_hash IS NULL)
      ${visibility}`;
  const eligible = `
    JOIN sources s ON s.id = p.source_id
    JOIN content_chunks cc ON cc.page_id = p.id
    ${filter}`;
  const args = [sourceId, model, dims ?? null];
  expire();
  const first = (b.phase === 'stage' || b.phase === 'link_stage') && b.offset === 0;
  if (first && runs.has(key)) invalid();
  if (first && runs.size >= 8) {
    // A user can change folders or close the map between batches. Reclaim
    // only their own oldest idle traversal, never a different reader's.
    const idle = [...runs].filter(([id, run]) => id.startsWith(grant + '/') && !run.busy)
      .sort(([, a], [, b]) => a.last - b.last)[0];
    if (!idle) invalid();
    clearTimeout(idle[1].timer);
    runs.delete(idle[0]);
  }
  const run: Run | undefined = first
    ? { total: b.total, index, refs: [], slugs: new Set(), ranked: 0, busy: false, last: Date.now() }
    : runs.get(key);
  if (!run || run.busy || run.total !== b.total || run.index !== index) invalid();
  if (first) runs.set(key, run);
  clearTimeout(run.timer);
  run.busy = true;
  try {
    if (graph) return await links(ctx, b, run, scope, buildVisibilityClause('p', 's', { ...policy, minTrust: floor }), key);
    const rows = b.pages.map(p => ({ ...p, embedded: false, neighbors: [] as (Ref & {score: number})[] }));
    if (b.phase === 'stage') {
      if (run.refs.length !== b.offset || b.pages.some(p => run.slugs.has(p.slug))) invalid();
      // Resolve only the supplied (source, slug, revision) tuples. Omitted,
      // inaccessible, stale and unembedded references are indistinguishable.
      const found = await scopedRawRead<{slug: string; id: number}>(ctx.engine, scope, `
        SELECT m.slug, match.id
        FROM jsonb_to_recordset($4::text::jsonb) AS m(slug text, revision uuid)
        CROSS JOIN LATERAL (
          SELECT p.id FROM pages p
          ${eligible}
            AND p.slug = m.slug AND p.knowledge_revision = m.revision
          LIMIT 1
        ) AS match`, [...args, JSON.stringify(b.pages)]);
      const ids = new Map(found.map(o => [o.slug, Number(o.id)]));
      for (const row of rows) {
        const page = ids.get(row.slug) ?? null;
        run.refs.push({ slug: row.slug, revision: row.revision, page });
        run.slugs.add(row.slug);
        row.embedded = page !== null;
      }
    } else {
      if (run.refs.length !== b.total || run.ranked !== b.offset || b.pages.some((p, i) => {
        const staged = run.refs[b.offset + i];
        return !staged || p.slug !== staged.slug || p.revision !== staged.revision;
      })) invalid();
      // Page ids are internal. GBrain advances knowledge_revision on rename,
      // delete, content or source changes. Validate the ids AND revisions again
      // in the same SQL snapshot as the cosine calculation. Each anchor and
      // candidate must pass the very same visibility predicate before ranking.
      // A full scan under each anchor becomes quadratic on large archives.
      // Keep the bare cosine ORDER BY for pgvector's HNSW index. The correlated
      // permission and manifest checks are inside the candidate LIMIT. OFFSET 0
      // keeps Postgres from pulling the predicate up into a full source join.
      const indexed = ctx.engine.kind === 'postgres' && run.total > 512;
      // GBrain's wide-vector index uses an expression on halfvec. Use the
      // same verified index for candidate selection only. Scores are always
      // calculated on the stored full-precision text embeddings.
      const plan = indexed ? await resolvePostgresHalfvecStage1(ctx.engine) : undefined;
      const order = plan && Number.isInteger(plan.dims) && plan.dims === dims
        ? `(cc.embedding::halfvec(${plan.dims})) <=> (q.embedding::halfvec(${plan.dims}))`
        : 'cc.embedding <=> q.embedding';
      const candidates = indexed ? `
        SELECT cc.page_id, 1 - (cc.embedding <=> q.embedding) AS score
        FROM content_chunks cc
        WHERE cc.page_id <> q.page AND cc.embedding IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM pages p JOIN sources s ON s.id = p.source_id
            ${filter}
              AND p.id = cc.page_id
              AND ((cc.page_id,p.knowledge_revision) IN (SELECT id,revision FROM manifest)) IS TRUE
            OFFSET 0
          )
        ORDER BY ${order} LIMIT 64` : `
        SELECT v.page AS page_id, 1 - (v.embedding <=> q.embedding) AS score
        FROM visible v WHERE v.page <> q.page
        ORDER BY v.embedding <=> q.embedding LIMIT 64`;
      const statement = `
        WITH manifest AS MATERIALIZED (
          SELECT m.n::int AS n, m.id, m.revision
          FROM unnest($4::int[], $5::uuid[]) WITH ORDINALITY AS m(id, revision, n)
          WHERE m.id <> 0
        ), visible AS MATERIALIZED (
          SELECT m.n, m.id AS page, c.embedding FROM manifest m
          CROSS JOIN LATERAL (
            SELECT cc.embedding FROM pages p
            ${eligible}
              AND p.id = m.id AND cc.page_id = m.id AND p.knowledge_revision = m.revision
            OFFSET 0
          ) c
          ${indexed ? 'WHERE m.n > $6 AND m.n <= $7' : ''}
        ), pooled AS (
          SELECT q.n AS a, v.n AS b, max(hit.score) AS score
          FROM visible q LEFT JOIN LATERAL (${candidates}) hit ON true
          LEFT JOIN manifest v ON v.id = hit.page_id
          WHERE q.n > $6 AND q.n <= $7 GROUP BY q.n, v.n
        )
        SELECT a,b,score FROM (
          SELECT *, row_number() OVER (PARTITION BY a ORDER BY score DESC, b) AS r FROM pooled
        ) ranked WHERE r <= 6 ORDER BY a,r`;
      const params = [...args, run.refs.map(p => p.page ?? 0), run.refs.map(p => p.revision), b.offset, b.offset + rows.length];
      const matches = indexed ? await ctx.engine.transaction(async tx => {
        // Apply settings only inside this read. Filtered scans can keep
        // looking for permitted neighbors on pgvector 0.8 and later.
        const [vector] = await tx.executeRaw<{extversion:string}>("SELECT extversion FROM pg_extension WHERE extname='vector'");
        await tx.executeRaw("SELECT set_config('jit','off',true), set_config('hnsw.ef_search','64',true), set_config('statement_timeout','12000',true)");
        if (supportsHnswIterativeScan(vector?.extversion)) {
          await tx.executeRaw("SELECT set_config('hnsw.iterative_scan',$1,true), set_config('hnsw.max_scan_tuples','2000',true)",
            [readHnswIterativeScan(ctx.config).mode]);
        }
        return scopedRawRead<Match>(tx, scope, statement, params);
      }, {readOnly:true}) : await scopedRawRead<Match>(ctx.engine, scope, statement, params);
      for (const match of matches) {
        const row = rows[Number(match.a) - b.offset - 1];
        row.embedded = true;
        if (match.b === null || match.score === null) continue;
        const { slug, revision } = run.refs[Number(match.b) - 1];
        const score = Number(match.score);
        if (!Number.isFinite(score)) invalid();
        row.neighbors.push({ slug, revision, score: Math.max(-1, Math.min(1, score)) });
      }
      run.ranked += rows.length;
      if (run.ranked === run.total) runs.delete(key);
    }
    return { protocol_version: 1, source_id: sourceId, session: b.session, phase: b.phase, offset: b.offset, total: b.total, index, rows };
  } catch (error) {
    runs.delete(key);
    throw error;
  } finally {
    run.busy = false;
    run.last = Date.now();
    if (runs.has(key)) run.timer = setTimeout(expire, ttl + 1).unref();
  }
}

export const chatlasNeighborsOperations: Operation[] = [{
  name: 'chatlas_neighbors',
  description: 'Read stored graph links or rank text-vector similarities between revision-bound Chatlas message pages in one permitted source.',
  scope: 'read', area: 'pages', mutating: false, outputRedaction: 'no_stored_text',
  params: {
    source_id: { type: 'string', required: true },
    session: { type: 'string', required: true },
    phase: { type: 'string', enum: ['stage', 'rank', 'link_stage', 'links'], required: true },
    link_offset: { type: 'integer' },
    total: { type: 'integer', required: true },
    offset: { type: 'integer', required: true },
    pages: { type: 'array', required: true, items: { type: 'object', properties: {
      slug: { type: 'string', required: true }, revision: { type: 'string', required: true },
    } } },
  },
  handler: handle,
}];
