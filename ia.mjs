// L'IA des applis web du téléphone (Small Talk, pour apprendre l'anglais). La page envoie un texte complet (consignes + données) :
// 1. Claude, avec l'abonnement : l'ordre « ia » part vers un PC où tourne Hey Claude (≥ 2.0.8), qui répond sans aucun outil ;
// 2. sinon (aucun PC, limite de l'abonnement atteinte, PC muet) : Groq, offre gratuite, un modèle après l'autre.
// Adresses (toutes avec le code du relais) :
//   POST /ia        { t, modele, effort, groq:[…], json, max } → lignes JSON : {moteur} {t}… {recommence} {fin} | {erreur}
//   POST /ia/pret   deux Claude se préparent sur le PC (l'appli s'ouvre)
//   POST /ia/fond   { cle, …, notif:{titre,texte} } → travail de fond, qui continue appli fermée ; GET /ia/fond?cle= pour le résultat
//   POST /dire      { t, voix, debit } → mp3 (voix du PC) ; 503 si aucun PC
//   POST /garde     { nom, maj, t } copie des progrès sur les PC ; GET /garde?nom= rend la plus récente
const GROQ = 'https://api.groq.com/openai/v1/chat/completions'
const MODELES_GROQ = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b']
const FOND_MAX = 40, FOND_DUREE = 3 * 86400000

export function lireJson(t) {
  const a = t.indexOf('{'), b = t.lastIndexOf('}')
  if (a < 0 || b < a) return null
  try { return JSON.parse(t.slice(a, b + 1)) } catch { return null }
}

export function creerIA({ agents, roles, ordre, cleGroq = '', notifs = null, noter = console.log, urlGroq = GROQ }) {
  const attentes = new Map()                       // id → fonction qui reçoit la suite de la réponse d'un PC
  const limite = {}, panne = {}                    // par PC : pas avant cette heure (limite de l'abonnement ; PC muet)
  const fond = new Map()                           // cle → { etat: 'encours'|'pret'|'rate', t, moteur, cree }
  const gardes = new Map()                         // nom → { maj, t }
  const sons = new Map()                           // texte+voix → octets mp3
  const repos = {}                                 // modèle Groq → pas avant cette heure
  const nouvelId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
  const pcs = () => roles.filter(r => agents[r] && String(agents[r].cap).split(',').includes('ia'))
  const claudes = () => pcs().filter(r => !(limite[r] > Date.now()) && !(panne[r] > Date.now()))

  // un ordre à un PC, ses réponses une par une (null = trop tard)
  function dialogue(role, o) {
    const id = nouvelId(), file = []; let reveil = null, fini = false
    attentes.set(id, m => { file.push(m); reveil?.() })
    ordre(role, { ...o, id })
    return {
      async suite(ms) {
        if (!file.length) await new Promise(r => { const t = setTimeout(r, ms); reveil = () => { clearTimeout(t); r() } })
        reveil = null
        return file.shift() || null
      },
      fermer(couper) { if (fini) return; fini = true; attentes.delete(id); if (couper) ordre(role, { cmd: 'ia-stop', id }) },
    }
  }

  async function* parClaude(role, j) {
    const d = dialogue(role, { cmd: 'ia', t: j.t, modele: j.modele, effort: j.effort })
    const lent = j.effort && j.effort !== 'low'
    let couper = true, premier = true
    try {
      for (;;) {
        const m = await d.suite(premier ? (lent ? 200000 : 15000) : lent ? 90000 : 20000)
        if (!m) { panne[role] = Date.now() + 60000; throw new Error('le PC ne répond pas') }
        if (m.erreur) {
          couper = false
          if (m.limite) limite[role] = Math.min(m.limite, Date.now() + 8 * 86400000)
          else panne[role] = Date.now() + 30000
          throw new Error(m.erreur)
        }
        if (m.t) { premier = false; yield m.t }
        if (m.fin) { couper = false; return }
      }
    } finally { d.fermer(couper) }
  }

  async function* parGroq(modele, j) {
    const corps = {
      model: modele, stream: true, messages: [{ role: 'user', content: j.t }], max_completion_tokens: Math.min(+j.max || 900, 5000),
      ...(modele.startsWith('openai/') ? { reasoning_effort: 'low', include_reasoning: false } : { reasoning_effort: 'none' }),
      ...(j.json ? { response_format: { type: 'json_object' } } : {}),
    }
    const r = await fetch(urlGroq, { method: 'POST', headers: { authorization: 'Bearer ' + cleGroq, 'content-type': 'application/json' }, body: JSON.stringify(corps), signal: AbortSignal.timeout(60000) })
    if (!r.ok) {
      const d = await r.text().catch(() => '')
      if (r.status === 429) repos[modele] = Date.now() + Math.min((+r.headers.get('retry-after') || 20) * 1000, 6 * 3600000)
      throw new Error(`Groq ${r.status} ${d.slice(0, 160)}`)
    }
    const dec = new TextDecoder(); let reste = '', recu = false
    for await (const b of r.body) {
      reste += dec.decode(b, { stream: true })
      const l = reste.split('\n'); reste = l.pop()
      for (const x of l) {
        if (!x.startsWith('data: ') || x.includes('[DONE]')) continue
        let m; try { m = JSON.parse(x.slice(6)) } catch { continue }
        if (m.error) throw new Error('Groq ' + (m.error.message || 'erreur'))
        const t = m.choices?.[0]?.delta?.content
        if (t) { recu = true; yield t }
      }
    }
    if (!recu) throw new Error('Groq : réponse vide')
  }

  // la chaîne complète : Claude (un PC puis l'autre), puis les modèles Groq
  async function* repondre(j) {
    const groq = [...new Set([...(Array.isArray(j.groq) ? j.groq.filter(m => MODELES_GROQ.includes(m)) : []), ...MODELES_GROQ])]
    const voies = [...claudes().map(r => ['claude', r]), ...(cleGroq ? groq.map(m => ['groq', m]) : [])]
    let erreur = 'Aucun PC connecté et pas de secours réglé.', entame = false
    for (const [moteur, qui] of voies) {
      if (moteur === 'groq' && repos[qui] > Date.now()) { erreur = 'Claude et Groq sont à leur limite pour le moment.'; continue }
      let tout = ''
      try {
        if (entame) yield { recommence: true }
        yield { moteur }
        entame = true
        for await (const t of moteur === 'claude' ? parClaude(qui, j) : parGroq(qui, j)) { tout += t; yield { t } }
        if (j.json && !lireJson(tout)) throw new Error('réponse illisible')
        yield { fin: true, moteur }
        return
      } catch (e) { erreur = e.message; noter(`ia : ${qui} — ${e.message}`) }
    }
    yield { erreur }
  }

  async function travailFond(cle, j) {
    const f = fond.get(cle)
    for (let essai = 0; essai < 2; essai++) {
      let t = '', moteur = ''
      for await (const m of repondre(j)) {
        if (m.recommence) t = ''
        if (m.moteur) moteur = m.moteur
        if (m.t) t += m.t
        if (m.erreur) f.erreur = m.erreur
        if (m.fin) {
          Object.assign(f, { etat: 'pret', t, moteur, fini: Date.now() })
          if (j.notif?.titre) notifs?.prevenir('anglais', { titre: j.notif.titre, texte: j.notif.texte || '' })
          return
        }
      }
      await new Promise(r => setTimeout(r, 25000))
    }
    f.etat = 'rate'
  }

  setInterval(() => { for (const [c, f] of fond) if (Date.now() - f.cree > FOND_DUREE) fond.delete(c) }, 3600000).unref?.()

  const valable = j => typeof j?.t === 'string' && j.t.trim() && j.t.length < 120000
  return {
    // réponse d'un PC (évènement « ia » de /evt)
    recevoir(m) { attentes.get(String(m.id))?.(m) },

    async traiter(req, u, CORS, corps) {
      const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS } })
      const ch = u.pathname

      if (req.method === 'GET' && ch === '/ia/etat') {
        const l = Math.max(0, ...pcs().map(r => limite[r] || 0))
        return json({ ok: true, claude: claudes().length > 0, pc: pcs().length, limite: l > Date.now() ? l : 0, groq: !!cleGroq })
      }
      if (req.method === 'GET' && ch === '/ia/fond') {
        const f = fond.get(u.searchParams.get('cle') || '')
        return f ? json({ ok: true, etat: f.etat, t: f.etat === 'pret' ? f.t : '', moteur: f.moteur || '', erreur: f.etat === 'rate' ? f.erreur : '' }) : json({ ok: false, etat: 'inconnu' }, 404)
      }
      if (req.method === 'GET' && ch === '/garde') {
        const nom = u.searchParams.get('nom') || ''
        let mieux = gardes.get(nom) || { maj: 0, t: '' }
        const lus = await Promise.all(pcs().map(async r => {
          const d = dialogue(r, { cmd: 'rendre', nom })
          try { return (await d.suite(6000))?.t || '' } finally { d.fermer() }
        }))
        for (const t of lus) { let maj = 0; try { maj = +JSON.parse(t).maj || 0 } catch { /* rien */ } if (maj > mieux.maj) mieux = { maj, t } }
        return json({ ok: true, ...mieux })
      }
      if (req.method !== 'POST') return json({ ok: false }, 404)
      const j = await corps(req)

      if (ch === '/ia/pret') { const [r] = claudes(); if (r) ordre(r, { cmd: 'ia-pret' }); return json({ ok: true, claude: !!r }) }
      if (ch === '/ia/fond') {
        const cle = String(j.cle || '')
        if (!/^[\w-]{4,80}$/.test(cle) || !valable(j)) return json({ ok: false }, 400)
        const deja = fond.get(cle)
        if (!deja || deja.etat === 'rate') {
          if (fond.size >= FOND_MAX) fond.delete(fond.keys().next().value)
          fond.set(cle, { etat: 'encours', cree: Date.now() })
          travailFond(cle, j).catch(e => { const f = fond.get(cle); if (f) { f.etat = 'rate'; f.erreur = e.message } })
        }
        return json({ ok: true, etat: fond.get(cle).etat })
      }
      if (ch === '/dire') {
        const t = String(j.t || '').trim().slice(0, 1500), cle = `${j.voix}|${j.debit}|${t}`
        if (!t) return json({ ok: false }, 400)
        let b = sons.get(cle)
        for (const r of b ? [] : pcs()) {
          const d = dialogue(r, { cmd: 'dire', t, voix: j.voix, debit: j.debit })
          const m = await d.suite(9000); d.fermer()
          if (m?.audio) { b = Buffer.from(m.audio, 'base64'); if (sons.size > 150) sons.delete(sons.keys().next().value); sons.set(cle, b); break }
        }
        return b ? new Response(b, { headers: { 'content-type': 'audio/mpeg', ...CORS } }) : json({ ok: false, erreur: 'voix indisponible' }, 503)
      }
      if (ch === '/garde') {
        const nom = String(j.nom || ''), maj = +j.maj || 0
        if (!/^[a-z0-9-]{1,40}$/.test(nom) || typeof j.t !== 'string' || j.t.length > 6e6) return json({ ok: false }, 400)
        if (maj < (gardes.get(nom)?.maj || 0)) return json({ ok: false, erreur: 'plus ancien' }, 409)
        gardes.set(nom, { maj, t: j.t })
        for (const r of pcs()) ordre(r, { cmd: 'garder', nom, t: j.t })
        return json({ ok: true, pc: pcs().length })
      }
      if (ch !== '/ia' || !valable(j)) return json({ ok: false }, ch === '/ia' ? 400 : 404)

      const enc = new TextEncoder(), it = repondre(j)
      return new Response(new ReadableStream({
        async start(c) {
          // un premier octet tout de suite : certains réseaux gardent la réponse tant que rien n'arrive
          c.enqueue(enc.encode('\n'))
          try { for await (const m of it) c.enqueue(enc.encode(JSON.stringify(m) + '\n')) } catch { /* téléphone parti */ }
          try { c.close() } catch { /* déjà fermé */ }
        },
        cancel() { it.return?.() },
      }), { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no', ...CORS } })
    },
  }
}
