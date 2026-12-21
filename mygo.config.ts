import { defineConfig } from "mygo-cli";
import pkg from "./package.json" with { type: "json" };

const version = process.env.IRIS_VERSION || pkg.version;
const signingIdentity = process.env.MACOS_SIGNING_IDENTITY;
const notaryKeychain = process.env.NOTARY_KEYCHAIN;
// Paste the contents of mygo-update.pub here (or pass IRIS_UPDATE_PUBLIC_KEY in CI)
// to embed the Ed25519 trust anchor for GitHub Releases auto-updates.
const updatePublicKey = (process.env.IRIS_UPDATE_PUBLIC_KEY || "").trim();

const markdownExtensions = ["md", "markdown", "mdown", "mkd", "mkdn"];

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
  fileAssociations: [
    {
      ext: markdownExtensions,
      name: "Markdown Document",
      mimeType: "text/markdown",
      role: "Editor",
    },
  ],
  ...(updatePublicKey
    ? {
        updates: {
          publicKey: updatePublicKey,
          github: "elricym/iris",
          deltas: 3,
        },
      }
    : {}),
  macos: {
    infoPlist: {
      CFBundleDocumentTypes: [
        {
          CFBundleTypeName: "Markdown Document",
          CFBundleTypeRole: "Editor",
          LSHandlerRank: "Default",
          LSItemContentTypes: ["net.daringfireball.markdown", "public.markdown"],
          CFBundleTypeExtensions: markdownExtensions,
          CFBundleTypeMIMETypes: ["text/markdown"],
        },
      ],
      UTImportedTypeDeclarations: [
        {
          UTTypeIdentifier: "net.daringfireball.markdown",
          UTTypeDescription: "Markdown Document",
          UTTypeConformsTo: ["public.plain-text"],
          UTTypeTagSpecification: {
            "public.filename-extension": markdownExtensions,
            "public.mime-type": ["text/markdown"],
          },
        },
      ],
    },
    ...(signingIdentity
      ? {
          signingIdentity,
          ...(notaryKeychain
            ? {
                notarize: {
                  keychainProfile: "notary",
                  keychain: notaryKeychain,
                },
              }
            : {}),
        }
      : {}),
  },
  // Phones: `mygo dev -platform ios` and `-platform android` run the app on a
  // simulator, an emulator or a device (`mygo devices` lists them, and
  // `mygo doctor` tells what is missing). What devices and stores need:
  // ios: { team: "ABCDE12345", infoPlist: { NSCameraUsageDescription: "Scan receipts." } },
  // android: { keystore: "upload.jks", keyAlias: "upload", permissions: ["CAMERA"] },
});
