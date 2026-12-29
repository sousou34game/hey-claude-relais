// Relais Hey Claude : point de rendez-vous entre le téléphone, le PC normal (« origine ») et Shadow.
// Un seul fichier, standard web (Request/Response) : tourne sur Node (server.mjs, Railway), Deno, Cloudflare.
// - Le téléphone parle à l'un OU l'autre PC (onglets) : chaque PC a sa conversation, tout est relayé avec « de ».
// - Les deux Claude peuvent se parler : /question (de l'un) → ordre « question » (à l'autre) → /reponse.
// - /maj : ordre de mise à jour envoyé aux deux PC (ils se mettent à jour tout seuls, sans réinstaller).
import { creerIA } from './ia.mjs'

export function creerRelais({ code, notifs = null, cleGroq = '', urlGroq }) {
  const enc = new TextEncoder()
  const ROLES = ['origine', 'shadow']
  const phones = new Set()
  const agents = { origine: null, shadow: null }   // { c: controller, t: dernier signe de vie, v: version de Hey Claude }
  const tampon = { origine: [], shadow: [] }       // évènements du tour en cours de chaque PC (téléphone qui se reconnecte)
  const occupe = { origine: false, shadow: false }
  const questions = new Map()                      // id → { de, vers, t, reponse, cree }
  let demarrage = 0                                // heure de l'appui sur « Démarrer Shadow »
  const pieces = new Map()                         // id → { b: octets, type, nom, cree } : photos/fichiers/audio du téléphone, fichiers envoyés par un PC
  const departs = { origine: null, shadow: null }  // PC déconnecté : on attend un peu avant de l'annoncer (Railway coupe les flux toutes les 15 min)
  // notifications du téléphone : seulement pour ce qu'il a demandé lui-même ('mobile'), pas pour ce qui est fait sur le PC
  const tour = { origine: '', shadow: '' }         // '' | 'mobile' | 'demarrage' (le PC normal allume Shadow : « Shadow est prêt » suffit)
  const boot = Date.now().toString(36)               // le téléphone sait ainsi si le relais a redémarré
  let seq = 0                                      // n° de chaque évènement : le téléphone ignore ce qu'il a déjà (rejeu à la reconnexion)
  const KS = ['moi', 'texte', 'outil', 'bloc', 'erreur', 'fin', 'statut', 'image', 'pensee', 'fichier', 'file', 'pris', 'debut']

  const present = r => !!agents[r] || !!departs[r]
  const actif = () => (present('shadow') ? 'shadow' : present('origine') ? 'origine' : null)
  const autre = r => (r === 'shadow' ? 'origine' : 'shadow')
  const ligne = o => enc.encode(`data: ${JSON.stringify(o)}\n\n`)
  const aPhones = o => { for (const c of phones) try { c.enqueue(ligne(o)) } catch { phones.delete(c) } }
  const enAttente = { origine: [], shadow: [] }   // ordres arrivés pendant une courte coupure : envoyés au retour du PC
  const aAgent = (role, o) => {
    if (!agents[role]) { if (departs[role] && o.cmd !== 'autre') { enAttente[role].push(o); return true } return false }
    try { agents[role].c.enqueue(ligne(o)); return true } catch { agents[role] = null; return false }
  }
  // l'IA des applis du téléphone (Small Talk…) : Claude par un PC, Groq en secours
  const ia = creerIA({ agents, roles: ROLES, cleGroq, notifs, urlGroq, ordre: (r, o) => { if (agents[r]) aAgent(r, o) } })
  const etat = () => ({
    k: 'actif', boot, qui: actif(), origine: present('origine'), shadow: present('shadow'),
    vOrigine: agents.origine?.v || '', vShadow: agents.shadow?.v || '', capOrigine: agents.origine?.cap || '', capShadow: agents.shadow?.cap || '',
    occupe: { ...occupe }, demarrage: demarrage && Date.now() - demarrage < 15 * 60000 ? demarrage : 0,
  })
  const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, x-nom', 'access-control-allow-methods': 'GET, POST, OPTIONS' }
  const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS } })
  const sse = (onStart, onStop) => {
    let c, batt
    return new Response(new ReadableStream({
      start(ctl) { c = ctl; batt = setInterval(() => { try { c.enqueue(enc.encode(': \n\n')) } catch { /* fermé */ } }, 20000); onStart(c) },
      cancel() { clearInterval(batt); onStop(c) },
    }), { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no', ...CORS } })
  }
  const secret = (a, b) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0 }
  // corps : UTF-8, sinon Windows-1252 (un vieux PowerShell ou curl de Windows n'envoie pas toujours de l'UTF-8 → accents cassés)
  async function corps(req) {
    const b = new Uint8Array(await req.arrayBuffer())
    if (!b.length) return {}
    let t
    try { t = new TextDecoder('utf-8', { fatal: true }).decode(b) } catch { t = new TextDecoder('windows-1252').decode(b) }
    try { return JSON.parse(t.replace(/^﻿/, '')) } catch { return {} }
  }
  setInterval(() => {
    for (const [id, q] of questions) if (Date.now() - q.cree > 3600000) questions.delete(id)
    for (const [id, p] of pieces) if (Date.now() - p.cree > 2 * 3600000) pieces.delete(id)
  }, 600000)
  // fin d'un tour demandé par le téléphone : on le prévient avec le dernier message de Claude
  function prevenir(role, m) {
    const quoi = tour[role]
    if (!notifs || !quoi) return
    tour[role] = ''
    if (m.arrete) return
    if (m.k === 'erreur') return notifs.prevenirClaude({ titre: quoi === 'demarrage' ? 'Shadow n’a pas démarré' : 'Claude s’est arrêté', texte: m.t || 'Une erreur est survenue.' })
    if (quoi === 'demarrage') return
    let t = ''
    for (const x of tampon[role]) { if (x.k === 'outil') t = ''; else if (x.k === 'texte') t += x.t; else if (x.k === 'bloc') t += '\n' }
    t = t.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/^.*📁.*$/gm, ' ').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^\s*[-#>]+\s+/gm, '').replace(/[*`|]|__/g, '').replace(/\s+/g, ' ').trim()
    notifs.prevenirClaude({ titre: /\?$/.test(t) ? 'Claude attend ta réponse' : 'Claude a fini', texte: t || 'Ta réponse est prête.' })
  }
  const nouvelId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
  function garderPiece(b, type, nom) {
    // 400 Mo au plus en mémoire : les plus anciennes partent
    let total = b.length; for (const p of pieces.values()) total += p.b.length
    for (const [id, p] of pieces) { if (total < 400e6) break; total -= p.b.length; pieces.delete(id) }
    const id = nouvelId(); pieces.set(id, { b, type: type || 'application/octet-stream', nom: nom || 'fichier', cree: Date.now() }); return id
  }

  return async function handle(req) {
    const u = new URL(req.url)
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
    if (u.pathname === '/ping') return json({ ok: true, version: 5 })
    const c = (req.headers.get('authorization') || '').replace(/^Bearer /, '') || u.searchParams.get('c') || ''
    if (u.pathname.startsWith('/notif/')) return notifs ? notifs.traiter(req, u.pathname, secret(c, code)) : json({ ok: false }, 404)
    if (!secret(c, code)) return new Response('code incorrect', { status: 401, headers: CORS })
    const role = u.searchParams.get('role')
    if (/^\/(ia(\/\w+)?|dire|garde)$/.test(u.pathname)) return ia.traiter(req, u, CORS, corps)

    // ── pièces : photos / fichiers / audio envoyés par le téléphone, fichiers renvoyés par un PC ──
    if (u.pathname === '/piece' && req.method === 'POST') {
      const b = new Uint8Array(await req.arrayBuffer())
      if (!b.length) return json({ ok: false, erreur: 'vide' }, 400)
      if (b.length > 150e6) return json({ ok: false, erreur: 'trop gros (150 Mo max)' }, 413)
      let nom = 'fichier'; try { nom = decodeURIComponent(req.headers.get('x-nom') || 'fichier') } catch { /* nom illisible */ }
      return json({ ok: true, id: garderPiece(b, (req.headers.get('content-type') || '').split(';')[0], nom.replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 120)) })
    }
    if (u.pathname === '/piece' && req.method === 'GET') {
      const p = pieces.get(u.searchParams.get('id') || '')
      if (!p) return new Response('introuvable', { status: 404, headers: CORS })
      const dispo = (u.searchParams.get('dl') ? 'attachment' : 'inline') + `; filename*=UTF-8''${encodeURIComponent(p.nom)}`
      return new Response(p.b, { headers: { 'content-type': p.type, 'content-length': String(p.b.length), 'content-disposition': dispo, 'cache-control': 'private, max-age=7200', ...CORS } })
    }

    // ── téléphone : flux en direct (les deux PC) ──
    if (u.pathname === '/flux') return sse(ctl => {
      phones.add(ctl); ctl.enqueue(ligne(etat()))
      for (const r of ROLES) for (const m of tampon[r]) ctl.enqueue(ligne(m))
    }, ctl => phones.delete(ctl))

    // ── PC : connexion sortante, reçoit les ordres ──
    if (u.pathname === '/agent' && ROLES.includes(role)) {
      return sse(ctl => {
        const revient = !!departs[role]
        clearTimeout(departs[role]); departs[role] = null
        agents[role] = { c: ctl, t: Date.now(), v: (u.searchParams.get('v') || '').slice(0, 20), cap: (u.searchParams.get('cap') || '').slice(0, 100) }
        if (role === 'shadow' && !revient) { if (demarrage) notifs?.prevenirClaude({ titre: 'Shadow est prêt', texte: 'Tu peux parler à Claude.' }); demarrage = 0; aPhones({ k: 'statut', t: 'Shadow est prêt.', de: 'shadow' }) }
        aAgent(role, { cmd: 'bonjour', actif: actif(), autre: !!agents[autre(role)] })
        for (const o of enAttente[role].splice(0)) aAgent(role, o)
        aAgent(autre(role), { cmd: 'autre', on: true })
        aPhones(etat())
      }, ctl => {
        if (agents[role]?.c !== ctl) return
        agents[role] = null
        // coupure courte (Railway ferme les flux toutes les 15 min, le PC se rebranche aussitôt) : on ne dit rien
        clearTimeout(departs[role])
        departs[role] = setTimeout(() => {
          departs[role] = null
          if (agents[role]) return
          enAttente[role] = []
          occupe[role] = false
          if (role === 'shadow') aPhones({ k: 'statut', t: 'Shadow s\'est déconnecté.', de: 'shadow' })
          aAgent(autre(role), { cmd: 'autre', on: false })
          aPhones(etat())
        }, 25000)
      })
    }

    // ── Claude ↔ Claude : la réponse à une question est-elle prête ? ──
    if (u.pathname === '/reponse' && req.method === 'GET') {
      const q = questions.get(u.searchParams.get('id') || '')
      if (!q) return json({ ok: false, erreur: 'question inconnue' }, 404)
      return json({ ok: true, pret: q.reponse !== null, t: q.reponse, occupe: occupe[q.vers], connecte: !!agents[q.vers] })
    }

    if (req.method !== 'POST') return new Response('?', { status: 404, headers: CORS })
    const j = await corps(req)

    // réponses d'un PC aux applis du téléphone (jamais montrées dans Hey Claude)
    if (u.pathname === '/evt' && Array.isArray(j) && j.length && j.every(m => m?.k === 'ia')) { for (const m of j) ia.recevoir(m); return json({ ok: true }) }

    // ── PC : évènements de Claude, tous relayés au téléphone (marqués « de ») ──
    if (u.pathname === '/evt' && ROLES.includes(role) && agents[role]) {
      agents[role].t = Date.now()
      let change = false
      for (const m of Array.isArray(j) ? j : [j]) {
        if (!m || typeof m !== 'object') continue
        m.de = role
        if (m.k !== 'ecran' && m.k !== 'voix') m.s = ++seq
        if (m.k === 'ecran') { aPhones(m); continue }
        if (m.k === 'debut') { tampon[role] = tampon[role].filter(x => x.k === 'moi'); if (!occupe[role]) change = true; occupe[role] = true; if (tour[role] !== 'demarrage') tour[role] = m.mobile ? 'mobile' : '' }
        if (KS.includes(m.k)) {
          tampon[role].push(m)
          if (tampon[role].length > 2000) tampon[role].shift()
        }
        if (m.k === 'fin' || m.k === 'erreur') { if (occupe[role]) change = true; occupe[role] = false }
        aPhones(m)
        if (m.k === 'fin' || m.k === 'erreur') prevenir(role, m)
      }
      if (change) aPhones(etat())
      return json({ ok: true })
    }

    // ── Claude ↔ Claude ──
    if (u.pathname === '/question' && ROLES.includes(role)) {
      const vers = autre(role), t = String(j.t || '').trim()
      if (!t) return json({ ok: false, erreur: 'message vide' }, 400)
      if (!agents[vers]) return json({ ok: false, erreur: `L'autre PC (${vers === 'shadow' ? 'Shadow' : 'PC normal'}) n'est pas connecté.` }, 409)
      const id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
      questions.set(id, { de: role, vers, t, reponse: null, cree: Date.now() })
      aAgent(vers, { cmd: 'question', id, de: role, t })
      return json({ ok: true, id })
    }
    if (u.pathname === '/reponse' && ROLES.includes(role)) {
      const q = questions.get(String(j.id || ''))
      if (q && q.vers === role) q.reponse = String(j.t ?? '')
      return json({ ok: !!q })
    }

    // ── téléphone (ou PC) : mise à jour des deux PC ──
    if (u.pathname === '/maj') {
      const n = ROLES.filter(r => aAgent(r, { cmd: 'maj', force: !!j.force })).length
      aPhones({ k: 'statut', t: n ? `Mise à jour demandée à ${n} PC.` : 'Aucun PC connecté.', de: actif() || 'shadow' })
      return json({ ok: n > 0, n })
    }

    // ── téléphone : démarrer Shadow (via le Claude du PC normal) ──
    if (u.pathname === '/demarrer') {
      if (agents.shadow) return json({ ok: true, deja: true })
      if (!aAgent('origine', { cmd: 'demarrer-shadow' })) { aPhones({ k: 'erreur', t: 'Ton PC normal n\'est pas connecté.', de: 'origine' }); return json({ ok: false }) }
      demarrage = Date.now(); tour.origine = 'demarrage'; tampon.origine = []
      aPhones({ k: 'statut', t: 'Je demande à ton PC de démarrer Shadow…', de: 'origine' }); aPhones(etat())
      return json({ ok: true })
    }
    if (u.pathname === '/annuler') { demarrage = 0; aAgent('origine', { cmd: 'arreter' }); aPhones(etat()); return json({ ok: true }) }

    // ── téléphone : ordres au PC choisi (j.cible), sinon au PC actif ──
    const pc = ROLES.includes(j.cible) && present(j.cible) ? j.cible : actif()
    if (!pc) { aPhones({ k: 'erreur', t: 'Aucun PC connecté.', de: j.cible || 'shadow' }); return json({ ok: false }) }
    if (ROLES.includes(j.cible) && pc !== j.cible) return json({ ok: false, erreur: 'PC pas connecté' }, 409)
    if (u.pathname === '/ecran') aAgent(pc, { cmd: 'ecran' })
    else if (u.pathname === '/direct') aAgent(pc, { cmd: 'direct', on: !!j.on })
    else if (u.pathname === '/demander' && ((typeof j.t === 'string' && j.t.trim()) || Array.isArray(j.pieces))) {
      const pj = (Array.isArray(j.pieces) ? j.pieces : []).filter(p => p && pieces.has(p.id)).slice(0, 20).map(p => ({ id: p.id, nom: pieces.get(p.id).nom, type: pieces.get(p.id).type }))
      const m = { k: 'moi', t: String(j.t || '').trim(), pieces: pj, de: pc, s: ++seq }
      if (occupe[pc]) tampon[pc].push(m); else tampon[pc] = [m]
      aPhones(m); tour[pc] = 'mobile'
      aAgent(pc, { cmd: 'demander', t: m.t, pieces: pj, voix: !!j.voix })
    }
    // ordres simples relayés tels quels au PC (historique, conversation, téléchargement, dictée, voix, mise à jour…)
    else if (u.pathname === '/ordre' && ['historique', 'conversation', 'telecharger', 'dictee', 'voix', 'maj', 'usage'].includes(j.cmd)) {
      const o = { ...j }; delete o.cible
      if (!aAgent(pc, o)) return json({ ok: false, erreur: 'PC pas joignable' }, 409)
    } else if (u.pathname === '/arreter') aAgent(pc, { cmd: 'arreter' })
    else if (u.pathname === '/nouvelle') { tampon[pc] = []; aAgent(pc, { cmd: 'nouvelle' }) }
    else return json({ ok: false }, 404)
    return json({ ok: true, pc })
  }
}
