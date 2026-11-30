import irisLogoUrl from "../assets/iris-logo.png";

interface IrisLogoProps {
  size?: number;
  className?: string;
}

export function IrisLogo({ size = 40, className }: IrisLogoProps) {
  return (
    <img
      src={irisLogoUrl}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={className}
    />
  );
}
