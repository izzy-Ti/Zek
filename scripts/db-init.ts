import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadEnvConfig } from "@next/env";
import { getSql } from "../lib/db";

loadEnvConfig(process.cwd());

function splitSqlStatements(sqlText: string): string[] {
  const withoutComments = sqlText
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");

  return withoutComments
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

async function main() {
  const schemaPath = resolve(process.cwd(), "schema.sql");
  const schemaSql = readFileSync(schemaPath, "utf8");
  const statements = splitSqlStatements(schemaSql);

  if (statements.length === 0) {
    throw new Error("schema.sql contains no SQL statements");
  }

  const sql = getSql();
  for (const statement of statements) {
    await sql.query(statement);
  }

  console.log(`Initialized database schema (${statements.length} statements executed).`);
}

main().catch((error) => {
  console.error("Failed to initialize database:", error);
  process.exit(1);
});
