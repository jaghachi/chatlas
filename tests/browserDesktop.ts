import test,{ type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { readFileSync,writeFileSync } from 'node:fs'
import { button,desktop,send,settled,temporaryProfile } from './harness'
import { choose,direct,environment,review } from './runtimeHarness'
import { stub } from './stub'

export async function site(t:TestContext){
  const cookie='only-on-the-local-test-site-5731'
  const secret='private-input-461'
  let hits=0
  const server=createServer((req,res)=>{
    const signed=req.headers.cookie==='test='+cookie
    if(req.url==='/signin' && req.method==='POST'){
      res.writeHead(303,{Location:'/','Set-Cookie':'test='+cookie+'; HttpOnly; Max-Age=86400; Path=/; SameSite=Strict'})
      res.end()
      return
    }
    if(req.url==='/count'){hits++;res.end();return}
    if(req.url==='/download'){
      res.writeHead(200,{'Content-Disposition':'attachment; filename=example.txt'})
      res.end('file')
      return
    }
    res.writeHead(200,{'Content-Type':'text/html','Cache-Control':'no-store'})
    res.end('<!doctype html><title>'+(signed?'Customer session':'Guest visit')+'</title>'+
      '<h1>Plant nursery</h1><p>'+(signed?'Welcome back':'Guest prices')+'</p>'+
      (req.url==='/change'?'<a href="/review">Place order</a>':'')+
      '<button onclick="fetch(\'/count\', {method:\'POST\'})">Place order</button>'+
      '<input name="search" value="'+secret+'" placeholder="Plant search">'+
      '<a href="/login">Sign in</a><a href="/download">Download</a>'+
      (req.url==='/login'?'<form action="/signin" method="post"><input name="password" type="password"><button>Sign in</button></form>':''))
  })
  await new Promise<void>((ok,no)=>server.on('error',no).listen(0,'127.0.0.1',ok))
  t.after(()=>{server.closeAllConnections();server.close()})
  const addr=server.address()
  assert.ok(addr && typeof addr!=='string')
  return {url:'http://127.0.0.1:'+addr.port,secret,cookie,hits:()=>hits}
}

type Desktop=Awaited<ReturnType<typeof desktop>>
function web({page,app}:Desktop,url:string){
  const panel=page.locator('.browser-panel')
  const click=(name:string)=>panel.getByRole('button',{name,exact:true}).click()
  const visit=async(path='')=>{
    await page.locator('.browser-confirm').waitFor({state:'detached'})
    await panel.getByLabel('Browser address').fill(url+path)
    await click('Open website')
    await panel.getByLabel('Browser address').and(page.locator('[placeholder="'+url+'"]')).waitFor()
    await panel.locator('[aria-label="Reload page"]:enabled').waitFor()
  }
  const inspect=(code:string)=>app.evaluate(({webContents,BrowserWindow},{url,code})=>{
    const w=BrowserWindow.getAllWindows()[0]!
    const view=w.contentView.children.find(v=>'webContents' in v) as Electron.WebContentsView|undefined
    const wc=view?.webContents
    if(!wc || !wc.getURL().startsWith(url+'/') || !webContents.getAllWebContents().includes(wc))return null
    return wc.executeJavaScript(code)
  },{url,code})
  const visible=()=>app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.contentView.children.length)
  const select=async(name:string)=>{
    await panel.getByLabel('Browser profile',{exact:true}).selectOption({label:name+' · Shared'})
    await button(page,'Switch profile').click()
    await panel.getByText('Browse in this branch').waitFor()
  }
  return {panel,click,visit,inspect,visible,select}
}

test('Branch browser · manual sign-in, guest forks, isolated tabs, snapshot, restart and clearing a named profile',async t=>{
  const local=await site(t)
  const dir=temporaryProfile(t)
  const service=await stub(t)
  const session=await desktop(dir)
  const {page}=session
  const {click,panel,inspect,visible,visit,select}=web(session,local.url)
  try{
    await send(page,'Browser profile test')
    await settled(page,2)
    await button(page,'Browser panel').click()
    await click('Profiles')
    await panel.getByLabel('New browser profile').fill('Customer')
    await click('Create profile')
    await button(page,'Create and switch').click()
    await visit('/login')
    await t.waitFor(async()=>assert.equal(await visible(),1))
    assert.deepEqual(await inspect('[typeof window.chatlas,typeof require,typeof process,!!customElements.get("webview")]'),
      ['undefined','undefined','undefined',false])
    await inspect('document.querySelector("input[type=password]").value="local-password-77";document.querySelector("form").submit()')
    await panel.getByText('Customer session').waitFor()
    await t.waitFor(async()=>assert.ok(await inspect('document.body.textContent.includes("Welcome back")')))
    await click('Take screenshot')
    await click('View snapshot')
    const image=page.getByAltText('Browser snapshot')
    await image.waitFor()
    await t.waitFor(async()=>assert.equal(await visible(),0))
    assert.ok(await image.evaluate(e=>(e as HTMLImageElement).naturalWidth>0))
    await button(page,'Close snapshot').click()
    await t.waitFor(async()=>assert.equal(await visible(),1))
    await click('Hand back')
    await click('Take control')
    await inspect('window.open("/login")===null')
    await panel.getByText(/Pop-up blocked/).waitFor()
    await click('New browser tab')
    await visit()
    assert.equal(await panel.getByText('Customer session').count(),2)
    await button(page,'Answer again').click()
    await settled(page,3)
    await panel.getByText('Browse in this branch').waitFor()
    assert.equal(await panel.getByLabel('Browser profile',{exact:true}).inputValue(),'')
    await visit()
    await panel.getByText('Guest visit').waitFor()
    await select('Customer')
    await visit()
    await panel.getByText('Customer session').waitFor()
    assert.equal(await panel.getByText('Customer session').count(),1)
    await click('Stop browser')
    await panel.getByText('Stopped').waitFor()
    await click('Close browser panel')
    await t.waitFor(async()=>assert.equal(await visible(),0))
    assert.equal(service.requests.length,2)
    for(const value of [local.cookie,local.secret,'local-password-77'])
      assert.ok(!JSON.stringify(service.requests).includes(value))
  }catch(e){t.diagnostic(await panel.innerText({timeout:1000}).catch(()=>''));throw e}
  finally{await session.close()}
  const saved=readFileSync(join(dir,'chatvas.sqlite'))
  for(const value of [local.cookie,local.secret,'local-password-77'])assert.ok(!saved.includes(value))
  const reopened=await desktop(dir)
  const second=web(reopened,local.url)
  try{
    await button(reopened.page,'Browser panel').click()
    await second.select('Customer')
    await second.visit()
    await second.panel.getByText('Customer session').waitFor()
    await second.click('Profiles')
    await second.click('Clear site data')
    await button(reopened.page,'Clear data').click()
    await second.panel.getByText('Browse in this branch').waitFor()
    await second.visit()
    await second.panel.getByText('Guest visit').waitFor()
    await second.click('Profiles')
    await second.click('Delete profile')
    await button(reopened.page,'Delete and clear').click()
    await reopened.page.locator('.browser-confirm').waitFor({state:'detached'})
    await second.panel.getByText('Browse in this branch').waitFor()
    assert.equal(await second.panel.locator('option').count(),1)
    assert.equal(reopened.db.prepare('SELECT COUNT(*) AS n FROM browser_profiles').get()!.n,0)
    assert.equal(service.requests.length,2)
  }finally{await reopened.close()}
})

test('Codex browser · only the reviewed action runs, form values stay private and Stop releases the tab',async t=>{
  const local=await site(t)
  const session=await environment(t)
  const {page,log,scenario,project,rows,db}=session
  const {click,panel,visible}=web(session,local.url)
  const main=direct(page)
  try{
    scenario('browser')
    const script=(actions:unknown[])=>writeFileSync(join(project,'steps.json'),JSON.stringify(actions))
    script([{action:'open',url:local.url},{action:'read'},{action:'click',element:1},{action:'read'},
      {wait:1200},{action:'screenshot'},{action:'read'}])
    await choose(main)
    await button(page,'Browser panel').click()
    await click('Use on this node')
    await main.locator('textarea').fill('Check the test site')
    await review(page,'Fresh thread')
    const approve=async()=>{
      await button(page,'Allow once').waitFor()
      await t.waitFor(async()=>assert.equal(await visible(),0))
      await button(page,'Allow once').click()
    }
    await approve()
    await approve()
    await approve()
    await page.getByText('Click this control?').waitFor()
    assert.equal(local.hits(),0)
    assert.match(await page.locator('.decision').innerText(),/Place order/)
    await button(page,'Click once').click()
    await approve()
    await t.waitFor(()=>assert.equal(log().filter(m=>m.result?.contentItems).length,4))
    await click('Take control')
    // The scripted screenshot follows a 1200 ms delay, longer than waitFor's default.
    await t.waitFor(()=>assert.equal(log().filter(m=>m.browserFixtureSent).length,5),{timeout:5000})
    assert.equal(await page.locator('.decision').count(),0)
    assert.equal(await panel.getByText('View snapshot').count(),0)
    await click('Hand back')
    await approve()
    await settled(page,2)
    await t.waitFor(()=>assert.equal(local.hits(),1))
    const returned=log().filter(m=>m.result?.contentItems)
    assert.equal(returned.length,6)
    assert.match(JSON.stringify(returned[4]),/discarded/)
    assert.equal(await panel.getByText('View snapshot').count(),0)
    assert.match(JSON.stringify(returned),/Plant nursery/)
    assert.ok(!JSON.stringify(log()).includes(local.secret))
    assert.ok(!JSON.stringify(rows()).includes(local.secret))
    assert.equal(await panel.getByText('Guest visit').count(),1)
    await click('Take control')
    await click('Hand back')
    script([{action:'read'},{wait:3000},{action:'click',element:1}])
    await click('Use on this node')
    await main.locator('textarea').fill('Stop this run')
    await button(page,'Send').click()
    await button(page,'Run Codex').click()
    await approve()
    await t.waitFor(async()=>assert.equal(await visible(),1))
    await click('Stop browser')
    await t.waitFor(()=>assert.equal(rows().at(-1)?.status,'cancelled'))
    assert.equal(local.hits(),1)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attempts').get()!.n,2)
    await panel.getByText('Stopped').waitFor()
  }catch(e){
    t.diagnostic(await page.locator('body').innerText().then(s=>s.slice(-1200)))
    t.diagnostic(log().slice(-7).map(m=>m.method ?? m.id).join(' '))
    throw e
  }finally{await session.close()}
})


test('Browser approval is invalid if the destination changes while the user is reviewing the control',async t=>{
  const local=await site(t)
  const session=await environment(t)
  const {app,page,scenario,project,db}=session
  const {click}=web(session,local.url)
  try{
    scenario('browser')
    writeFileSync(join(project,'steps.json'),JSON.stringify([{action:'open',url:local.url+'/change'},
      {action:'read'},{action:'click',element:1}]))
    const main=direct(page)
    await choose(main)
    await button(page,'Browser panel').click()
    await click('Use on this node')
    await main.locator('textarea').fill('Review a link')
    await review(page,'Fresh thread')
    for(let i=0;i<3;i++)await button(page,'Allow once').click()
    await page.getByText('Click this control?').waitFor()
    assert.match(await page.locator('.decision').innerText(),/Place order/)
    await app.evaluate(({webContents},url)=>{
      const wc=webContents.getAllWebContents().find(w=>w.getURL()===url+'/change')
      if(!wc)throw Error('Test page missing')
      return wc.executeJavaScript('document.querySelector("a").href="/count"')
    },local.url)
    await button(page,'Click once').click()
    await t.waitFor(()=>assert.equal(db.prepare('SELECT failure FROM attempts').get()!.failure,'browserChanged'))
    assert.equal(local.hits(),0)
  }finally{await session.close()}
})
