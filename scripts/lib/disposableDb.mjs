import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export function disposableDatabase() {
  let parsed;
  try {
    parsed = new URL(process.env.DATABASE_URL || "");
  } catch {
    throw new Error("DATABASE_URL must point to a disposable loopback test database.");
  }
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(parsed.hostname);
  const disposable = /e2e|test/i.test(parsed.pathname);
  if (!loopback || !disposable) {
    throw new Error("Refusing to reset DATABASE_URL: use a loopback database whose name contains 'e2e' or 'test'.");
  }
  return parsed;
}

function runNode(script) {
  const result = spawnSync(process.execPath, [path.join(projectRoot, script)], {
    cwd: projectRoot,
    env: process.env,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (result.status !== 0) {
    throw new Error(`${script} failed during disposable database cleanup: ${(result.stderr || result.stdout || "").slice(-1200)}`);
  }
}

/**
 * Immutable audit/journal rows cannot be deleted row-by-row. These older E2E
 * harnesses already require a disposable loopback database, so their final
 * cleanup resets that schema, reapplies migrations and restores the demo seed.
 * No remote or ordinarily named development database is ever accepted.
 */
export async function resetDisposableDatabase(prisma) {
  const parsed = disposableDatabase();
  await prisma.$executeRawUnsafe("DROP SCHEMA public CASCADE");
  await prisma.$executeRawUnsafe("CREATE SCHEMA public");
  runNode("scripts/migrate-deploy.mjs");
  runNode("server/seed.js");
  return { host: parsed.hostname, database: parsed.pathname.slice(1) };
}
