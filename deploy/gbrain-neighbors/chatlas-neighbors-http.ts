// Run under Bun in test/ of an isolated, patched GBrain checkout. The app root
// is the sole argument. All data and credentials live in a disposable engine.
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, mkdirSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import express from 'express';
import {PGLiteEngine} from '../src/core/pglite-engine.ts';
import {GBrainOAuthProvider} from '../src/core/oauth-provider.ts';
import {mintLegacyToken} from '../src/core/token-mint.ts';
import {sqlQueryForEngine} from '../src/core/sql-query.ts';
import {resolveGrantProfile} from '../src/core/grants/profiles.ts';
import {buildServeHttpApp} from '../src/commands/serve-http.ts';
import {embeddingDims} from './helpers/ef-search-fixture.ts';
import {installFixtureChunks} from './helpers/page-projection.ts';

if (!process.argv[2]) throw Error('Pass the Chatlas checkout directory.');
const root = resolve(process.argv[2]);
const home = mkdtempSync(join(tmpdir(),'chatlas-loopback-'));
process.env.HOME = home;
process.env.GBRAIN_HOME = home;
delete process.env.DATABASE_URL;
const engine = new PGLiteEngine();
const app = express();
const http = app.listen(0,'127.0.0.1');
await once(http,'listening');
try {
  const endpoint = http.address();
  if (!endpoint || typeof endpoint === 'string') throw Error('Expected loopback listener');
  const url = 'http://127.0.0.1:' + endpoint.port;
  await engine.connect({engine:'pglite'} as never);
  await engine.initSchema();
  const dims = await embeddingDims(engine);
  const model = 'test:unit';
  mkdirSync(join(home,'.gbrain'),{recursive:true});
  writeFileSync(join(home,'.gbrain','config.json'),JSON.stringify({engine:'pglite',embedding_model:model,embedding_dimensions:dims}));
  await engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES('orchard','orchard','{"federated":false}'::jsonb)`);
  const sourceId = 'orchard';
  const provider = new GBrainOAuthProvider({sql:sqlQueryForEngine(engine),transaction:fn => engine.transaction(tx => fn(sqlQueryForEngine(tx)))});
  const profile = resolveGrantProfile({profile:'memory-writer',sourceId,federatedRead:[sourceId]});
  const login = await provider.registerClientManual('test-map',['client_credentials'],'read write',[],sourceId,[sourceId],undefined,undefined,profile);
  const {token} = await mintLegacyToken(engine,{name:'synthetic-reader',scopes:['read'],
    sourceGrant:[sourceId],takesHolders:['world']});
  const pages = [];
  const prefix = 'chatlas/'+randomUUID()+'/conversations/';
  for (const score of [1,.8,.2,null]) {
    const chat = randomUUID(), id = randomUUID();
    const slug = prefix+chat+'/messages/'+id, text = 'Fixture '+id;
    await engine.putPage(slug,{type:'note',title:'Fixture',compiled_truth:text,timeline:'',frontmatter:{}} as never,{sourceId});
    const v = new Float32Array(dims);
    if (score!==null) v.set([score,Math.sqrt(1-score*score)]);
    await installFixtureChunks(engine,slug,[{
      chunk_index:0,chunk_text:text,chunk_source:'compiled_truth',...(score===null?{}:{embedding:v,model}),
    }],{sourceId});
    pages.push({chat,id,slug,ordinal:1,revision:(await engine.readPageSnapshot(slug,{sourceId}))!.revision});
  }
  await engine.addLink(pages[0].slug,pages[3].slug,'private context','mentions','manual',undefined,undefined,
    {fromSourceId:sourceId,toSourceId:sourceId});
  await buildServeHttpApp(app,engine,{port:endpoint.port,tokenTtl:3600,enableDcr:false,publicUrl:url,surface:'full'});
  const client = spawn('node',['--import','tsx','tests/gbrainNeighbors.ts'],{cwd:root,stdio:['pipe','inherit','inherit']});
  client.stdin.end(JSON.stringify({...login,token,sourceId,endpoint:url+'/mcp',pages}));
  const [status] = await once(client,'exit');
  if (status!==0) throw Error('Chatlas client integration failed');
} finally {
  http.closeAllConnections();
  http.close();
  await engine.disconnect();
}
