/**
 * A3 · staff_members: operadores de la consola, con su evento de actividad.
 *
 * Lo que fija este archivo (Micopay/micopay-admin#4):
 * - La migración sube y baja limpia.
 * - Cada alta y cada baja deja su evento en platform_risk_events, en la misma
 *   transacción: si el evento no se puede escribir, el cambio tampoco queda.
 * - Dar de baja deja al operador `disabled`, no lo borra; y la base rechaza
 *   el DELETE aunque alguien lo intente a mano.
 * - El script es la puerta real: se prueba corriéndolo como proceso.
 * - Alta solo con el correo: el operador queda pendiente (`subject` NULL) y
 *   el script toma el emisor de CF_ACCESS_TEAM_DOMAIN. El vínculo en el primer
 *   acceso se prueba en adminConsoleAuth.test.ts.
 *
 * Corre contra PostgreSQL REAL a propósito, como A1: el store en memoria no
 * tiene transacciones, ni CHECK, ni triggers. Sin PostgreSQL falla en vez de
 * pasar en falso.
 *
 *   DATABASE_URL=postgres://... npm run test:staff-members
 */
import { strictEqual, ok, rejects, deepStrictEqual } from "assert";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import db, { pool } from "../db/schema.js";
import {
  addStaffMember,
  disableStaffMember,
  STAFF_ADDED,
  STAFF_DISABLED,
} from "../services/staff.service.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const BACKEND = resolve(HERE, "../..");
const MIGRATIONS = resolve(HERE, "../../../sql/migrations");
const MIGRATION = "20261205120000_staff_members";
// Migraciones posteriores con llaves foráneas a staff_members. Como en un
// rollback real, se bajan antes que A3 y se vuelven a subir después; si se
// agrega otra que referencie staff_members, va aquí (o el down de A3 falla).
const DEPENDENT_MIGRATIONS = [
  "20261211130000_support_cases",
  "20261211140000_console_writer",
  "20261212130000_staff_link_by_email",
];
const LINK_MIGRATION = "20261212130000_staff_link_by_email";
const ISSUER = "https://micopay.cloudflareaccess.com";
// Los eventos son de solo inserción y no se pueden limpiar: cada corrida usa
// correos y subjects propios para no confundirse con corridas anteriores.
const RUN = Date.now().toString(36);

function person(tag: string) {
  return {
    issuer: ISSUER,
    subject: `sub-${tag}-${RUN}`,
    name: `Operador ${tag}`,
    email: `${tag}.${RUN}@micopay.com.mx`,
    requestedBy: "Eric (test A3)",
  };
}

async function events(entityId: string) {
  return db.getMany<{ action: string; actor_user_id: string | null; details: any }>(
    `SELECT action, actor_user_id, details FROM platform_risk_events
      WHERE entity_type = 'staff_member' AND entity_id = $1
      ORDER BY created_at, action`,
    [entityId],
  );
}

async function staffCount(email: string): Promise<number> {
  const r = await db.getOne<{ n: string }>(
    "SELECT COUNT(*)::text AS n FROM staff_members WHERE lower(email) = lower($1)",
    [email],
  );
  return Number(r?.n ?? 0);
}

async function eventCountForEmail(email: string): Promise<number> {
  const r = await db.getOne<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM platform_risk_events
      WHERE entity_type = 'staff_member' AND details->>'email' = $1`,
    [email.toLowerCase()],
  );
  return Number(r?.n ?? 0);
}

async function tableExists(): Promise<boolean> {
  const r = await db.getOne<{ t: string | null }>("SELECT to_regclass('staff_members')::text AS t");
  return r?.t === "staff_members";
}

async function testMigracionBajaYSube() {
  const sql = (dir: "up" | "down", name = MIGRATION) =>
    readFileSync(resolve(MIGRATIONS, `${name}.${dir}.sql`), "utf-8");

  // Todo dentro de una transacción que se revierte al final: en PostgreSQL el
  // DDL es transaccional, así que la prueba no borra operadores reales si
  // alguien la corre contra su base de desarrollo.
  const client = await pool!.connect();
  const one = async (text: string) => (await client.query(text)).rows[0] ?? null;
  const exists = async () =>
    (await one("SELECT to_regclass('staff_members')::text AS t"))?.t === "staff_members";
  try {
    await client.query("BEGIN");
    for (const dep of [...DEPENDENT_MIGRATIONS].reverse()) await client.query(sql("down", dep));
    await client.query(sql("down"));
    strictEqual(await exists(), false, "down borra la tabla");
    strictEqual(
      await one("SELECT 1 FROM pg_proc WHERE proname = 'prevent_staff_member_delete'"),
      null,
      "down borra también la función del trigger",
    );

    await client.query(sql("up"));
    ok(await exists(), "up crea la tabla");
    await client.query(sql("up"));
    ok(await exists(), "up se puede volver a aplicar sin error");
    for (const dep of DEPENDENT_MIGRATIONS) await client.query(sql("up", dep));
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  ok(await tableExists(), "la tabla real sigue ahí después de la prueba");
  console.log("  ✓ la migración baja limpia y vuelve a subir");
}

async function testAltaPorCorreoQuedaPendiente() {
  const { subject: _sinSubject, ...p } = person("pendiente");
  const m = await addStaffMember(p);
  strictEqual(m.subject, null, "sin subject: pendiente de su primer acceso");
  strictEqual(m.status, "active", "pero activo, para poder vincularse");
  const ev = await events(m.id);
  strictEqual(ev.length, 1, "el alta deja su evento");
  strictEqual(ev[0].details.subject, null, "y el evento dice que está pendiente");

  // Varios pendientes a la vez: UNIQUE (issuer, subject) no choca con NULL.
  const otro = await addStaffMember({ ...person("pendiente2"), subject: null });
  strictEqual(otro.subject, null);
  // El correo sigue siendo único, pendiente o no.
  await rejects(addStaffMember({ ...p, name: "Otro" }), (e: any) => e?.code === "STAFF_ALREADY_EXISTS");
  console.log("  ✓ alta solo con el correo: queda activo y pendiente, con su evento; el correo sigue siendo único");
}

async function testReversoDelVinculoConPendientes() {
  const sql = (dir: "up" | "down") => readFileSync(resolve(MIGRATIONS, `${LINK_MIGRATION}.${dir}.sql`), "utf-8");
  const client = await pool!.connect();
  try {
    await client.query("BEGIN");
    const { subject: _s, ...p } = person("reverso");
    const id = (await client.query(
      `INSERT INTO staff_members (issuer, name, email) VALUES ($1, $2, $3) RETURNING id`,
      [p.issuer, p.name, p.email],
    )).rows[0].id;
    await client.query(sql("down"));
    const row = (await client.query("SELECT subject FROM staff_members WHERE id = $1", [id])).rows[0];
    strictEqual(row.subject, `pendiente-sin-vincular:${id}`, "el pendiente recibe un subject de relleno, no se borra");
    const nullable = (await client.query(
      `SELECT is_nullable FROM information_schema.columns WHERE table_name = 'staff_members' AND column_name = 'subject'`,
    )).rows[0].is_nullable;
    strictEqual(nullable, "NO", "y subject vuelve a ser NOT NULL");
    await client.query(sql("up"));
    await client.query(sql("up"));
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  console.log("  ✓ el reverso del alta por correo no borra pendientes y la migración se puede reaplicar");
}

async function testAltaDejaOperadorActivoYSuEvento() {
  const p = person("alta");
  const m = await addStaffMember({ ...p, email: p.email.toUpperCase() });
  strictEqual(m.status, "active", "nace activo");
  strictEqual(m.disabled_at, null, "sin fecha de baja");
  strictEqual(m.email, p.email, "el correo se guarda en minúsculas");
  strictEqual(m.issuer, ISSUER);
  strictEqual(m.subject, p.subject);

  const ev = await events(m.id);
  strictEqual(ev.length, 1, "un solo evento");
  strictEqual(ev[0].action, STAFF_ADDED);
  strictEqual(ev[0].actor_user_id, null, "el operador no es usuario de la app");
  strictEqual(ev[0].details.requestedBy, p.requestedBy, "el evento dice quién lo pidió");
  strictEqual(ev[0].details.via, "script");
  strictEqual(ev[0].details.email, p.email);
  console.log("  ✓ el alta crea un operador activo y deja su evento staff.added");
}

async function testAltaRepetidaSeRechazaSinEvento() {
  const p = person("dup");
  await addStaffMember(p);

  const intentos = [
    { ...p, name: "Otro nombre" }, // misma identidad (issuer, subject)
    { ...p, subject: `otro-${RUN}`, email: p.email.toUpperCase() }, // mismo correo
  ];
  for (const intento of intentos) {
    await rejects(addStaffMember(intento), (e: any) => e?.code === "STAFF_ALREADY_EXISTS");
  }
  strictEqual(await staffCount(p.email), 1, "sigue habiendo un solo registro");
  strictEqual(await eventCountForEmail(p.email), 1, "solo el evento del alta original");
  console.log("  ✓ un alta repetida (misma identidad o mismo correo) se rechaza sin dejar evento");
}

async function testDatosInvalidosNoEscribenNada() {
  const p = person("invalido");
  const casos = [
    { ...p, issuer: "http://micopay.cloudflareaccess.com" },
    { ...p, issuer: "no es url" },
    { ...p, email: "sin-arroba" },
    { ...p, name: "   " },
    { ...p, subject: "" },
    { ...p, requestedBy: "" },
  ];
  for (const c of casos) {
    await rejects(addStaffMember(c), (e: any) => e?.code === "STAFF_INVALID_INPUT");
  }
  strictEqual(await staffCount(p.email), 0, "no se creó nada");
  console.log("  ✓ datos inválidos (issuer sin https, correo, vacíos) no escriben nada");
}

async function testBajaDejaDisabledNoBorrado() {
  const p = person("baja");
  const alta = await addStaffMember(p);
  const baja = await disableStaffMember({ email: p.email, requestedBy: "Eric (test A3)" });

  strictEqual(baja.id, alta.id, "es el mismo registro");
  strictEqual(baja.status, "disabled");
  ok(baja.disabled_at, "tiene fecha de baja");
  const row = await db.getOne<{ status: string; name: string }>(
    "SELECT status, name FROM staff_members WHERE id = $1",
    [alta.id],
  );
  ok(row, "la fila sigue existiendo");
  strictEqual(row!.status, "disabled");
  strictEqual(row!.name, p.name, "los datos se conservan");

  const ev = await events(alta.id);
  deepStrictEqual(ev.map((e) => e.action).sort(), [STAFF_ADDED, STAFF_DISABLED].sort());
  const evBaja = ev.find((e) => e.action === STAFF_DISABLED)!;
  strictEqual(evBaja.details.status, "disabled");
  strictEqual(evBaja.details.requestedBy, "Eric (test A3)");
  console.log("  ✓ la baja deja al operador disabled (no lo borra) y deja su evento staff.disabled");
}

async function testBajaRepetidaODesconocidaNoDejaEvento() {
  const p = person("baja2");
  const alta = await addStaffMember(p);
  await disableStaffMember({ email: p.email, requestedBy: "x" });

  await rejects(
    disableStaffMember({ email: p.email, requestedBy: "x" }),
    (e: any) => e?.code === "STAFF_ALREADY_DISABLED",
  );
  strictEqual((await events(alta.id)).length, 2, "la segunda baja no agrega evento");

  await rejects(
    disableStaffMember({ email: `nadie.${RUN}@micopay.com.mx`, requestedBy: "x" }),
    (e: any) => e?.code === "STAFF_NOT_FOUND",
  );
  console.log("  ✓ dar de baja dos veces o a alguien que no existe no deja evento");
}

async function testLaBaseRechazaBorrarYEstadosInvalidos() {
  const p = person("base");
  const m = await addStaffMember(p);

  await rejects(
    db.execute("DELETE FROM staff_members WHERE id = $1", [m.id]),
    /no se borran/,
  );
  ok(await db.getOne("SELECT 1 FROM staff_members WHERE id = $1", [m.id]), "sigue ahí");

  await rejects(
    db.execute("UPDATE staff_members SET status = 'suspended' WHERE id = $1", [m.id]),
    (e: any) => e?.code === "23514",
    "solo active o disabled",
  );
  await rejects(
    db.execute("UPDATE staff_members SET status = 'disabled' WHERE id = $1", [m.id]),
    (e: any) => e?.code === "23514",
    "disabled sin fecha de baja no se acepta",
  );
  console.log("  ✓ la base rechaza el DELETE, estados fuera de active/disabled y bajas sin fecha");
}

async function conEventosRotos(fn: () => Promise<void>) {
  await db.execute(`
    CREATE OR REPLACE FUNCTION a3_fail_event() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'evento falla a propósito'; END $$ LANGUAGE plpgsql`);
  await db.execute(`
    CREATE TRIGGER a3_fail_event BEFORE INSERT ON platform_risk_events
    FOR EACH ROW WHEN (NEW.entity_type = 'staff_member')
    EXECUTE FUNCTION a3_fail_event()`);
  try {
    await fn();
  } finally {
    await db.execute("DROP TRIGGER IF EXISTS a3_fail_event ON platform_risk_events");
    await db.execute("DROP FUNCTION IF EXISTS a3_fail_event()");
  }
}

async function testSinEventoNoHayCambio() {
  const nuevo = person("atomico-alta");
  const existente = person("atomico-baja");
  await addStaffMember(existente);

  await conEventosRotos(async () => {
    await rejects(addStaffMember(nuevo), /evento falla a propósito/);
    await rejects(
      disableStaffMember({ email: existente.email, requestedBy: "x" }),
      /evento falla a propósito/,
    );
  });

  strictEqual(await staffCount(nuevo.email), 0, "el alta sin evento no quedó");
  const row = await db.getOne<{ status: string }>(
    "SELECT status FROM staff_members WHERE email = $1",
    [existente.email],
  );
  strictEqual(row?.status, "active", "la baja sin evento no quedó");
  console.log("  ✓ si el evento no se puede guardar, el alta y la baja tampoco");
}

function runScript(args: string[], env: Record<string, string | undefined> = process.env) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "src/scripts/staff-members.ts", ...args],
    { cwd: BACKEND, env: env as NodeJS.ProcessEnv, encoding: "utf-8" },
  );
}

async function testElScriptDaDeAltaYDeBajaConEvento() {
  const p = person("script");
  const alta = runScript([
    "add",
    "--issuer", p.issuer,
    "--subject", p.subject,
    "--name", p.name,
    "--email", p.email,
    "--by", "Eric",
  ]);
  strictEqual(alta.status, 0, `el alta termina bien: ${alta.stderr}`);
  ok(alta.stdout.includes("dado de alta"), "lo dice en la salida");

  const baja = runScript(["disable", "--email", p.email, "--by", "Eric"]);
  strictEqual(baja.status, 0, `la baja termina bien: ${baja.stderr}`);

  const row = await db.getOne<{ id: string; status: string }>(
    "SELECT id, status FROM staff_members WHERE email = $1",
    [p.email],
  );
  strictEqual(row?.status, "disabled");
  deepStrictEqual(
    (await events(row!.id)).map((e) => e.action).sort(),
    [STAFF_ADDED, STAFF_DISABLED].sort(),
    "el script deja los dos eventos",
  );

  const repetida = runScript(["disable", "--email", p.email, "--by", "Eric"]);
  strictEqual(repetida.status, 1, "un error del servicio sale con código 1");
  ok(repetida.stderr.includes("ya estaba dado de baja"), "y con el mensaje para la persona");
  console.log("  ✓ el script da de alta y de baja, con sus eventos, y falla con código 1");
}

async function testElScriptDaDeAltaSoloConElCorreo() {
  const { subject: _s, ...p } = person("script-correo");
  const alta = runScript(
    ["add", "--name", p.name, "--email", p.email, "--by", "Eric"],
    { ...process.env, CF_ACCESS_TEAM_DOMAIN: ISSUER },
  );
  strictEqual(alta.status, 0, `el alta por correo termina bien: ${alta.stderr}`);
  ok(alta.stdout.includes("Pendiente"), "y dice que queda pendiente");
  const row = await db.getOne<{ issuer: string; subject: string | null }>(
    "SELECT issuer, subject FROM staff_members WHERE email = $1",
    [p.email],
  );
  strictEqual(row?.issuer, ISSUER, "el emisor sale de CF_ACCESS_TEAM_DOMAIN");
  strictEqual(row?.subject, null, "sin subject");

  const sinEmisor = runScript(
    ["add", "--name", "x", "--email", `sin-emisor.${RUN}@micopay.com.mx`, "--by", "Eric"],
    { ...process.env, CF_ACCESS_TEAM_DOMAIN: undefined },
  );
  strictEqual(sinEmisor.status, 1, "sin --issuer ni CF_ACCESS_TEAM_DOMAIN no corre");
  ok(sinEmisor.stderr.includes("CF_ACCESS_TEAM_DOMAIN"), "y dice por qué");
  strictEqual(await staffCount(`sin-emisor.${RUN}@micopay.com.mx`), 0, "sin escribir nada");
  console.log("  ✓ el script da de alta solo con el correo, con el emisor de CF_ACCESS_TEAM_DOMAIN");
}

async function testElScriptNoCorreSinPostgres() {
  const env = { ...process.env, DATABASE_URL: undefined };
  const r = runScript(
    ["add", "--issuer", ISSUER, "--subject", "x", "--name", "x", "--email", "x@micopay.com.mx", "--by", "x"],
    env,
  );
  strictEqual(r.status, 1, "sin DATABASE_URL no corre");
  ok(r.stderr.includes("DATABASE_URL"), "y dice por qué");
  console.log("  ✓ sin PostgreSQL el script se niega a correr en vez de escribir en memoria");
}

async function main() {
  if (!pool) {
    throw new Error(
      "Esta prueba necesita PostgreSQL real (DATABASE_URL). En memoria no hay transacciones, CHECK ni triggers.",
    );
  }
  console.log("A3 · staff_members contra PostgreSQL\n");
  await testMigracionBajaYSube();
  await testAltaDejaOperadorActivoYSuEvento();
  await testAltaPorCorreoQuedaPendiente();
  await testReversoDelVinculoConPendientes();
  await testAltaRepetidaSeRechazaSinEvento();
  await testDatosInvalidosNoEscribenNada();
  await testBajaDejaDisabledNoBorrado();
  await testBajaRepetidaODesconocidaNoDejaEvento();
  await testLaBaseRechazaBorrarYEstadosInvalidos();
  await testSinEventoNoHayCambio();
  await testElScriptDaDeAltaYDeBajaConEvento();
  await testElScriptDaDeAltaSoloConElCorreo();
  await testElScriptNoCorreSinPostgres();
  console.log("\nAll A3 staff_members tests passed.\n");
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  await pool?.end().catch(() => {});
  process.exit(1);
});
