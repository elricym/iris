import { defineConfig } from "mygo-cli";
import pkg from "./package.json" with { type: "json" };

const version = process.env.IRIS_VERSION || pkg.version;
const signingIdentity = process.env.MACOS_SIGNING_IDENTITY;
const notaryKeychain = process.env.NOTARY_KEYCHAIN;
// Paste the contents of mygo-update.pub here (or pass IRIS_UPDATE_PUBLIC_KEY in CI)
// to embed the Ed25519 trust anchor for GitHub Releases auto-updates.
const updatePublicKey = (process.env.IRIS_UPDATE_PUBLIC_KEY || "").trim();

const markdownExtensions = [
  "md",
  "markdown",
  "mdx",
  "mdown",
  "mkd",
  "mkdn",
  "mdwn",
  "mdtext",
  "mdtxt",
  "mdoc",
];

const configExtensions = [
  "json",
  "jsonc",
  "yaml",
  "yml",
  "toml",
  "xml",
  "plist",
  "ini",
  "cfg",
  "conf",
  "env",
  "properties",
  "gitignore",
  "gitattributes",
  "editorconfig",
];

const plainTextExtensions = ["txt", "log", "diff", "patch", "rst"];

const tableExtensions = ["csv", "tsv"];

const codeExtensions = [
  "go",
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "pyi",
  "rs",
  "java",
  "kt",
  "kts",
  "swift",
  "c",
  "h",
  "cpp",
  "hpp",
  "cc",
  "cxx",
  "m",
  "mm",
  "cs",
  "rb",
  "php",
  "lua",
  "pl",
  "r",
  "dart",
  "zig",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "sql",
  "graphql",
  "gql",
  "proto",
  "css",
  "scss",
  "sass",
  "less",
  "vue",
  "svelte",
  "astro",
  "dockerfile",
  "makefile",
  "cmake",
  "nix",
  "tf",
  "hcl",
];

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
    {
      ext: configExtensions,
      name: "Data & Configuration Document",
      mimeType: "application/json",
      role: "Editor",
    },
    {
      ext: plainTextExtensions,
      name: "Plain Text Document",
      mimeType: "text/plain",
      role: "Editor",
    },
    {
      ext: tableExtensions,
      name: "Tabular Data Document",
      mimeType: "text/csv",
      role: "Editor",
    },
    {
      ext: codeExtensions,
      name: "Source Code Document",
      mimeType: "text/plain",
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
        {
          CFBundleTypeName: "Data & Configuration Document",
          CFBundleTypeRole: "Editor",
          LSHandlerRank: "Alternate",
          LSItemContentTypes: [
            "public.json",
            "public.yaml",
            "public.toml",
            "public.xml",
            "com.apple.property-list",
          ],
          CFBundleTypeExtensions: configExtensions,
        },
        {
          CFBundleTypeName: "Plain Text Document",
          CFBundleTypeRole: "Editor",
          LSHandlerRank: "Alternate",
          LSItemContentTypes: ["public.plain-text", "com.apple.log", "public.patch-file"],
          CFBundleTypeExtensions: plainTextExtensions,
        },
        {
          CFBundleTypeName: "Tabular Data Document",
          CFBundleTypeRole: "Editor",
          LSHandlerRank: "Alternate",
          LSItemContentTypes: [
            "public.comma-separated-values-text",
            "public.tab-separated-values-text",
          ],
          CFBundleTypeExtensions: tableExtensions,
        },
        {
          CFBundleTypeName: "Source Code Document",
          CFBundleTypeRole: "Editor",
          LSHandlerRank: "Alternate",
          LSItemContentTypes: ["public.source-code", "public.shell-script", "public.css"],
          CFBundleTypeExtensions: codeExtensions,
        },
        {
          CFBundleTypeName: "Folder",
          CFBundleTypeRole: "Viewer",
          LSHandlerRank: "Alternate",
          LSItemContentTypes: ["public.folder"],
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
