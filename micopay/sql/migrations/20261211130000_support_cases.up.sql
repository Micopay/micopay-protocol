-- A10 · Registro de soporte de los casos de la consola (Micopay/micopay-admin#11).
--
-- Los casos NO se guardan al detectarse: B5 los deriva al consultarlos desde
-- sus fuentes (discrepancias, disputas, reclamos y constancias de efectivo).
-- Esta tabla solo guarda lo que agrega soporte: quién tomó el caso, si se
-- cerró, con qué motivo y con qué nota. Sin fila, el caso está «sin tomar».
--
-- Nada aquí escribe en `trades` ni en las fuentes: tomar o cerrar un caso
-- nunca cambia la operación, su estado ni los fondos. La referencia a la
-- operación es solo eso, una referencia, y lleva su red: `(trade_id, network)`
-- apunta a `trades(id, network)`, como las demás hijas de trades después del
-- corte 1C, así que un caso nunca dice una red distinta a la de su operación.
-- Una operación sin red acreditada (`unverified`) no genera casos.
--
-- Solo la consola la lee y la escribe (migración 20261211140000).

CREATE TABLE IF NOT EXISTS support_cases (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                TEXT NOT NULL
                        CHECK (kind IN ('discrepancy', 'dispute', 'claim', 'cash_report')),
  -- La fila de la fuente: la operación para discrepancy, claim y cash_report;
  -- la disputa para dispute. El id público del caso es `<kind>:<source_id>`.
  source_id           TEXT NOT NULL CHECK (btrim(source_id) <> ''),
  trade_id            UUID NOT NULL,
  -- Copiada de la operación al tomar el caso.
  network             micopay_network NOT NULL CHECK (network IN ('public', 'testnet')),
  status              TEXT NOT NULL CHECK (status IN ('in_progress', 'closed')),
  assignee_staff_id   UUID REFERENCES staff_members(id),
  taken_at            TIMESTAMPTZ,
  closed_by_staff_id  UUID REFERENCES staff_members(id),
  closed_at           TIMESTAMPTZ,
  close_reason        TEXT
                        CHECK (close_reason IN ('resolved_with_person', 'resolved_on_chain', 'not_applicable')),
  close_note          TEXT CHECK (char_length(close_note) BETWEEN 1 AND 2000),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT support_cases_trade_network_fkey
    FOREIGN KEY (trade_id, network) REFERENCES trades (id, network),
  -- Un caso, una fila: si dos operadores lo toman a la vez, queda uno solo.
  CONSTRAINT support_cases_source_key UNIQUE (kind, source_id),
  -- En atención = alguien lo tomó.
  CONSTRAINT support_cases_in_progress_has_assignee
    CHECK (status <> 'in_progress' OR (assignee_staff_id IS NOT NULL AND taken_at IS NOT NULL)),
  -- Cerrado = quién, cuándo, motivo y nota, los cuatro.
  CONSTRAINT support_cases_closed_is_complete
    CHECK (status <> 'closed' OR (
      closed_by_staff_id IS NOT NULL AND closed_at IS NOT NULL
      AND close_reason IS NOT NULL AND close_note IS NOT NULL
    )),
  -- Y un caso que no está cerrado no lleva ninguno de ellos, ni a medias.
  CONSTRAINT support_cases_open_has_no_close
    CHECK (status = 'closed' OR (
      closed_by_staff_id IS NULL AND closed_at IS NULL
      AND close_reason IS NULL AND close_note IS NULL
    ))
);

-- B5 cruza los casos derivados con esta tabla por (kind, source_id): lo cubre
-- el índice del UNIQUE. Estos dos sirven a las listas por red y por operador.
CREATE INDEX IF NOT EXISTS support_cases_network_status_idx
  ON support_cases (network, status);
CREATE INDEX IF NOT EXISTS support_cases_trade_idx
  ON support_cases (trade_id);

COMMENT ON TABLE support_cases IS
  'Registro de soporte de los casos de la consola. Solo soporte: nunca cambia trades ni sus fuentes. Sin fila = caso sin tomar.';
