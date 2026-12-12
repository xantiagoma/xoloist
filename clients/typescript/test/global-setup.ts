import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { TestProject } from "vitest/node";

const daemon = fileURLToPath(new URL("../../../spec/fake-daemon/main.ts", import.meta.url));

declare module "vitest" {
  export interface ProvidedContext {
    /** Base address of the shared fake daemon, e.g. `127.0.0.1:54321`. */
    fakeDaemon: string;
  }
}

/** Starts the shared fake daemon (spec/fake-daemon, needs Bun) once for the whole run. */
export default async function setup(project: TestProject) {
  const child = spawn("bun", [daemon, "--port", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  const { port } = await new Promise<{ port: number }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`fake daemon exited with ${code}`)));
    createInterface({ input: child.stdout! }).once("line", (line) => resolve(JSON.parse(line)));
  });
  project.provide("fakeDaemon", `127.0.0.1:${port}`);
  return () => {
    child.kill();
  };
}
