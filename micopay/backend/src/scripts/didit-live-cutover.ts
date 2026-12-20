/**
 * C0: paso de datos del cambio a Didit live. Ver diditLiveCutover.service.ts.
 *
 * Por omisión SOLO LEE: imprime a quién pausaría y a quién le limpiaría la
 * caché de nivel. Escribe únicamente con `--apply`.
 *
 * Corre solo con el backend ya en live (DIDIT_ENVIRONMENT=live), después del
 * snapshot de RDS. Uso, dentro de la tarea de ECS (la imagen solo trae dist/):
 *   node dist/scripts/didit-live-cutover.js
 *   CUTOVER_ACTOR=<quien-lo-corre> node dist/scripts/didit-live-cutover.js --apply
 * En local: npx tsx src/scripts/didit-live-cutover.ts
 *
 * No imprime datos personales: solo id, usuario y lo que cambia.
 */
import { applyDiditLiveCutover, planDiditLiveCutover } from '../services/diditLiveCutover.service.js';

async function main() {
  const apply = process.argv.includes('--apply');
  if (!apply) {
    const plan = await planDiditLiveCutover();
    console.log(JSON.stringify({ mode: 'dry_run', count: plan.length, plan }, null, 2));
    return;
  }
  const actor = process.env.CUTOVER_ACTOR ?? '';
  const results = await applyDiditLiveCutover(actor);
  console.log(JSON.stringify({ mode: 'apply', count: results.length, results }, null, 2));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
