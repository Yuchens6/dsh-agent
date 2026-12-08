// Dependency-free shared constants. Helpers must not import the executable launcher:
// platform.mjs awaits their dynamic import while its own module is still evaluating.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
export const root = fileURLToPath(new URL("../../", import.meta.url));
export const state = resolve(root, ".local/native");
export const ports = { api:8080, iam:8081, stream:8082, chat:8083, workspace:8084, "run-control":8085,
  catalog:8086, quota:8087, audit:8088, "runtime-dsh":8089, knowledge:8090, presentation:8093, nats:4222, web:3000 };
