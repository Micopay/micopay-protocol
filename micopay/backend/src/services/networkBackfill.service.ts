/**
 * Plan de testnet 1B: etiqueta con su red el histórico que quedó en NULL.
 *
 * Evidencia que se usa, en este orden:
 *   - `trades`: el contrato del escrow y la fecha (inventario B3). Un contrato
 *     de mainnet creado después del corte es 'public'; uno de testnet (o sin
 *     contrato, el legado) creado antes es 'testnet'. Lo demás, 'unverified'.
 *   - Tablas hijas: la red de su operación.
 *   - Lo que no cuelga de una operación: la red que tenía el backend cuando se
 *     escribió. Antes de `cutoverStart` era testnet y después de `cutoverEnd`
 *     mainnet; lo que cae entre las dos marcas no se adivina.
 *   - Tablas de solo inserción: una fila en `record_network_attribution`, sin
 *     tocar el registro. Los eventos de la persona (borrado de cuenta, cambio
 *     de KYC) son 'global'.
 *
 * Todo corre en una transacción. Sin `apply` se deshace al final: es el
 * ensayo, con el mismo código y el mismo reporte. Solo toca filas en NULL, así
 * que repetirlo no cambia nada.
 */
import type pg from 'pg';

export interface BackfillConfig {
  publicContracts: string[];
  testnetContracts: string[];
  /** Desde aquí el backend pudo estar en cualquiera de las dos redes. */
  cutoverStart: Date;
  /** Desde aquí el backend ya era mainnet. */
  cutoverEnd: Date;
  /** Desde aquí el backend usa Didit live. */
  diditLiveSince: Date;
  classifiedBy?: string;
}

export interface BackfillReport {
  applied: boolean;
  updated: Record<string, number>;
  byNetwork: Record<string, Record<string, number>>;
  attributions: Record<string, number>;
  unresolved: Array<{ table: string; id: string; reason: string }>;
  childMismatches: Record<string, number>;
  kycVerifications: number;
  agentNetworks: { public: number; testnet: number };
  filings: { source: number; copied: number; fingerprintsMatch: boolean };
}

/** Hijas de `trades`: heredan la red de su operación. */
export const TRADE_CHILDREN = [
  'audit_log', 'kyc_volume_reservations', 'secret_access_log',
  'trade_cash_handoffs', 'trade_cash_claims', 'trade_claim_tokens',
  'trade_messages', 'trade_disputes',
];

/** Sin operación: se etiquetan por la hora en que se escribieron. */
const BY_TIME: Array<{ table: string; at: string; id: string }> = [
  { table: 'processed_tx', at: 'processed_at', id: 'tx_hash' },
  { table: 'offline_mutations', at: 'queued_at', id: 'id' },
  { table: 'sign_requests', at: 'created_at', id: 'id' },
  { table: 'ramp_orders', at: 'created_at', id: 'order_id' },
  { table: 'ramp_quotes', at: 'created_at', id: 'quote_id' },
];

/** Eventos de la persona, no de una red. */
const GLOBAL_ACTIONS = ['account.deleted', 'kyc.didit_live_cutover'];

/** Dónde dice cada tabla de solo inserción a qué operación pertenece el evento. */
const EVENT_TRADE_REF: Record<string, string> = {
  platform_risk_events: `COALESCE(e.details->>'trade_id', CASE WHEN e.entity_type = 'trade' THEN e.entity_id END)`,
  compliance_alerts: `e.details->>'trade_id'`,
};


function monthKey(d: Date): string {
  return d.toISOString().slice(0, 7);
}

export async function runNetworkBackfill(
  client: pg.ClientBase,
  cfg: BackfillConfig,
  apply: boolean,
): Promise<BackfillReport> {
  const by = cfg.classifiedBy ?? 'network-backfill-1b';
  const start = cfg.cutoverStart.toISOString();
  const end = cfg.cutoverEnd.toISOString();
  const report: BackfillReport = {
    applied: false,
    updated: {},
    byNetwork: {},
    attributions: {},
    unresolved: [],
    childMismatches: {},
    kycVerifications: 0,
    agentNetworks: { public: 0, testnet: 0 },
    filings: { source: 0, copied: 0, fingerprintsMatch: true },
  };

  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL lock_timeout = '5s'`);

    // 1. Operaciones.
    const t = await client.query(
      `UPDATE trades SET network = CASE
         WHEN escrow_contract_id = ANY($1::text[]) AND created_at >= $3 THEN 'public'
         WHEN (escrow_contract_id = ANY($2::text[]) OR escrow_contract_id IS NULL)
              AND created_at < $4 THEN 'testnet'
         ELSE 'unverified' END
       WHERE network IS NULL`,
      [cfg.publicContracts, cfg.testnetContracts, end, start],
    );
    report.updated.trades = t.rowCount ?? 0;
    const unv = await client.query<{ id: string }>(`SELECT id::text FROM trades WHERE network = 'unverified'`);
    for (const r of unv.rows) report.unresolved.push({ table: 'trades', id: r.id, reason: 'contrato o fecha fuera de la regla' });

    // 2. Hijas.
    for (const child of TRADE_CHILDREN) {
      const r = await client.query(
        `UPDATE ${child} c SET network = t.network
           FROM trades t
          WHERE c.network IS NULL AND c.trade_id::text = t.id::text`,
      );
      report.updated[child] = r.rowCount ?? 0;
      const orphan = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${child} WHERE network IS NULL`,
      );
      if (orphan.rows[0].n > 0) {
        report.unresolved.push({ table: child, id: `${orphan.rows[0].n} filas`, reason: 'sin operación' });
      }
      const mm = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${child} c JOIN trades t ON t.id::text = c.trade_id::text
          WHERE c.network IS DISTINCT FROM t.network`,
      );
      report.childMismatches[child] = mm.rows[0].n;
    }

    // 3. Por hora de escritura.
    for (const { table, at, id } of BY_TIME) {
      const r = await client.query(
        `UPDATE ${table} SET network = CASE
           WHEN ${at} < $1 THEN 'testnet' WHEN ${at} >= $2 THEN 'public' END
         WHERE network IS NULL AND (${at} < $1 OR ${at} >= $2)`,
        [start, end],
      );
      report.updated[table] = r.rowCount ?? 0;
      const left = await client.query<{ id: string }>(
        `SELECT ${id}::text AS id FROM ${table} WHERE network IS NULL`,
      );
      for (const row of left.rows) report.unresolved.push({ table, id: row.id, reason: 'escrito durante el corte' });
    }

    // `offline_mutations_audit` conserva la red de su mutación.
    const oma = await client.query(
      `UPDATE offline_mutations_audit a SET network = m.network
         FROM offline_mutations m
        WHERE a.network IS NULL AND a.mutation_id = m.id AND m.network IS NOT NULL`,
    );
    report.updated.offline_mutations_audit = oma.rowCount ?? 0;
    const omaLeft = await client.query<{ id: string }>(
      `SELECT id::text FROM offline_mutations_audit WHERE network IS NULL`,
    );
    for (const r of omaLeft.rows) report.unresolved.push({ table: 'offline_mutations_audit', id: r.id, reason: 'su mutación no tiene red' });

    // 4. Volumen mensual: el mes del corte mezcla las dos redes y se
    //    reconstruye aparte; los otros meses son de una sola.
    const cut = monthKey(cfg.cutoverStart);
    const umv = await client.query(
      `UPDATE user_monthly_volume SET network = CASE
         WHEN month_key < $1 THEN 'testnet' WHEN month_key > $1 THEN 'public' END
       WHERE network IS NULL AND month_key <> $1`,
      [cut],
    );
    report.updated.user_monthly_volume = umv.rowCount ?? 0;
    const umvLeft = await client.query<{ id: string }>(
      `SELECT user_id::text || ':' || month_key AS id FROM user_monthly_volume WHERE network IS NULL`,
    );
    for (const r of umvLeft.rows) {
      report.unresolved.push({ table: 'user_monthly_volume', id: r.id, reason: `mes del corte (${cut}): reconstruir` });
    }

    // 5. Solo inserción: atribución lateral. El evento de una operación toma
    //    su red; el de la persona es global; el resto, por la hora.
    const attribute = async (table: string, sql: string, params: unknown[]) => {
      const r = await client.query(
        `INSERT INTO record_network_attribution (record_table, record_id, scope, evidence, classified_by)
         ${sql}
         ON CONFLICT (record_table, record_id) WHERE supersedes IS NULL DO NOTHING`,
        params,
      );
      report.attributions[table] = (report.attributions[table] ?? 0) + (r.rowCount ?? 0);
    };
    // Si el evento es de una operación sin verificar, no se clasifica por hora.
    for (const [table, tradeRef] of Object.entries(EVENT_TRADE_REF)) {
      await attribute(
        table,
        `SELECT $2::text, e.id::text, t.network,
                jsonb_build_object('rule', 'trade', 'trade_id', t.id), $1
           FROM ${table} e
           JOIN trades t ON t.id::text = ${tradeRef}
          WHERE t.network IN ('public', 'testnet')`,
        [by, table],
      );
    }
    await attribute(
      'platform_risk_events',
      `SELECT 'platform_risk_events', e.id::text, 'global',
              jsonb_build_object('rule', 'person_event', 'action', e.action), $1
         FROM platform_risk_events e
        WHERE e.action = ANY($2::text[])`,
      [by, GLOBAL_ACTIONS],
    );
    for (const [table, tradeRef] of Object.entries(EVENT_TRADE_REF)) {
      await attribute(
        table,
        `SELECT $3::text, e.id::text,
                CASE WHEN e.created_at < $1 THEN 'testnet' ELSE 'public' END,
                jsonb_build_object('rule', 'backend_network_at_time', 'created_at', e.created_at), $4
           FROM ${table} e
          WHERE (e.created_at < $1 OR e.created_at >= $2)
            AND NOT EXISTS (SELECT 1 FROM trades t
                             WHERE t.id::text = ${tradeRef} AND t.network = 'unverified')`,
        [start, end, table, by],
      );
      const left = await client.query<{ id: string }>(
        `SELECT e.id::text AS id FROM ${table} e
          WHERE NOT EXISTS (SELECT 1 FROM record_network_attribution a
                             WHERE a.record_table = $1 AND a.record_id = e.id::text)`,
        [table],
      );
      for (const r of left.rows) report.unresolved.push({ table, id: r.id, reason: 'sin atribución' });
    }

    // 6. Informes: copia con la red física. El periodo decide; uno que cruza
    //    el corte no se adivina.
    const src = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM compliance_filings`);
    report.filings.source = src.rows[0].n;
    const cf = await client.query(
      `INSERT INTO compliance_filings_net
         (id, network, period_start, period_end, filing_type, report_data, is_zero_report, created_at)
       SELECT id, CASE WHEN period_end <= $1 THEN 'testnet' ELSE 'public' END,
              period_start, period_end, filing_type, report_data, is_zero_report, created_at
         FROM compliance_filings
        WHERE (period_end <= $1 OR period_start >= $2)
       ON CONFLICT (id) DO NOTHING`,
      [start, end],
    );
    report.filings.copied = cf.rowCount ?? 0;
    const fp = await client.query<{ a: string | null; b: string | null }>(
      `SELECT
         (SELECT md5(string_agg(md5(row(id, period_start, period_end, filing_type, report_data, is_zero_report, created_at)::text), '' ORDER BY id))
            FROM compliance_filings f WHERE EXISTS (SELECT 1 FROM compliance_filings_net n WHERE n.id = f.id)) AS a,
         (SELECT md5(string_agg(md5(row(id, period_start, period_end, filing_type, report_data, is_zero_report, created_at)::text), '' ORDER BY id))
            FROM compliance_filings_net) AS b`,
    );
    report.filings.fingerprintsMatch = fp.rows[0].a === fp.rows[0].b;
    const cfLeft = await client.query<{ id: string }>(
      `SELECT id::text FROM compliance_filings f
        WHERE NOT EXISTS (SELECT 1 FROM compliance_filings_net n WHERE n.id = f.id)`,
    );
    for (const r of cfLeft.rows) report.unresolved.push({ table: 'compliance_filings', id: r.id, reason: 'periodo cruza el corte' });

    // 7. KYC por evidencia de sesión, con el entorno de Didit que la emitió.
    //    Una sesión live anterior al encendido de live es ambigua: review.
    //    La vigencia no se decide aquí (expires_at queda NULL). Idempotente:
    //    una sesión que cambió de estado se actualiza.
    const kyc = await client.query(
      `INSERT INTO kyc_verifications
         (user_id, provider, environment, level, status, provider_session_id,
          verified_at, created_at, updated_at)
       SELECT s.user_id, 'didit', s.environment, s.requested_level,
              CASE WHEN s.environment = 'live' AND s.created_at < $1 THEN 'review' ELSE s.status END,
              s.session_id, s.approved_at, s.created_at, s.updated_at
         FROM kyc_didit_sessions s
        WHERE s.status IN ('pending', 'approved', 'rejected')
       ON CONFLICT (provider, environment, provider_session_id) DO UPDATE
         SET status = EXCLUDED.status, level = EXCLUDED.level,
             verified_at = EXCLUDED.verified_at, updated_at = EXCLUDED.updated_at`,
      [cfg.diditLiveSince.toISOString()],
    );
    report.kycVerifications = kyc.rowCount ?? 0;

    // 8. Agentes por red. El público queda en pausa hasta KYC live y el
    //    veredicto B6: nadie se activa por su historial de demos. Quien operó
    //    como agente en testnet sigue activo ahí.
    const anPublic = await client.query(
      `INSERT INTO agent_networks (user_id, network, status, availability)
       SELECT id, 'public', 'paused', COALESCE(availability, 'online')
         FROM users WHERE provider_status = 'active'
       ON CONFLICT (user_id, network) DO NOTHING`,
    );
    report.agentNetworks.public = anPublic.rowCount ?? 0;
    const anTestnet = await client.query(
      `INSERT INTO agent_networks (user_id, network, status, availability, activated_at)
       SELECT u.id, 'testnet', 'active', COALESCE(u.availability, 'online'), NOW()
         FROM users u
        WHERE EXISTS (SELECT 1 FROM trades t WHERE t.provider_id = u.id AND t.network = 'testnet')
       ON CONFLICT (user_id, network) DO NOTHING`,
    );
    report.agentNetworks.testnet = anTestnet.rowCount ?? 0;

    // 9. Cómo quedó cada tabla.
    for (const table of ['trades', ...TRADE_CHILDREN, ...BY_TIME.map((b) => b.table), 'user_monthly_volume']) {
      const r = await client.query<{ network: string | null; n: number }>(
        `SELECT network, count(*)::int AS n FROM ${table} GROUP BY 1`,
      );
      report.byNetwork[table] = Object.fromEntries(r.rows.map((x) => [x.network ?? 'NULL', x.n]));
    }

    if (apply) {
      await client.query('COMMIT');
      report.applied = true;
    } else {
      await client.query('ROLLBACK');
    }
    return report;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}
