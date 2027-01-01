// Optional, test-only local paraphrase fixture. Run outside the application.
import { writeFileSync } from 'node:fs'
import { pipeline } from '@huggingface/transformers'

const [file]=process.argv.slice(2)
if(!file)throw Error('Pass a new path for the test vectors.')
const input=[
  'How can solar panels keep a freezer cold when the grid goes down?',
  'Use rooftop photovoltaics and a battery for refrigerator backup in a blackout.',
  'An oil painting of a Viking ship is on display at the museum.',
  'A cooler during a power failure.',
  'The nearest solar energy plan in a forbidden source.',
]
const encoder=await pipeline('feature-extraction','Xenova/all-MiniLM-L6-v2',{dtype:'q8',
  ...(process.env.CHATLAS_MODEL_CACHE?{cache_dir:process.env.CHATLAS_MODEL_CACHE,local_files_only:true}:{})})
const result=await encoder(input,{pooling:'mean',normalize:true})
writeFileSync(file,JSON.stringify(result.tolist()),{flag:'wx'})
console.log('Created',result.dims[0],'local synthetic examples.')
