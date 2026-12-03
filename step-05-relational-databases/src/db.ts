// src/db.ts
//
// Opens one Neon Postgres connection per request, runs the work, and always
// closes it. Nothing is kept at module level, matching the rest of the Worker.
//
// Why an error listener: a pg Client emits "error" when the server drops the
// connection while it is idle. With no listener attached, Node treats that as
// an unhandled error and the request fails with a crash-style message. The
// listener logs the event instead. It logs the error message only, never the
// connection string, so the password cannot reach the logs.

import { Client } from "pg";

export type DbEnv = { DATABASE_URL: string };

export async function withDb<T>(
  env: DbEnv,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: env.DATABASE_URL });
  client.on("error", (err: Error) => {
    console.error(JSON.stringify({ event: "db_client_error", message: err.message }));
  });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch((err: Error) => {
      console.error(JSON.stringify({ event: "db_end_error", message: err.message }));
    });
  }
}
