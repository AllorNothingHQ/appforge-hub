import fs from "node:fs";
import path from "node:path";
import { isProtected, type GeneratedFile } from "./generator.js";
import type { ChatMessage } from "./types.js";

/** Bigger text files are data or bundled libraries, not code the model wrote. They are named, not sent. */
const MAX_FILE_BYTES = 200_000;

export interface ProjectSnapshot {
  files: GeneratedFile[];
  /** Files that exist but are not sent: binary, too big, or .env files (they may hold secrets). */
  notShown: string[];
}

/** The project's files as the model may see them. The hub's own sign-in files are left out: it cannot change them. */
export function snapshotProject(projectDir: string, relPaths: string[]): ProjectSnapshot {
  const snapshot: ProjectSnapshot = { files: [], notShown: [] };
  for (const rel of relPaths) {
    if (isProtected(projectDir, rel)) continue;
    const full = path.join(projectDir, rel);
    try {
      const stat = fs.lstatSync(full);
      // Never follow a link: the generated app could have made one that points outside its folder.
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES || path.posix.basename(rel).startsWith(".env")) {
        snapshot.notShown.push(rel);
        continue;
      }
      const data = fs.readFileSync(full);
      const text = data.toString("utf8");
      if (text.includes("\0") || !Buffer.from(text, "utf8").equals(data)) snapshot.notShown.push(rel);
      else snapshot.files.push({ path: rel, content: text });
    } catch {
      snapshot.notShown.push(rel); // gone or unreadable: a running app can change its files at any time
    }
  }
  return snapshot;
}

/** The chat with the current files put in front of the newest request. The given history is not changed. */
export function withProjectFiles(history: ChatMessage[], snapshot: ProjectSnapshot): ChatMessage[] {
  const last = history[history.length - 1];
  const blocks = snapshot.files.map((f) => `===FILE: ${f.path}===\n${f.content}\n===END FILE===\n`).join("");
  const notShown = snapshot.notShown.length
    ? `\nThese files also exist, but their content is not shown. Do not overwrite them:\n${snapshot.notShown.map((p) => `- ${p}`).join("\n")}\n`
    : "";
  const content = `These are the project's current files, including edits made by hand. Start from them and keep everything the request does not ask to change.

${blocks}${notShown}
The request:

${last.content}`;
  return [...history.slice(0, -1), { role: last.role, content }];
}

/** Refuses an answer that would replace a file whose content the model never saw. */
export function checkNotBlind(files: GeneratedFile[], snapshot: ProjectSnapshot) {
  const notShown = new Set(snapshot.notShown);
  const blind = files.map((f) => path.posix.normalize(f.path.replace(/\\/g, "/"))).filter((p) => notShown.has(p));
  if (blind.length) {
    throw new Error(`The AI tried to replace files it was not shown (${blind.join(", ")}). This answer was not saved.`);
  }
}
