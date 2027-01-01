// Copy into the patched checkout's test directory. Use an in-memory engine or
// create a new socket-only temporary Postgres cluster. Never accept a DB URL.
import { test, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { configureGateway } from '../src/core/ai/gateway.ts';
import { halfvecChunkIndexSql } from '../src/core/vector-index.ts';
import { resolvePostgresHalfvecStage1 } from '../src/core/search/vector-halfvec-index.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { chatlasNeighborsOperations } from '../src/core/ops/chatlas-neighbors.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { embeddingDims } from './helpers/ef-search-fixture.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

const texts = [
  'How can solar panels keep a freezer cold when the grid goes down?',
  'Use rooftop photovoltaics and a battery for refrigerator backup in a blackout.',
  'An oil painting of a Viking ship is on display at the museum.',
  'A cooler during a power failure.',
  'The nearest solar energy plan in a forbidden source.',
];
const fixture = process.env.CHATLAS_VECTOR_FIXTURE;
const vectors: number[][] = fixture ? JSON.parse(readFileSync(fixture, 'utf8'))
  : [[1, 0], [.8, .6], [-.1, .995], [.9, .436], [.98, .2]];
const wide = process.env.CHATLAS_TEST_WIDE === '1';
const model = wide ? 'ollama:nemotron-embed:f16-2k' : fixture ? 'local:all-MiniLM-L6-v2-padded' : 'test:unit';
type Ref = {slug: string; revision: string};
type Row = Ref & {embedded: boolean; neighbors: (Ref & {score: number})[]};

async function isolatedEngine(run: (engine: BrainEngine) => Promise<void>) {
  if (process.env.CHATLAS_TEST_PGVECTOR !== '1') {
    const engine = new PGLiteEngine();
    await engine.connect({engine:'pglite'} as never);
    try { await run(engine); } finally { await engine.disconnect(); }
    return;
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(),'chatlas-test-pg-')));
  const db = join(dir,'data');
  const engine = new PostgresEngine();
  const saved = {host:process.env.PGHOST,port:process.env.PGPORT};
  let started = false;
  try {
    // pg_ctl passes -o to a shell. Refuse paths requiring shell escaping.
    if (!/^\/[a-zA-Z0-9_./-]+$/.test(dir)) throw Error('Use a simple absolute temporary path.');
    process.env.PGHOST = dir;
    process.env.PGPORT = '5432';
    execFileSync('initdb',['-D',db,'--encoding=UTF8','--locale=C','-A','peer','--auth-host=reject','--no-sync']);
    execFileSync('pg_ctl',['-D',db,'-l',join(dir,'postgres.log'),'-o',"-k "+dir+" -c listen_addresses='' -F",'start']);
    started = true;
    await engine.connect({engine:'postgres',database_url:'postgres:///postgres?sslmode=disable'});
    try {
      const info = await engine.executeRaw<{dir:string; local:boolean; empty:boolean}>(
        "SELECT current_setting('data_directory') dir,inet_server_addr() IS NULL AS local,to_regclass('pages') IS NULL AS empty");
      expect(info[0]).toMatchObject({dir:db,local:true,empty:true});
      await run(engine);
    } finally { await engine.disconnect(); }
  } finally {
    if (saved.host == null) delete process.env.PGHOST;
    else process.env.PGHOST = saved.host;
    if (saved.port == null) delete process.env.PGPORT;
    else process.env.PGPORT = saved.port;
    if (started) execFileSync('pg_ctl',['-D',db,'-m','fast','stop']);
    rmSync(dir,{recursive:true,force:true});
  }
}

test('Chatlas uses GBrain cosine, revision binding, source grants and the native visibility rules', async () => {
  if (wide) configureGateway({ embedding_model:model, embedding_dimensions:2048, env:{} });
  await isolatedEngine(async engine => {
    await engine.initSchema();
    const dims = await embeddingDims(engine);
    if (wide) {
      expect(engine.kind).toBe('postgres');
      expect(dims).toBe(2048);
      await engine.executeRaw(halfvecChunkIndexSql(dims, {ifNotExists:true}));
      expect(await resolvePostgresHalfvecStage1(engine)).toEqual({dims});
    }
    const ctx = {
      engine, sourceId: 'default', config: {engine: engine.kind, embedding_model: model, embedding_dimensions: dims},
      logger: console, dryRun: false, remote: true,
      auth: { token: 'fixture', clientId: 'reader', principal:{kind:'oauth_client',id:'reader'},
        allowedSources: ['default'], sourceId: 'default', scopes: ['read'] },
    } as OperationContext;
    const vector = (i: number) => {
      const result = new Float32Array(dims);
      result.set(vectors[i]);
      return result;
    };
    const slugRoot = 'chatlas/' + randomUUID() + '/conversations/';
    const page = async (i: number, opts: {sourceId?: string; absent?: boolean; model?: string; fm?: object} = {}): Promise<Ref> => {
      const slug = slugRoot + randomUUID() + '/messages/' + randomUUID();
      const scope = {sourceId: opts.sourceId ?? 'default'};
      await engine.putPage(slug, {type: 'note', title: slug, compiled_truth: texts[i], timeline: '', frontmatter: opts.fm ?? {}} as never, scope);
      await installFixtureChunks(engine, slug, [{
        chunk_index: 0, chunk_text: texts[i], chunk_source: 'compiled_truth',
        ...(opts.absent ? {} : {embedding: vector(i), model: opts.model ?? model}),
      }], scope);
      return {slug, revision: (await engine.readPageSnapshot(slug, scope))!.revision};
    };
    const op = chatlasNeighborsOperations[0];
    const session = randomUUID();
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('forbidden', 'forbidden')");
    const anchor = await page(0), related = await page(1), unrelated = await page(2);
    const missing = await page(3, {absent: true});
    const forbidden = await page(4, {sourceId: 'forbidden'});
    const stale = {...await page(0), revision: randomUUID()};
    const incompatible = await page(0, {model: 'test:other-index'});
    const hidden = await page(0, {fm: {visibility: 'private'}});
    const quarantined = await page(0, {fm: {quarantine: true}});
    const changed = await page(0);
    const expired = await page(0);
    // A closer page in the same source is deliberately outside the manifest.
    const excluded = await page(0);
    const pages = [anchor,related,unrelated,missing,forbidden,stale,incompatible,hidden,quarantined,changed,expired];
    // An explicit link can exist with no embedding. Excluded pages, private
    // origins and stale revisions must never create a visible line.
    for (const other of [missing,excluded,hidden,quarantined,stale,changed]) {
      await engine.addLink(anchor.slug,other.slug,'hidden context','mentions','manual');
    }
    await engine.addLink(related.slug,anchor.slug,'hidden context','cites','markdown',hidden.slug);
    await engine.addLink(anchor.slug,forbidden.slug,'','mentions','manual',undefined,undefined,
      {fromSourceId:'default',toSourceId:'forbidden'});
    const graph = {session:randomUUID(),source_id:'default',total:pages.length,link_offset:0};
    const stageLinks = {...graph,phase:'link_stage',offset:0,pages};
    const readLinks = {...graph,phase:'links',offset:pages.length,pages:[]};
    await expect(op.handler({...ctx,auth:{...ctx.auth!,allowedOperations:['get_page','chatlas_neighbors']}},stageLinks)).rejects.toThrow();
    await expect(op.handler(ctx,readLinks)).rejects.toThrow();
    await op.handler(ctx,stageLinks);
    await expect(op.handler({...ctx,auth:{...ctx.auth!,grantRevision:7}},readLinks)).rejects.toThrow();
    const call = async (phase: string, offset: number, refs: Ref[], overrides: object = {}, reader = ctx) => {
      const result = await op.handler(reader, {phase, session, offset, source_id: 'default', total: pages.length, pages: refs, ...overrides}) as {rows: Row[]; index: string};
      expect(result.index).toContain(model);
      expect(JSON.stringify(result)).not.toContain(texts[0]);
      expect(JSON.stringify(result)).not.toContain('chunk_text');
      return result.rows;
    };
    expect(op.mutating).toBe(false);
    expect(op.scope).toBe('read');
    await expect(call('stage',0,[forbidden],{source_id:'forbidden'})).rejects.toThrow();
    await expect(call('stage',0,[anchor,anchor])).rejects.toThrow();
    await expect(call('stage',0,[anchor],{}, {...ctx, auth: undefined})).rejects.toThrow();
    await expect(call('stage',0,[anchor],{}, {...ctx, auth: {...ctx.auth!, allowedOperations:['chatlas_neighbors']}})).rejects.toThrow();
    await expect(call('stage',0,[anchor],{total:100001})).rejects.toThrow();
    await expect(call('stage',0,[{...anchor,slug:'other/document'}])).rejects.toThrow();
    const staged = await call('stage',0,pages.slice(0,3));
    expect(staged.every(r => r.embedded && !r.neighbors.length)).toBe(true);
    await expect(call('rank',0,[anchor])).rejects.toThrow();
    const second = randomUUID();
    await call('stage',0,pages.slice(0,3),{session:second});
    await call('stage',3,pages.slice(3),{session:second});
    await expect(call('rank',0,[anchor],{session:second},{...ctx, auth: {...ctx.auth!,grantRevision:7}})).rejects.toThrow();
    await expect(call('rank',0,[anchor],{session:second},{...ctx, auth: {...ctx.auth!,allowedSources:[]}})).rejects.toThrow();
    await engine.executeRaw("UPDATE pages SET deleted_at=NOW() WHERE slug=$1",[changed.slug]);
    expect(await op.handler(ctx,readLinks)).toEqual({...graph,phase:'links',offset:pages.length,
      protocol_version:1,rows:[{a:0,b:3,kind:'mentions'}],more:false});
    await expect(op.handler(ctx,readLinks)).rejects.toThrow();
    await engine.executeRaw("UPDATE content_chunks SET embedded_text_hash='old' WHERE page_id=(SELECT id FROM pages WHERE slug=$1)",[expired.slug]);
    const first = (await call('rank',0,[anchor],{session:second},{...ctx,auth:{...ctx.auth!,token:'refreshed'}}))[0];
    expect(first.neighbors.map(n => n.slug)).toEqual([related.slug,unrelated.slug]);
    const native = await engine.searchVector(vector(0), {
      sourceId:'default',limit:40,source_boosts:{},excludePrivate:true,requireSafeChunks:true,vectorLegacyGuard:true,
      embeddingColumn:{name:'embedding',type:'vector',dimensions:dims,embeddingModel:model},
    });
    expect(native.some(item => item.slug === excluded.slug)).toBe(true);
    for (const n of first.neighbors) {
      const direct = native.find(item => item.slug === n.slug);
      expect(direct).toBeDefined();
      // Native half-precision candidate scores can differ slightly. The
      // map always reports the cosine of the full stored vectors.
      if (wide) {
        expect(Math.abs(n.score - direct!.score)).toBeLessThan(.002);
        const [exact] = await engine.executeRaw<{score:number}>(`
          SELECT 1 - (a.embedding <=> b.embedding) AS score
          FROM content_chunks a JOIN pages f ON f.id = a.page_id
          CROSS JOIN content_chunks b JOIN pages t ON t.id = b.page_id
          WHERE f.slug=$1 AND t.slug=$2`,[anchor.slug,n.slug]);
        expect(n.score).toBeCloseTo(exact.score,6);
      } else expect(n.score).toBeCloseTo(direct!.score,5);
    }
    console.log('Verified cosine scores',first.neighbors.map(n => n.score.toFixed(6)).join(' / '));
    const remainder = await call('rank',1,pages.slice(1),{session:second});
    expect(remainder.slice(2).every(r => !r.embedded && !r.neighbors.length)).toBe(true);
    expect(remainder.every(r => r.neighbors.every(n => pages.slice(0,3).some(p => n.slug === p.slug && n.revision === p.revision)))).toBe(true);
    await expect(call('rank',0,[anchor],{session:second})).rejects.toThrow();
    if (engine.kind === 'postgres') {
      // Exercise the index path as well. The manifest is mostly missing,
      // and a closer eligible page was never included in the manifest.
      const many = [...pages];
      while (many.length < 513) many.push({slug:slugRoot+randomUUID()+'/messages/'+randomUUID(),revision:randomUUID()});
      const large = {session:randomUUID(),total:many.length};
      for (let offset=0; offset<many.length; offset+=128) await call('stage',offset,many.slice(offset,offset+128),large);
      const scored = await call('rank',0,many.slice(0,64),large);
      expect(scored[0]).toEqual(first);
      expect(scored.slice(3).every(r => !r.embedded && !r.neighbors.length)).toBe(true);
    }
    // Reopening folders cannot consume all of this grant's slots. Another
    // principal must never be able to evict the first principal's runs.
    for (let i=0; i<10; i++) await call('stage',0,[anchor],{session:randomUUID(),total:2});
    await expect(call('stage',0,[anchor],{session:randomUUID(),total:1},
      {...ctx,auth:{...ctx.auth!,clientId:'another-client'}})).rejects.toThrow();
    const fresh = {session:randomUUID(),total:1};
    await call('stage',0,[anchor],fresh);
    expect((await call('rank',0,[anchor],fresh))[0].neighbors).toEqual([]);
  });
}, 120_000);
