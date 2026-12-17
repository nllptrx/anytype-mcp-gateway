import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import type { StdioBackendConfig } from "../types.js";
import { isJsonRpcResponse } from "./jsonrpc.js";

type Pending = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

export class StdioBridge extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private readonly pending = new Map<string, Pending>();
  private writeChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly userId: string,
    private readonly config: StdioBackendConfig,
  ) {
    super();
    this.setMaxListeners(50);
  }

  start(): void {
    if (this.child) {
      return;
    }
    const env: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
      LANG: process.env["LANG"],
      NODE_ENV: process.env["NODE_ENV"],
      ...this.config.env,
    };
    this.child = spawn(this.config.command, this.config.args ?? [], {
      env,
      cwd: this.config.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    this.child.stderr.on("data", (chunk: string) => {
      this.emit("stderr", chunk);
    });
    this.child.on("exit", (code, signal) => {
      this.failAll(new Error(`stdio backend exited (${code ?? signal ?? "unknown"})`));
      this.child = null;
      this.emit("exit");
    });
    this.child.on("error", (err) => {
      this.emit("error", err);
    });
  }

  async send(message: unknown, timeoutMs = 30_000): Promise<unknown | null> {
    this.start();
    const child = this.child;
    if (!child || this.closed) {
      throw new Error("stdio backend is not running");
    }
    const line = JSON.stringify(message) + "\n";
    const id =
      message &&
      typeof message === "object" &&
      "id" in message &&
      (message as { id?: unknown }).id !== undefined
        ? String((message as { id: unknown }).id)
        : null;
    const write = this.writeChain.then(
      () =>
        new Promise<void>((resolve, reject) => {
          child.stdin.write(line, (err) => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
        }),
    );
    this.writeChain = write.catch(() => undefined);
    await write;
    if (id == null) {
      return null;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`stdio backend timed out waiting for id=${id}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  close(): void {
    this.closed = true;
    this.failAll(new Error("stdio backend closed"));
    this.child?.kill("SIGTERM");
    this.child = null;
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let idx = this.buffer.indexOf("\n");
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line) {
        this.onLine(line);
      }
      idx = this.buffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.emit("stderr", `non-json stdout: ${line.slice(0, 200)}`);
      return;
    }
    if (isJsonRpcResponse(parsed) && parsed.id !== null && parsed.id !== undefined) {
      const pending = this.pending.get(String(parsed.id));
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(String(parsed.id));
        pending.resolve(parsed);
        return;
      }
    }
    this.emit("message", parsed);
  }

  private failAll(err: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
  }
}

export function createStdioBridge(
  userId: string,
  config: StdioBackendConfig,
): StdioBridge {
  return new StdioBridge(userId, config);
}
