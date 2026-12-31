import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "public");

const requiredSources = ["index.html", "css/app.css", "js/app.js", "art"];
for (const rel of requiredSources) {
  if (!fs.existsSync(path.join(root, rel))) {
    throw new Error(`Missing required source: ${rel}`);
  }
}

fs.mkdirSync(outDir, { recursive: true });
for (const stale of ["index.html", "css", "js", "art"]) {
  fs.rmSync(path.join(outDir, stale), { recursive: true, force: true });
}

const copyTargets = [
  { src: "index.html", dest: "index.html" },
  { src: "css", dest: "css" },
  { src: "js", dest: "js" },
  { src: "art", dest: "art" },
];

for (const { src, dest } of copyTargets) {
  fs.cpSync(path.join(root, src), path.join(outDir, dest), {
    recursive: true,
    filter: (p) => !path.basename(p).startsWith("."),
  });
}

for (const rel of ["index.html", "css/app.css", "css/tracker-lock.css", "js/app.js", "js/tracker-auth.js", "js/tracker-lock.js", "art/example.png"]) {
  if (!fs.existsSync(path.join(outDir, rel))) {
    throw new Error(`Build verification failed, missing public/${rel}`);
  }
}

let count = 0;
function countFiles(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) countFiles(path.join(dir, entry.name));
    else count++;
  }
}
countFiles(outDir);
console.log(`Static build complete: copied ${count} files to public/`);
