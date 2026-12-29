import React from "react";
import { tr } from "../i18n";
import { createUseOnDemand } from "../hooks/useOnDemand";
import { NativeDialog } from "./NativeDialog";

// Keep dialogs mounted after first use. NativeDialog needs the closing render
// to restore focus, and import forms remember their destination across opens.
function dialog<P extends { onClose: () => void }>(
  load: () => Promise<React.ComponentType<P>>,
  isOpen: (props: P) => boolean,
) {
  const useDialog = createUseOnDemand(load);
  return function OnDemandDialog(props: P) {
    const open = isOpen(props);
    const { module: Dialog, error } = useDialog(open);
    if (Dialog) return <Dialog {...props} />;
    if (!open || !error) return null;
    return <NativeDialog open onClose={props.onClose} title={tr("无法打开：{0}", error.message)}>{null}</NativeDialog>;
  };
}

export const NotionMountPicker = dialog(() => import("./NotionMountPicker").then(m => m.NotionMountPicker), p => p.open);
export const GDriveMountPicker = dialog(() => import("./GDriveMountPicker").then(m => m.GDriveMountPicker), p => p.open);
export const NotionImportDialog = dialog(() => import("./NotionImportDialog").then(m => m.NotionImportDialog), p => !!p.target);
export const GDriveImportDialog = dialog(() => import("./GDriveImportDialog").then(m => m.GDriveImportDialog), p => !!p.target);
export const FilePreviewDialog = dialog(() => import("./FilePreviewDialog").then(m => m.FilePreviewDialog), p => !!p.path);

export const useCodeViewer = createUseOnDemand(() => import("./CodeViewer"));
export const useMarkdownEditor = createUseOnDemand(() => import("./MarkdownEditor"));

export function CodeViewer(props: React.ComponentProps<typeof import("./CodeViewer").CodeViewer>) {
  const { module, error } = useCodeViewer(true);
  if (module) return <module.CodeViewer {...props} />;
  return (
    <div className="rich-viewer-shell">
      {props.extraToolbar && <div className="viewer-toolbar">{props.extraToolbar}</div>}
      <div role="status">{error ? tr("无法打开：{0}", error.message) : tr("正在读取文件…")}</div>
    </div>
  );
}
