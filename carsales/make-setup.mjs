import { readFileSync, writeFileSync } from 'node:fs'
import { chromium } from 'playwright'

const brd = readFileSync(new URL('BRD.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const sections = brd.match(/^## Administrator setup\n([\s\S]*?)^## IdentityHub and email configuration\n([\s\S]*?)^### Deployment notes$/m)
if (!sections) throw Error('Missing setup, email configuration or deployment headings in BRD.md')

const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
function body(markdown) {
  return markdown.trim().split(/\n\n+/).filter(block => !block.startsWith('[Download')).map(block => {
    if (block.startsWith('```')) return `<pre>${escape(block.split('\n').slice(1,-1).join('\n'))}</pre>`
    if (block.startsWith('### ')) return `<h2>${escape(block.slice(4))}</h2>`
    return `<p>${escape(block).replaceAll(/`([^`]+)`/g,'<code>$1</code>').replaceAll(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>')}</p>`
  }).join('')
}

const titles = ['Activate the first administrator', 'Enable registration emails']
const html = `<html lang="en"><head><meta charset="utf-8">
<title>Motorlane | Administrator and registration setup</title>
<style>
  @page{size:A4;margin:0}
  *{box-sizing:border-box}
  body{margin:0;color:#15283d;font:10.5pt/1.42 'Segoe UI',sans-serif;-webkit-print-color-adjust:exact}
  section{width:210mm;height:296mm;padding:14mm 17mm;position:relative;break-after:page}
  section:last-child{break-after:auto}
  header,footer{display:flex;justify-content:space-between;font-weight:700;letter-spacing:1.2px;font-size:9pt;color:#006a62}
  header{border-top:5px solid;padding-top:10px}
  footer{position:absolute;bottom:10mm;left:17mm;right:17mm;border-top:1px solid #b3cfcc;padding-top:7px}
  h1{font-size:24pt;letter-spacing:-.6px;line-height:1.16;margin:18px 0}
  h2{font-size:13pt;color:#006a62;margin:16px 0 5px}
  p{margin:6px 0}
  pre,code{font:9.5pt/1.4 Consolas,monospace}
  code{background:#eaf3f4}
  pre{background:#102d40;color:white;padding:10px 12px;border-radius:5px;margin:9px 0}
  section:first-child{font-size:11pt;line-height:1.55}
  section:first-child h2{margin-top:23px}
</style></head><body>${titles.map((title,i)=>`<section>
  <header><span>MOTORLANE</span><span>IDENTITYHUB / SETUP</span></header>
  <main><h1>${title}</h1>${body(sections[i+1])}</main>
  <footer><span>Motorlane &nbsp; / &nbsp; Server setup</span><span>0${i+1} / 02</span></footer>
</section>`).join('')}</body></html>`

const browser = await chromium.launch({channel:'chrome'})
try {
  const page = await browser.newPage()
  await page.setContent(html)
  await page.emulateMedia({media:'print'})
  await page.evaluate(async()=>{
    await document.fonts.ready
    for (const section of document.querySelectorAll('section')) {
      const main = section.querySelector('main')
      const gap = ()=>section.querySelector('footer').offsetTop-main.offsetTop-main.offsetHeight
      while (gap()<20 && parseFloat(getComputedStyle(section).fontSize)>12) {
        section.style.fontSize = (parseFloat(getComputedStyle(section).fontSize)-0.25)+'px'
      }
      if (gap()<12 || main.scrollWidth>main.clientWidth) throw Error('Layout overflow: '+main.querySelector('h1').textContent)
    }
  })
  const pdf = await page.pdf({preferCSSPageSize:true,printBackground:true,tagged:true})
  writeFileSync(new URL('Motorlane-Setup.pdf',import.meta.url),pdf)
  console.log('Rebuilt Motorlane-Setup.pdf')
} finally {
  await browser.close()
}
