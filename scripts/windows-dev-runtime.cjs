// Give this checkout its own Windows image. Never modify Electron's installed binary.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

function windowsDevRuntime() {
  const source = require("electron");
  const icon = fs.readFileSync(path.join(__dirname, "../build/petomoko.ico"));
  const stat = fs.statSync(source);
  const id = createHash("sha256")
    .update(JSON.stringify([source, stat.size, stat.mtimeMs, process.arch]))
    .update(icon).update(fs.readFileSync(__filename)).digest("hex").slice(0, 16);
  const cache = path.join(__dirname, "../node_modules/.cache/petomoko-electron");
  const dir = path.join(cache, id);
  const target = path.join(dir, "Petomoko.exe");
  if (fs.existsSync(target)) return target;

  const R = require("resedit");
  const exe = R.NtExecutable.from(fs.readFileSync(source), { ignoreCert: true });
  const resources = R.NtExecutableResource.from(exe);
  for (const version of R.Resource.VersionInfo.fromEntries(resources.entries)) {
    for (const lang of version.getAllLanguagesForStringValues()) {
      version.setStringValues(lang, {
        FileDescription: "Petomoko", ProductName: "Petomoko",
        OriginalFilename: "Petomoko.exe", InternalName: "Petomoko.exe",
      });
    }
    version.outputToResourceEntries(resources.entries);
  }
  const icons = R.Data.IconFile.from(icon).icons.map((item) => item.data);
  for (const group of resources.entries.filter((item) => item.type === 14)) {
    R.Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, icons);
  }
  resources.outputResource(exe);
  fs.mkdirSync(cache, { recursive: true });
  const temp = fs.mkdtempSync(path.join(cache, "prepare-"));
  try {
    fs.cpSync(path.dirname(source), temp, { recursive: true, filter: (file) => file !== source });
    fs.writeFileSync(path.join(temp, "Petomoko.exe"), Buffer.from(exe.generate()));
    // Concurrent launches can prepare the same version. Publish only complete directories.
    fs.renameSync(temp, dir);
  } catch (error) {
    fs.rmSync(temp, { recursive: true, force: true });
    if (!fs.existsSync(target)) throw error;
  }
  return target;
}

module.exports = { windowsDevRuntime };
