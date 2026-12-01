import { defineConfig } from "mygo-cli";
import pkg from "./package.json" with { type: "json" };

const version = process.env.IRIS_VERSION || pkg.version;
const signingIdentity = process.env.MACOS_SIGNING_IDENTITY;
const notaryKeychain = process.env.NOTARY_KEYCHAIN;

export default defineConfig({
  name: "Iris",
  identifier: "com.iris.app",
  version,
  // `mygo dev` runs devCommand and loads devUrl; `mygo build` runs
  // buildCommand and embeds frontendDist into the app.
  devUrl: "http://localhost:5173",
  devCommand: "bun run dev:web",
  buildCommand: "bun run build:web",
  frontendDist: "dist",
  bindings: "src/mygo.ts",
  out: "build",
  ...(signingIdentity
    ? {
        macos: {
          signingIdentity,
          ...(notaryKeychain
            ? {
                notarize: {
                  keychainProfile: "notary",
                  keychain: notaryKeychain,
                },
              }
            : {}),
        },
      }
    : {}),
  // Phones: `mygo dev -platform ios` and `-platform android` run the app on a
  // simulator, an emulator or a device (`mygo devices` lists them, and
  // `mygo doctor` tells what is missing). What devices and stores need:
  // ios: { team: "ABCDE12345", infoPlist: { NSCameraUsageDescription: "Scan receipts." } },
  // android: { keystore: "upload.jks", keyAlias: "upload", permissions: ["CAMERA"] },
});
