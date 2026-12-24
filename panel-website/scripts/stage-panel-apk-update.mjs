import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const gradleFile = await readFile(resolve(root, "android/panel/build.gradle.kts"), "utf8");
const versionCode = Number(gradleFile.match(/versionCode\s*=\s*(\d+)/)?.[1]);
const versionName = gradleFile.match(/versionName\s*=\s*"([^"]+)"/)?.[1];
if (!Number.isSafeInteger(versionCode) || versionCode < 1 || !versionName || !/^[A-Za-z0-9._-]+$/.test(versionName)) {
  throw new Error("Could not read a valid Panel version from android/panel/build.gradle.kts");
}

const apk = resolve(root, "android/panel/build/outputs/apk/debug/panel-debug.apk");
const apkInfo = await stat(apk).catch(() => null);
if (!apkInfo?.isFile() || apkInfo.size < 1) {
  throw new Error("Panel APK not found. Build it first with :panel:assembleDebug.");
}
const digest = createHash("sha256");
const bytes = await readFile(apk);
digest.update(bytes);
const sha256 = digest.digest("hex");

const publicDir = resolve(root, "public/panel-app-updates");
await mkdir(publicDir, { recursive: true });
const assetName = `nexus-panel-${versionName}.apk`;
const assetPath = resolve(publicDir, assetName);
await copyFile(apk, assetPath);
const manifest = {
  packageName: "com.nexus.panel",
  versionCode,
  versionName,
  apkUrl: `https://vpncontrol-rvkz5jef.manus.space/panel-app-updates/${assetName}`,
  sizeBytes: bytes.length,
  sha256,
};
await writeFile(resolve(publicDir, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Staged Nexus Panel ${versionName} (versionCode ${versionCode})`);
console.log(`APK: ${assetPath} (${bytes.length} bytes)`);
console.log(`SHA-256: ${sha256}`);
