import db, { pool, rowNetwork } from './schema.js';

/**
 * Retrieve the last successfully processed ledger for a given contract.
 * Returns 0 when no cursor has been persisted (first run).
 */
export async function getEventCursor(contractId: string): Promise<number> {
  const row = await db.getOne<{ last_ledger: string | number }>(
    'SELECT last_ledger FROM event_cursor WHERE contract_id = $1',
    [contractId],
  );
  return row ? Number(row.last_ledger) : 0;
}

/**
 * Persist the latest processed ledger for a given contract.
 *
 * PostgreSQL path: atomic UPSERT (safe under concurrent restarts).
 * In-memory path: check-then-set (single-process, no concurrency risk).
 */
export async function setEventCursor(contractId: string, ledger: number): Promise<void> {
  if (pool) {
    // Puente hasta el corte 1C: un cursor anterior a la red por fila (NULL)
    // chocaría con la PK vieja `(contract_id)`. El ID de un contrato depende
    // de la red, así que el proceso que lo escucha es de esa red y lo adopta.
    await db.execute(
      'UPDATE event_cursor SET network = $2 WHERE contract_id = $1 AND network IS NULL',
      [contractId, rowNetwork()],
    );
    await db.execute(
      // La red va explícita y en la llave: con RLS, un conflicto con la fila
      // de otra red no se puede ver ni actualizar (plan de testnet, 1C).
      `INSERT INTO event_cursor (network, contract_id, last_ledger, updated_at)
       VALUES ($3, $1, $2, NOW())
       ON CONFLICT (network, contract_id) DO UPDATE
         SET last_ledger = EXCLUDED.last_ledger,
             updated_at  = NOW()`,
      [contractId, ledger, rowNetwork()],
    );
    return;
  }

  // In-memory fallback: check then insert-or-update
  const existing = await db.getOne(
    'SELECT contract_id FROM event_cursor WHERE contract_id = $1',
    [contractId],
  );

  if (existing) {
    await db.execute(
      'UPDATE event_cursor SET last_ledger = $2, updated_at = NOW() WHERE contract_id = $1',
      [contractId, ledger],
    );
  } else {
    await db.execute(
      'INSERT INTO event_cursor (contract_id, last_ledger) VALUES ($1, $2)',
      [contractId, ledger],
    );
  }
}

// ── B4: cobertura del listener ────────────────────────────────────────────
//
// Un tramo de `escrow_coverage` dice que el listener leyo completos los
// ledgers `from_ledger + 1 .. to_ledger` de ese contrato. Fuera de los tramos
// no estabamos escuchando, asi que la ausencia de eventos no prueba nada.

export type CoverageNetwork = 'public' | 'testnet';

interface CoverageRow { id: string | number; from_ledger: number | string; to_ledger: number | string }

async function insertCoverage(
  network: CoverageNetwork, contractId: string, from: number, to: number, openedBy: string,
): Promise<void> {
  try {
    await db.execute(
      `INSERT INTO escrow_coverage (network, contract_id, from_ledger, to_ledger, opened_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [network, contractId, from, to, openedBy],
    );
  } catch (err) {
    // Otra tarea abrio el mismo tramo a la vez: ya existe, no es un error.
    if ((err as { code?: string })?.code !== '23505') throw err;
  }
}

async function latestCoverage(network: CoverageNetwork, contractId: string): Promise<CoverageRow | null> {
  return db.getOne<CoverageRow>(
    `SELECT id, from_ledger, to_ledger FROM escrow_coverage
      WHERE network = $1 AND contract_id = $2
      ORDER BY from_ledger DESC LIMIT 1`,
    [network, contractId],
  );
}

/** Abre un tramo nuevo desde `fromLedger` (primer arranque o despues de un hueco). */
export async function openEscrowCoverage(
  network: CoverageNetwork,
  contractId: string,
  fromLedger: number,
  openedBy: 'bootstrap' | 'resume' | 'gap',
): Promise<void> {
  const last = await latestCoverage(network, contractId);
  // Un tramo que ya empieza ahi (reintento) no se duplica.
  if (last && Number(last.from_ledger) === fromLedger) return;
  await insertCoverage(network, contractId, fromLedger, fromLedger, openedBy);
}

/**
 * Alarga el ultimo tramo hasta `toLedger` (el cursor recien guardado). Si no
 * hay tramo (cursor anterior a B4), abre uno desde `resumeFrom`: lo anterior
 * no se guardo en `escrow_events`, asi que no cuenta como cubierto.
 */
export async function extendEscrowCoverage(
  network: CoverageNetwork,
  contractId: string,
  toLedger: number,
  resumeFrom: number,
): Promise<void> {
  const last = await latestCoverage(network, contractId);
  if (!last) {
    const from = resumeFrom > 0 ? Math.min(resumeFrom, toLedger) : toLedger;
    await insertCoverage(network, contractId, from, toLedger, resumeFrom > 0 ? 'resume' : 'bootstrap');
    return;
  }
  if (toLedger <= Number(last.to_ledger)) return;
  // La condicion va en el SQL: con dos tareas a la vez, la mas atrasada no
  // regresa el tramo.
  await db.execute(
    'UPDATE escrow_coverage SET to_ledger = $2, updated_at = NOW() WHERE id = $1 AND to_ledger < $2',
    [last.id, toLedger],
  );
}
