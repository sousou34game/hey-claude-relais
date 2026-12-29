if (!process.env.RELAIS_CODE) { console.error('RELAIS_CODE manquant'); process.exit(1) }
// Lancement local / sur n'importe quelle machine Node : node local.js  (RELAIS_CODE, PORT)
import http from 'node:http'
import fs from 'node:fs'
import { creerRelais } from './relais.mjs'
import { creerNotifs } from './notifs.mjs'
const code = process.env.RELAIS_CODE
const handle = creerRelais({ code, notifs: creerNotifs({ clePrivee: process.env.VAPID_PRIVEE }), cleGroq: process.env.GROQ_API_KEY || '' })
http.createServer(async (rq, rs) => {
  const body = ['GET', 'HEAD'].includes(rq.method) ? undefined : await new Promise(r => { const a = []; rq.on('data', d => a.push(d)); rq.on('end', () => r(Buffer.concat(a))) })
  const rep = await handle(new Request('http://x' + rq.url, { method: rq.method, headers: rq.headers, body }))
  rs.writeHead(rep.status, Object.fromEntries(rep.headers))
  if (!rep.body) return rs.end()
  const rd = rep.body.getReader(); rs.on('close', () => rd.cancel())
  for (;;) { const { done, value } = await rd.read(); if (done) break; rs.write(value) }
  rs.end()
}).listen(process.env.PORT || 8787, '0.0.0.0', () => console.log('relais sur', process.env.PORT || 8787))
