// Run on a disposable, dependency-installed checkout before building the server.
import { createHash } from 'node:crypto'
import { readFileSync,writeFileSync,existsSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const args=process.argv.slice(2)
if(args.length!==1)throw Error('Usage: node install.mjs /path/to/disposable/gbrain')
const root=resolve(args[0])
const read=file=>readFileSync(join(root,file),'utf8')
const pkg=JSON.parse(read('package.json'))
if(pkg.name!=='gbrain'||pkg.version!=='0.60.886.0')throw Error('Expected GBrain 0.60.886.0')
const registry='src/core/operations.ts'
const op='src/core/ops/chatlas-neighbors.ts'
const original=read(registry)
const addition=readFileSync(new URL('./chatlas-neighbors.ts',import.meta.url),'utf8')
const digest=file=>createHash('sha256').update(file).digest('hex')
if(digest(original)!=='4b27c3023fb05cf7d2748839933a496d0612707fdfafa121f7dbe716deb00861'||
   digest(read('src/core/search/sql-ranking.ts'))!=='deec4f9883d2da3c348777a5d284b454076d72e002e49ca3e488e634cfd81410'||
   digest(read('src/core/search/vector-halfvec-index.ts'))!=='7949d24b8d5c6301813015cecfcdce5df93bd32527a1e97d4f8106be0b7b717c'||
   digest(read('src/core/link-validity.ts'))!=='f52a64ded056116e9206521521324b8364d0a16e7d5633dd8b5850d686ea4db6'||
   existsSync(join(root,op)))throw Error('Expected a clean, compatible GBrain source tree')
const patched=original
  .replace("import { listPagesOperations } from './ops/list-pages.ts';","$&\nimport { chatlasNeighborsOperations } from './ops/chatlas-neighbors.ts';")
  .replace('...listPagesOperations,','$& ...chatlasNeighborsOperations,')
if(!patched.includes('...chatlasNeighborsOperations,')||!patched.includes('./ops/chatlas-neighbors.ts'))throw Error('Incompatible registry')
writeFileSync(join(root,op),addition,{flag:'wx'})
writeFileSync(join(root,registry),patched)
const result=spawnSync('bun',['run','scripts/build-operation-manifest.ts'],{cwd:root,stdio:'inherit'})
if(result.status!==0||!['manifest','loaders'].every(kind=>read('src/core/operation-'+kind+'.generated.ts').includes('chatlas_neighbors')))
  throw Error('Manifest build failed. Discard this checkout and start again with a clean copy.')
console.log('Registered chatlas_neighbors in the local GBrain build tree.')
