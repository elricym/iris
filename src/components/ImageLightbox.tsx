import { tr } from "../i18n";
import React, { useEffect, useRef } from "react";
import { X } from "lucide-react";
import type { ReaderImage } from "../lib/readerImages";

/**
 * The full image over the reader in a native modal <dialog> (focus stays
 * inside, Esc closes). Clicking anywhere closes it; the image is shown at
 * its natural size, scaled down only to fit the window.
 */
export function ImageLightbox({ image, onClose }: { image: ReaderImage; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dlg = ref.current;
    if (dlg && !dlg.open && typeof dlg.showModal === "function") dlg.showModal();
    return () => {
      if (dlg?.open) dlg.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className="image-lightbox"
      aria-label={image.alt || tr("查看原图")}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={onClose}
    >
      <img src={image.src} alt={image.alt} className="image-lightbox-img" />
      <button type="button" className="image-lightbox-close" aria-label={tr("关闭图片")} autoFocus onClick={onClose}>
        <X size={16} aria-hidden="true" />
      </button>
    </dialog>
  );
}
