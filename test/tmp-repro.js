const pw=require('playwright');const {spawn}=require('child_process');
(async()=>{const s=spawn('node',['test/real-server.js','9120','/keihi-app']);await new Promise(r=>setTimeout(r,1500));
const b=await pw.webkit.launch();const p=await b.newPage();await p.goto('http://localhost:9120/keihi-app/#export',{waitUntil:'networkidle'});
for(const redraw of [false,true,false,true,false,true,false,true,false,true]){await p.waitForSelector('#ex-studio');await p.locator('#ex-studio').scrollIntoViewIfNeeded();const x=await p.locator('#ex-studio').boundingBox();await p.mouse.move(x.x+20,x.y+10);await p.mouse.down();
if(redraw){await p.evaluate(()=>{Store.put('misc',{id:'zz',_t:'trip',name:'架空'})});await p.waitForTimeout(300);}
await p.mouse.up();await p.waitForTimeout(300);console.log('redraw between press/release:',redraw,'sheet opened:',!!(await p.$('#st-count')));await p.evaluate(()=>Sheet.closeAll());}
await b.close();s.kill();})()
