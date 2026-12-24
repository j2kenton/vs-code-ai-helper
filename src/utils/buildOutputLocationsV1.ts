/**
 * v1 fixes item 13: the Implementation prompt's output-folder guidance, naming only what the project's own
 * `tsconfig*.json` files declare. Throwaway compiles go to a scratch folder outside the workspace.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const SCRATCH_COMPILE_DIR_V1 = path.join(os.tmpdir(), "ensemble-scratch");

function parseJsoncV1(text: string): unknown {
  const withoutComments = text.replace(
    /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (_match, quoted: string | undefined) => quoted ?? ""
  );
  return JSON.parse(withoutComments.replace(/,(\s*[}\]])/g, "$1"));
}

/** `outDir` of each root `tsconfig*.json`, grouped by folder. Unreadable files contribute nothing. */
export function readDeclaredOutputFoldersV1(projectRoot: string): ReadonlyMap<string, readonly string[]> {
  const folders = new Map<string, string[]>();
  let names: string[];
  try {
    names = fs.readdirSync(projectRoot).filter((name) => /^tsconfig[\w.-]*\.json$/.test(name)).sort();
  } catch {
    return folders;
  }
  for (const name of names) {
    try {
      const parsed = parseJsoncV1(fs.readFileSync(path.join(projectRoot, name), "utf8")) as {
        compilerOptions?: { outDir?: unknown };
      };
      const outDir = parsed.compilerOptions?.outDir;
      if (typeof outDir !== "string" || outDir.trim().length === 0) continue;
      const folder = `${outDir.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")}/`;
      folders.set(folder, [...(folders.get(folder) ?? []), name]);
    } catch {
      // Not readable as JSON with comments: say nothing about it.
    }
  }
  return folders;
}

export function describeBuildOutputLocationsV1(projectRoot: string | undefined): string {
  try {
    fs.mkdirSync(SCRATCH_COMPILE_DIR_V1, { recursive: true });
  } catch {
    // The sentence below already tells the round what to do if it cannot write there.
  }
  const declared = [...(projectRoot ? readDeclaredOutputFoldersV1(projectRoot) : [])].map(
    ([folder, files]) => `\`${folder}\` (${files.map((file) => `\`${file}\``).join(", ")})`
  );
  const build =
    declared.length > 0
      ? `This project declares these generated-output folders: ${declared.join(", ")}.`
      : "Build into the project's existing ignored output folder.";
  return (
    `${build} For a one-off compile (a throwaway check), use \`${SCRATCH_COMPILE_DIR_V1}\`, which is outside the ` +
    "workspace; if your environment blocks writes there, skip the throwaway compile and say so rather than create a " +
    "folder in the workspace. Never invent another output directory — an untracked path risks being swept into a " +
    "commit by a broad `git add`."
  );
}
