import React from "react";

interface IconButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "title" | "aria-label"> {
  /** The accessible name, and the tooltip unless `tip` says more. */
  label: string;
  tip?: string;
  /** The one main action nearby, such as send. */
  primary?: boolean;
  danger?: boolean;
  ref?: React.Ref<HTMLButtonElement>;
}

/** A button that shows only its icon. For actions whose icon is unmistakable and whose wrong click is harmless. */
export function IconButton({ label, tip = label, primary, danger, className = "", ...props }: IconButtonProps) {
  return (
    <button
      type="button"
      className={["icon-btn", primary && "is-primary", danger && "is-danger", className].filter(Boolean).join(" ")}
      aria-label={label}
      data-tip={tip}
      {...props}
    />
  );
}
