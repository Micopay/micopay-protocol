/**
 * A3 · Alta y baja de operadores de la consola.
 *
 * En el MVP no hay pantalla de equipo: los operadores se manejan con este
 * script. Cada alta o baja deja su evento de actividad (ver staff.service.ts).
 *
 *   npm run staff -- add --name "Nombre" --email persona@micopay.com.mx --by "Quien lo pide"
 *
 * Así el operador queda pendiente: su primer acceso a la consola guarda su
 * `subject` de Cloudflare Access, si el correo del token coincide. El emisor
 * sale de CF_ACCESS_TEAM_DOMAIN; `--issuer` y `--subject` siguen sirviendo
 * para dar de alta con una identidad ya conocida.
 *
 *   npm run staff -- disable --email persona@micopay.com.mx --by "Quien lo pide"
 *
 * Necesita DATABASE_URL. Sin PostgreSQL se niega a correr: en el store en
 * memoria el alta "funcionaría" y se perdería al terminar el proceso.
 */
import { parseArgs } from "node:util";

const USAGE = `Uso:
  npm run staff -- add --name <nombre> --email <correo> --by <quien> [--issuer <url>] [--subject <sub>]
    (--issuer toma CF_ACCESS_TEAM_DOMAIN si no se da)
  npm run staff -- disable --email <correo> --by <quien>`;

function fail(message: string): never {
  console.error(`❌ ${message}`);
  process.exit(1);
}

async function main() {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      issuer: { type: "string" },
      subject: { type: "string" },
      name: { type: "string" },
      email: { type: "string" },
      by: { type: "string" },
    },
  });
  const command = positionals[0];
  if (command !== "add" && command !== "disable") fail(`Comando desconocido.\n${USAGE}`);
  if (!process.env.DATABASE_URL) fail("Falta DATABASE_URL: este script solo escribe en PostgreSQL.");

  // Import dinámico: schema.ts se conecta al importarse, y no queremos que lo
  // haga antes de validar el comando.
  const { pool } = await import("../db/schema.js");
  if (!pool) fail("No hay conexión a PostgreSQL. No se escribió nada.");
  const staff = await import("../services/staff.service.js");

  try {
    if (command === "add") {
      const issuer = values.issuer ?? process.env.CF_ACCESS_TEAM_DOMAIN;
      if (!issuer?.trim()) fail(`Falta --issuer y no hay CF_ACCESS_TEAM_DOMAIN.\n${USAGE}`);
      const m = await staff.addStaffMember({
        issuer,
        subject: values.subject,
        name: values.name!,
        email: values.email!,
        requestedBy: values.by!,
      });
      console.log(`✅ Operador dado de alta: ${m.name} <${m.email}> (${m.id})`);
      if (!m.subject) console.log(`   Pendiente: queda vinculado en su primer acceso a ${m.issuer}.`);
    } else {
      const m = await staff.disableStaffMember({ email: values.email!, requestedBy: values.by! });
      console.log(`✅ Operador dado de baja: ${m.name} <${m.email}> (${m.id})`);
    }
  } catch (err: any) {
    await pool.end().catch(() => {});
    fail(err?.userMessage ?? err?.message ?? String(err));
  }
  await pool.end();
}

main().catch((err) => fail(err?.message ?? String(err)));
