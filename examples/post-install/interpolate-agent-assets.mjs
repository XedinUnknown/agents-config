/**
 * Example post-install script for agents-config: fills $NAME and ${NAME} in
 * the files given as arguments with the values from ./.env.
 *
 * Every key in .env may be substituted, so keep a dedicated .env whose values
 * are all meant to end up in installed files. Other references stay as they are.
 *
 * Only pass files installed with `install_method: copy`. Writing through a
 * link changes the source it points to.
 */
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";

// Reading dotenv is separate from interpolation: replace either with a library
// (e.g. dotenv + dotenv-expand) without touching the other.
const values = parseEnv(await readFile(".env", "utf-8"));

function interpolate(text) {
  return text.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (reference, braced, bare) => {
    const name = braced ?? bare;
    return Object.hasOwn(values, name) ? values[name] : reference;
  });
}

for (const file of process.argv.slice(2)) {
  const before = await readFile(file, "utf-8");
  const after = interpolate(before);
  if (after === before) continue;
  // Write beside the file, then rename, so nobody ever reads half a file.
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, after, { mode: (await stat(file)).mode });
  await rename(temporary, file);
  console.log(`  filled ${file}`);
}
