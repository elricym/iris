import { Image, Text, View, token, windowSize, type JSX, type Signal } from "nsh";
import { Button, Dialog, Input, Tooltip } from "nsh/base";
import { icons } from "./.nsh/icons";
import { t } from "./preferences";
import { run } from "./workbench";

export type Glyph = keyof typeof icons;
export function Icon(p: { name: Glyph; size?: number; color?: string }) {
  return (
    <Image
      src={icons[p.name]}
      style={{ width: p.size ?? 16, height: p.size ?? 16, tintColor: p.color ?? token("muted-foreground") }}
    />
  );
}

type ActionProps = {
  id?: string;
  icon?: Glyph;
  title: string;
  compact?: boolean;
  active?: boolean;
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  small?: boolean;
  onPress: () => unknown;
};
export function Action(p: ActionProps) {
  const fg = () =>
    token(
      p.primary
        ? "primary-foreground"
        : p.danger
          ? "destructive"
          : p.active
            ? "accent-foreground"
            : "secondary-foreground"
    );
  return (
    <Button
      testID={p.id}
      accessibilityLabel={p.title}
      tooltip={p.compact ? <Tip text={p.title} /> : undefined}
      disabled={p.disabled}
      selected={p.active}
      onPress={() => run(p.onPress)}
      class="flex-row items-center justify-center gap-1.5 rounded-lg disabled:opacity-40 active:opacity-70"
      style={{
        height: p.small ? 25 : 31,
        paddingHorizontal: p.compact ? 6 : p.small ? 7 : 11,
        backgroundColor: p.primary ? token("primary") : p.active ? token("accent") : "transparent",
      }}
      hoverStyle={{ backgroundColor: p.primary ? token("primary") : token("secondary"), opacity: p.primary ? 0.88 : 1 }}
      focusVisibleStyle={{ backgroundColor: p.primary ? token("primary") : token("accent"), opacity: 0.82 }}
    >
      <If when={p.icon}>{(icon) => <Icon name={icon()} size={p.small ? 14 : 16} color={fg()} />}</If>
      <If when={!p.compact}>
        <Text style={{ color: fg(), fontSize: p.small ? 12 : 13, fontWeight: "500", numberOfLines: 1 }}>{p.title}</Text>
      </If>
    </Button>
  );
}
export function Spacer() {
  return <View class="flex-1" />;
}
export function Hint(p: { text: string }) {
  return <Text class="text-xs leading-5 text-muted-foreground">{p.text}</Text>;
}
export function Heading(p: { text: string }) {
  return <Text class="text-[13px] font-semibold text-secondary-foreground">{p.text}</Text>;
}
export function Field(p: {
  id?: string;
  state: Signal<string>;
  placeholder: string;
  autoFocus?: boolean;
  secret?: boolean;
  lines?: number;
  submit?: () => unknown;
  onKey?: (key: string) => void;
  disabled?: boolean;
}) {
  return (
    <Input
      testID={p.id}
      accessibilityLabel={p.placeholder}
      value={p.state()}
      onChange={({ value }) => p.state.set(value)}
      autoFocus={p.autoFocus}
      placeholder={p.placeholder}
      masked={p.secret}
      readonly={p.disabled}
      multiline={!!p.lines}
      autoCapitalize="none"
      autoCorrect={false}
      onSubmit={() => {
        if (p.submit) run(p.submit);
      }}
      onKeyPress={({ key }) => p.onKey?.(key)}
      class="rounded-lg border border-input bg-background px-3 text-[13px] text-foreground focus:border-primary"
      style={{ height: p.lines ? p.lines * 21 + 16 : 34, paddingVertical: p.lines ? 8 : 0 }}
    />
  );
}
export function Modal(p: {
  title: string;
  close: () => void;
  width?: number;
  height?: number;
  children?: JSX.Element;
  id?: string;
}) {
  return (
    <Dialog
      testID={p.id}
      open
      animation="fade"
      closeOnBackdropPress
      closeOnEscape
      accessibilityLabel={p.title}
      onOpenChange={(e) => {
        if (!e.open) p.close();
      }}
      backdropClass="bg-black/25"
      class="m-auto gap-3 rounded-2xl border border-border bg-popover p-5"
      style={{
        width: Math.min(p.width ?? 460, windowSize().width - 60),
        height: p.height ? Math.min(p.height, windowSize().height - 72) : undefined,
        maxHeight: windowSize().height - 64,
      }}
    >
      <View class="flex-row items-center justify-between">
        <Text class="flex-1 text-[17px] font-semibold text-foreground">{p.title}</Text>
        <Action icon="X" title={t("关闭", "Close")} compact onPress={p.close} />
      </View>
      {p.children}
    </Dialog>
  );
}
export function Row(p: {
  id?: string;
  title: string;
  detail?: string;
  onPress: () => unknown;
  icon?: Glyph;
  selected?: boolean;
  suffix?: string;
}) {
  return (
    <Button
      testID={p.id}
      accessibilityLabel={p.title}
      onPress={() => run(p.onPress)}
      selected={p.selected}
      class="flex-row items-center gap-2.5 rounded-lg px-2.5 py-2 hover:bg-secondary focus-visible:bg-accent aria-selected:bg-accent"
    >
      <If when={p.icon}>{(icon) => <Icon name={icon()} />}</If>
      <View class="flex-1 gap-0.5">
        <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
          {p.title}
        </Text>
        <If when={p.detail}>
          <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
            {p.detail}
          </Text>
        </If>
      </View>
      <If when={p.suffix}>
        <Hint text={p.suffix!} />
      </If>
    </Button>
  );
}

export function Tip(p: { text: string }) {
  return (
    <Tooltip delay={420}>
      <View class="rounded-md border border-border bg-popover px-2 py-1">
        <Text class="text-xs text-foreground">{p.text}</Text>
      </View>
    </Tooltip>
  );
}
