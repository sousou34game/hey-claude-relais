// Serveur Hey Claude (Deno Deploy). Variable d'environnement : RELAIS_CODE = ton code secret.
import { creerRelais } from './relais.mjs'
const code = Deno.env.get('RELAIS_CODE')
if (!code) throw new Error('RELAIS_CODE manquant')
Deno.serve(creerRelais({ code }))
