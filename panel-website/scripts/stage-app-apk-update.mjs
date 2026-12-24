import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const gradleFile = await readFile(resolve(root, "android/app/build.gradle.kts"), "utf8");
const versionCode = Number(gradleFile.match(/versionCode\s*=\s*(\d+)/)?.[1]);
const versionName = gradleFile.match(/versionName\s*=\s*"([^"]+)"/)?.[1];
if (!Number.isSafeInteger(versionCode) || versionCode < 1 || !versionName || !/^[A-Za-z0-9._-]+$/.test(versionName)) {
  throw new Error("Could not read a valid Nexus Lite version from android/app/build.gradle.kts");
}

const abis = ["arm64-v8a", "armeabi-v7a", "x86_64", "x86"];
const sourceDir = resolve(root, "android/app/build/outputs/apk/debug");
const publicDir = resolve(root, "public/app-updates");
await mkdir(publicDir, { recursive: true });
const assets = [];
const uploadDir = await mkdtemp(join(tmpdir(), "nexus-lite-release-"));
try {
  for (const [index, abi] of abis.entries()) {
    const source = resolve(sourceDir, `app-${abi}-debug.apk`);
    const sourceInfo = await stat(source).catch(() => null);
    if (!sourceInfo?.isFile() || sourceInfo.size < 1) {
      throw new Error(`Missing ABI-specific APK for ${abi}: ${source}`);
    }

    const name = `nexus-lite-${abi}.apk`;
    const uploadFile = resolve(uploadDir, `nexus-lite-${abi}-v${versionName}.bin`);
    await copyFile(source, uploadFile);
    const bytes = await readFile(source);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const uploadOutput = execFileSync("manus-upload-file", ["--webdev", uploadFile], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const storagePath = uploadOutput.match(/^Storage Path:\s*(\/manus-storage\/public\/[A-Za-z0-9._/-]+)\s*$/m)?.[1];
    if (!storagePath || storagePath.split("/").some((segment) => segment === "." || segment === "..")) {
      throw new Error(`Manus did not return a valid public-storage path for ${abi}: ${uploadOutput}`);
    }

    assets.push({
      id: index + 1,
      name,
      abi,
      size: bytes.length,
      digest: `sha256:${sha256}`,
      browser_download_url: `https://vpncontrol-rvkz5jef.manus.space/app-updates/${name}`,
      storagePath,
    });
  }
} finally {
  await rm(uploadDir, { recursive: true, force: true });
}

const manifest = {
  id: versionCode,
  packageName: "com.nexus.lite",
  versionCode,
  versionName,
  tag_name: `v${versionName}`,
  name: `Nexus Lite ${versionName}`,
  assets,
  apkUrl: assets[0].browser_download_url,
  sha256: assets[0].digest.slice("sha256:".length),
  sizeBytes: assets[0].size,
  releaseNotes: "TWEAKS shows shared usage across all devices using exact server byte totals and caps; connection retry improvements.",
};
await writeFile(resolve(publicDir, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Staged Nexus Lite ${versionName} (versionCode ${versionCode}) with ${assets.length} ABI-specific Manus public-storage APKs.`);
for (const asset of assets) console.log(`${asset.abi}: ${asset.size} bytes · ${asset.digest} · ${asset.storagePath}`);
