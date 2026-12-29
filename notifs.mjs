// Notifications (Web Push) des applis web installées sur l'iPhone.
// - Suivi Calories : le téléphone calcule lui-même ses rappels et envoie sa liste { at, titre, texte } ; ici on ne fait
//   que les envoyer à l'heure. Pas de code secret (la page est publique) : chacun ne peut agir que sur son propre abonnement.
// - Hey Claude : prévient quand Claude a fini, sauf si la page est ouverte sous les yeux. Protégé par le code du relais.
// - Small Talk (anglais) : leçon prête (prevenir) et rappels à l'heure, avec le code du relais.
// Les abonnements restent en mémoire : chaque appli renvoie le sien à l'ouverture, donc un redémarrage se répare tout seul.
import * as webpush from 'web-push'

export const CLE_PUBLIQUE = 'BL-QM0YVhMF9sP7U6uFkMUfTxJ5tzpCZJZVIUX6v4HAxzhrDR9bRxt5jgjwnj5lNutBAH42VY8zqd-QTWjAzI6w'
const APPLIS = {
  calories: { page: 'https://soufianesimmou.github.io/suivi-calories/', ttl: 1200 },
  claude: { page: 'https://sousou34game.github.io/hey-claude-mobile/', ttl: 6 * 3600 },
  anglais: { page: 'https://sousou34game.github.io/small-talk/', ttl: 6 * 3600 },
}
// services d'envoi connus (Apple, Google, Mozilla, Microsoft) : le serveur n'appelle jamais une autre adresse
const SERVICES = /^https:\/\/([a-z0-9-]+\.)*(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)\//i
const RETARD_MAX = 20 * 60000, PRESENCE = 45000, MAX_ABONNES = 200, MAX_RAPPELS = 80

export function creerNotifs({ clePrivee, noter = console.log }) {
  const actif = !!clePrivee
  if (actif) webpush.setVapidDetails('https://hey-claude-relais-production.up.railway.app', CLE_PUBLIQUE, clePrivee)
  else noter('notifs : VAPID_PRIVEE manquante, notifications désactivées')
  const abonnes = new Map()   // endpoint → { app, sub, plan, vu, present }

  const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'POST, OPTIONS' }
  const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS } })
  const court = (t, n) => { t = String(t ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t }

  function abonner(app, sub) {
    const e = sub && typeof sub.endpoint === 'string' ? sub.endpoint : ''
    const k = sub?.keys
    if (!SERVICES.test(e) || e.length > 1000 || typeof k?.p256dh !== 'string' || typeof k?.auth !== 'string') return null
    let a = abonnes.get(e)
    if (!a || a.app !== app) {
      if (abonnes.size >= MAX_ABONNES) abonnes.delete([...abonnes].sort((x, y) => x[1].vu - y[1].vu)[0][0])
      a = { app, plan: [], present: 0 }; abonnes.set(e, a)
    }
    a.sub = { endpoint: e, keys: { p256dh: k.p256dh, auth: k.auth } }; a.vu = Date.now()
    return a
  }

  async function envoyer(a, { titre, texte, tag }) {
    const { page, ttl } = APPLIS[a.app]
    // format « déclaratif » : iOS 18.4+ l'affiche seul ; ailleurs, sw.js lit le même contenu
    const corps = JSON.stringify({ web_push: 8030, notification: { title: court(titre, 80), body: court(texte, 220), navigate: page, lang: 'fr', dir: 'ltr', silent: false, ...(tag ? { tag } : {}) } })
    try { await webpush.sendNotification(a.sub, corps, { TTL: ttl, urgency: 'high', timeout: 15000 }); return true }
    catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) abonnes.delete(a.sub.endpoint)   // appli supprimée ou notifications coupées
      noter(`notifs : ${a.app} ${e.statusCode || ''} ${court(e.body || e.message, 200)}`)
      return false
    }
  }
  const essai = (a, titre, texte) => setTimeout(() => envoyer(a, { titre, texte, tag: 'essai' }), 5000)

  if (actif) setInterval(() => {
    const t = Date.now()
    for (const a of abonnes.values()) {
      if (!a.plan.length || a.plan[0].at > t) continue
      const dus = a.plan.filter(r => r.at <= t)
      a.plan = a.plan.filter(r => r.at > t)
      const r = dus.at(-1)   // plusieurs d'un coup (serveur gelé) : seulement le dernier
      if (t - r.at < RETARD_MAX) envoyer(a, { ...r, tag: 'rappel' })
    }
  }, 10000).unref()

  const prevenir = (app, n) => { for (const a of abonnes.values()) if (a.app === app && Date.now() - a.present > PRESENCE) envoyer(a, { tag: app, ...n }) }
  return {
    prevenir,
    // Claude a fini (ou s'est arrêté, ou Shadow est prêt) : prévient les téléphones qui n'ont pas la page sous les yeux
    prevenirClaude: n => prevenir('claude', n),
    // répond aux adresses /notif/… ; `autorise` = le code secret du relais est bon
    async traiter(req, chemin, autorise) {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
      if (req.method !== 'POST') return json({ ok: false }, 404)
      if (!actif) return json({ ok: false, erreur: 'notifications pas encore réglées sur le serveur' }, 503)
      const brut = await req.text()
      if (brut.length > 60000) return json({ ok: false, erreur: 'trop gros' }, 413)
      let j; try { j = JSON.parse(brut) } catch { j = null }
      if (!j || typeof j !== 'object') return json({ ok: false }, 400)

      const app = chemin.split('/')[2] || ''
      if (!Object.hasOwn(APPLIS, app)) return json({ ok: false }, 404)
      if (app !== 'calories' && !autorise) return json({ ok: false, erreur: 'code incorrect' }, 401)

      if (chemin === `/notif/${app}/stop`) {
        const a = abonnes.get(String(j.endpoint || '')); if (a?.app === app) abonnes.delete(a.sub.endpoint)
        return json({ ok: true })
      }
      if (chemin !== `/notif/${app}`) return json({ ok: false }, 404)
      const a = abonner(app, j.sub)
      if (!a) return json({ ok: false, erreur: 'abonnement refusé' }, 400)
      if (app !== 'calories') a.present = j.present ? Date.now() : 0
      if (app !== 'claude' && Array.isArray(j.plan)) {
        const t = Date.now()
        a.plan = j.plan.filter(r => r && Number.isFinite(r.at) && r.at > t && r.at < t + 9 * 86400000 && typeof r.titre === 'string')
          .slice(0, MAX_RAPPELS).map(r => ({ at: r.at, titre: r.titre, texte: r.texte })).sort((x, y) => x.at - y.at)
      }
      if (j.essai) essai(a, ...{
        claude: ['Notifications activées', 'Je te préviens ici dès que Claude a fini.'],
        calories: ['Rappels activés', 'Tes prochains rappels arriveront comme celui-ci.'],
        anglais: ['You’re all set!', 'Je te préviens ici quand une leçon est prête.'],
      }[app])
      return json({ ok: true, rappels: a.plan.length })
    },
  }
}
