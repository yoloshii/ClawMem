/**
 * The maintainer of the fast-search tables, in a process of its own: a first build computes for a minute or more, and the
 * watcher answers the hooks' searches meanwhile.
 *
 * Usage: bun vec8-child.ts <db-path> [--rebuild]
 * Prints one JSON line, a Vec8Outcome. Exit code 1 only when it failed.
 */
import { healthCheckOwed, maintainVec8 } from "./vec8-maintain.ts";
import { spawnVectorHealthCheck } from "./vector-health-supervisor.ts";

const [dbPath, flag] = process.argv.slice(2);
if (!dbPath || (flag !== undefined && flag !== "--rebuild")) {
  console.error("usage: vec8-child.ts <db-path> [--rebuild]");
  process.exit(2);
}
const outcome = await maintainVec8(dbPath, { rebuild: flag === "--rebuild" });
if (healthCheckOwed(dbPath)) spawnVectorHealthCheck(dbPath, { stdio: "ignore" }); // this process's output is its result
console.log(JSON.stringify(outcome));
process.exit(outcome.status === "failed" ? 1 : 0);
