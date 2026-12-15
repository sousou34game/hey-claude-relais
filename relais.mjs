// Relais Hey Claude : point de rendez-vous entre le téléphone, le PC d'origine et Shadow.
// Un seul fichier, standard web (Request/Response) : tourne sur Deno Deploy, Cloudflare, Node (voir local.js).
// Le téléphone ne parle qu'au relais. Le relais envoie au PC actif : Shadow s'il est connecté, sinon le PC d'origine.
export function creerRelais({ code }) {
  const enc = new TextEncoder()
  const phones = new Set()
  const agents = { origine: null, shadow: null }   // { c: controller, t: dernier signe de vie }
  let tampon = []                                  // évènements du tour en cours (pour un téléphone qui se reconnecte)
  let vise = null                                  // PC visé par la dernière demande (null = le PC actif)
  let occupe = false
  let demarrage = 0                                // heure de l'appui sur « Démarrer Shadow »

  const actif = () => (agents.shadow ? 'shadow' : agents.origine ? 'origine' : null)
  const ligne = o => enc.encode(`data: ${JSON.stringify(o)}\n\n`)
  const aPhones = o => { for (const c of phones) try { c.enqueue(ligne(o)) } catch { phones.delete(c) } }
  const aAgent = (role, o) => { try { agents[role]?.c.enqueue(ligne(o)); return !!agents[role] } catch { agents[role] = null; return false } }
  const etat = () => ({ k: 'actif', qui: actif(), origine: !!agents.origine, shadow: !!agents.shadow, occupe, demarrage: demarrage && Date.now() - demarrage < 15 * 60000 ? demarrage : 0 })
  const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' }
  const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', ...CORS } })
  const sse = (onStart, onStop) => {
    let c, batt
    return new Response(new ReadableStream({
      start(ctl) { c = ctl; batt = setInterval(() => { try { c.enqueue(enc.encode(': \n\n')) } catch { /* fermé */ } }, 20000); onStart(c) },
      cancel() { clearInterval(batt); onStop(c) },
    }), { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...CORS } })
  }
  const secret = (a, b) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0 }

  return async function handle(req) {
    const u = new URL(req.url)
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
    if (u.pathname === '/ping') return json({ ok: true })
    const c = (req.headers.get('authorization') || '').replace(/^Bearer /, '') || u.searchParams.get('c') || ''
    if (!secret(c, code)) return new Response('code incorrect', { status: 401, headers: CORS })
    const role = u.searchParams.get('role')

    // ── téléphone : flux en direct ──
    if (u.pathname === '/flux') return sse(ctl => { phones.add(ctl); ctl.enqueue(ligne(etat())); for (const m of tampon) ctl.enqueue(ligne(m)) }, ctl => phones.delete(ctl))

    // ── PC : connexion sortante, reçoit les ordres ──
    if (u.pathname === '/agent' && (role === 'origine' || role === 'shadow')) {
      return sse(ctl => {
        const avant = actif()
        agents[role] = { c: ctl, t: Date.now() }
        // Shadow arrive : le PC d'origine passe en veille, le téléphone bascule sur Shadow
        if (role === 'shadow') { aAgent('origine', { cmd: 'veille' }); demarrage = 0; vise = null; aPhones({ k: 'statut', t: 'Shadow est prêt, je bascule dessus.' }) }
        aAgent(role, { cmd: 'bonjour', actif: actif() })
        aPhones(etat())
        if (avant !== actif()) tampon = []
      }, ctl => {
        if (agents[role]?.c === ctl) agents[role] = null
        if (role === 'shadow') { aAgent('origine', { cmd: 'reveil' }); aPhones({ k: 'statut', t: 'Shadow s\'est déconnecté, retour sur ton PC.' }) }
        aPhones(etat())
      })
    }
    if (req.method !== 'POST') return new Response('?', { status: 404 })
    let j = {}
    try { j = await req.json() } catch { /* corps vide */ }

    // ── PC : évènements de Claude, relayés au téléphone seulement s'il est le PC actif ──
    if (u.pathname === '/evt' && agents[role]) {
      agents[role].t = Date.now()
      for (const m of Array.isArray(j) ? j : [j]) {
        m.de = role
        // l'écran (capture, direct) passe toujours ; la conversation seulement depuis le PC actif ou celui qu'on vise
        if (m.k === 'ecran') { aPhones(m); continue }
        if (role !== actif() && role !== vise) continue
        if (m.k === 'debut') { tampon = tampon.filter(x => x.k === 'moi'); occupe = true }
        else if (['texte', 'outil', 'bloc', 'erreur', 'fin', 'statut'].includes(m.k)) { tampon.push(m); if (tampon.length > 2000) tampon.shift() }
        if (m.k === 'fin' || m.k === 'erreur') occupe = false
        aPhones(m)
      }
      return json({ ok: true })
    }

    // ── téléphone : ordres ──
    const cible = actif()
    if (u.pathname === '/demarrer') {
      if (agents.shadow) return json({ ok: true, deja: true })
      if (!aAgent('origine', { cmd: 'demarrer-shadow' })) { aPhones({ k: 'erreur', t: 'Ton PC d\'origine n\'est pas connecté.' }); return json({ ok: false }) }
      demarrage = Date.now(); vise = 'origine'; tampon = []
      aPhones({ k: 'statut', t: 'Je demande à ton PC de démarrer Shadow…' }); aPhones(etat())
      return json({ ok: true })
    }
    if (u.pathname === '/annuler') { demarrage = 0; vise = null; aAgent('origine', { cmd: 'arreter' }); aPhones(etat()); return json({ ok: true }) }
    // j.cible = 'origine' | 'shadow' pour viser un PC précis, sinon le PC actif
    const pc = (j.cible === 'origine' || j.cible === 'shadow') && agents[j.cible] ? j.cible : cible
    if (!pc) { aPhones({ k: 'erreur', t: 'Aucun PC connecté.' }); return json({ ok: false }) }
    if (u.pathname === '/ecran') aAgent(pc, { cmd: 'ecran' })
    else if (u.pathname === '/direct') aAgent(pc, { cmd: 'direct', on: !!j.on })
    else if (u.pathname === '/demander' && typeof j.t === 'string' && j.t.trim()) {
      vise = pc === cible ? null : pc
      tampon = [{ k: 'moi', t: j.t, de: pc }]; aPhones(tampon[0])
      aAgent(pc, { cmd: 'demander', t: j.t.trim() })
    } else if (u.pathname === '/arreter') aAgent(vise || pc, { cmd: 'arreter' })
    else if (u.pathname === '/nouvelle') { tampon = []; aAgent(pc, { cmd: 'nouvelle' }) }
    return json({ ok: true })
  }
}
