import { tr } from "../i18n";
import React, { useCallback, useEffect, useId, useRef } from "react";
import { X } from "lucide-react";

interface NativeDialogProps {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  lightDismiss?: boolean;
  size?: "default" | "wide";
  bodyClassName?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
}

let cachedDisplayTransitionSupport: boolean | undefined;
function canTransitionDisplay(): boolean {
  if (cachedDisplayTransitionSupport !== undefined) return cachedDisplayTransitionSupport;
  if (typeof window === "undefined" || !window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  cachedDisplayTransitionSupport = getComputedStyle(probe).display === "block";
  probe.remove();
  return cachedDisplayTransitionSupport;
}

function supportsTopLayerExit(): boolean {
  return Boolean(window.CSS?.supports?.("overlay", "auto") && canTransitionDisplay());
}

/**
 * Accessible native <dialog> modal following modern-web-guidance:
 * - Uses showModal() for top-layer, focus containment, Esc handling, and inert backdrop.
 * - Uses closedby="any" when lightDismiss is enabled, plus Safari pointerdown/pointerup fallback.
 * - Uses @starting-style + transition-behavior: allow-discrete + Safari data-closing exit fallback.
 */
export function NativeDialog({
  open,
  onClose,
  title,
  subtitle,
  lightDismiss = false,
  size = "default",
  bodyClassName,
  children,
  footer,
}: NativeDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const closingRef = useRef(false);

  const animateClose = useCallback(async (dialog: HTMLDialogElement) => {
    if (!dialog.open || closingRef.current) return;
    if (!supportsTopLayerExit()) {
      closingRef.current = true;
      dialog.setAttribute("data-closing", "");
      const animations = dialog.getAnimations({ subtree: true });
      if (animations.length > 0) {
        await Promise.race([
          Promise.allSettled(animations.map((a) => a.finished)),
          new Promise((r) => window.setTimeout(r, 260)),
        ]);
      }
      dialog.removeAttribute("data-closing");
      closingRef.current = false;
    }
    if (dialog.open) {
      dialog.close();
    }
  }, []);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      dialog.removeAttribute("data-closing");
      closingRef.current = false;
      dialog.showModal();
      // React's autoFocus only runs on initial mount; move focus explicitly on every showModal()
      requestAnimationFrame(() => {
        const target =
          dialog.querySelector<HTMLElement>("[data-autofocus]") ??
          dialog.querySelector<HTMLElement>("[autofocus]");
        target?.focus();
      });
    } else if (!open && dialog.open) {
      void animateClose(dialog);
    }
  }, [open, animateClose]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = "";
      dialog.removeAttribute("data-closing");
      closingRef.current = false;
      onClose();
    };

    const handleCancel = (e: Event) => {
      if (!supportsTopLayerExit()) {
        e.preventDefault();
        void animateClose(dialog);
      }
    };

    dialog.addEventListener("close", handleClose);
    dialog.addEventListener("cancel", handleCancel);

    // Fallback for Safari/WebKit where closedby="any" is not yet supported
    let cleanupFallback: (() => void) | undefined;
    if (lightDismiss && !("closedBy" in HTMLDialogElement.prototype)) {
      const outside = (e: PointerEvent) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      const onDown = (e: PointerEvent) => {
        pressedOutside = outside(e);
      };
      const onUp = (e: PointerEvent) => {
        if (pressedOutside && outside(e)) {
          void animateClose(dialog);
        }
        pressedOutside = false;
      };
      dialog.addEventListener("pointerdown", onDown);
      dialog.addEventListener("pointerup", onUp);
      cleanupFallback = () => {
        dialog.removeEventListener("pointerdown", onDown);
        dialog.removeEventListener("pointerup", onUp);
      };
    }

    return () => {
      dialog.removeEventListener("close", handleClose);
      dialog.removeEventListener("cancel", handleCancel);
      cleanupFallback?.();
    };
  }, [lightDismiss, onClose, animateClose]);

  const dialogExtraAttrs = lightDismiss
    ? ({ closedby: "any" } as Record<string, string>)
    : ({ closedby: "closerequest" } as Record<string, string>);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      className={size === "wide" ? "dialog-wide" : undefined}
      {...dialogExtraAttrs}
    >
      <div className="dialog-header">
        <div style={{ minWidth: 0 }}>
          <h1 id={titleId} className="dialog-title">
            {title}
          </h1>
          {subtitle ? <div className="dialog-subtitle">{subtitle}</div> : null}
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label={tr("关闭对话框")}
          onClick={() => ref.current && void animateClose(ref.current)}
        >
          <X size={16} />
        </button>
      </div>
      <div className={`dialog-body scroller${bodyClassName ? ` ${bodyClassName}` : ""}`}>
        {children}
      </div>
      {footer ? <div className="dialog-footer">{footer}</div> : null}
    </dialog>
  );
}
