import type { DocumentChange } from "./buffer";
import process from "process";
import type { AppService, FileStat } from "../src/mygo";
import { Transport } from "./transport";

export interface DocumentData {
  stat: FileStat;
  text?: string;
  version?: string;
  url?: string;
  readOnly?: boolean;
}
type Shared = Omit<
  typeof AppService,
  | "checkForUpdates"
  | "getUpdateState"
  | "relaunchToUpdate"
  | "startUpdateDownload"
  | "getDefaultMarkdownAppStatus"
  | "setDefaultMarkdownApp"
  | "restoreDefaultMarkdownApp"
  | "takePendingOpenFiles"
  | "pickRepoFolder"
  | "copyText"
  | "writeFile"
>;
type Methods = Shared & {
  loadRemotePicture(url: string): Promise<string>;
  readDocument(root: string, path: string): Promise<DocumentData>;
  saveDocument(root: string, path: string, version: string, change: DocumentChange): Promise<string>;
};

let pipe: Transport;
export function connect(program: string, event: (name: string, data: unknown) => void, failed: (err: Error) => void) {
  const child = process.spawn(program, [], { stdin: "pipe" });
  pipe = new Transport(child, event, failed);
  child.on("stdout", (text) => pipe.read(text));
  child.on("exit", ({ error, signal, code }) =>
    pipe.fail(new Error(error ?? `Iris service exited (${signal ?? code})`))
  );
}
export function shutdown() {
  return pipe?.close();
}

// Import the generated service contract as types only. No React or MyGo runtime.
export function call<K extends keyof Methods>(method: K, ...args: Parameters<Methods[K]>): ReturnType<Methods[K]> {
  return pipe.call(method, args) as ReturnType<Methods[K]>;
}
export function cancelable<K extends keyof Methods>(
  signal: AbortSignal,
  method: K,
  ...args: Parameters<Methods[K]>
): ReturnType<Methods[K]> {
  return pipe.call(method, args, signal) as ReturnType<Methods[K]>;
}
