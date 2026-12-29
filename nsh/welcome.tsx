import { Image, Scroll, Text, token, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { TitleBar } from "nsh/base";
import { logo } from "./.nsh/icons";
import { t } from "./preferences";
import { Action, Hint, Icon, Row, Spacer } from "./ui";
import { busy, demo, openExternal, openRepo, picker, progress, ready, recent, sheet } from "./workbench";

export function Recent() {
  return (
    <Scroll class="flex-1">
      <Each of={recent()} key={(r) => r.path}>
        {(entry) => (
          <Row
            title={entry().name}
            detail={entry().path}
            icon="Folder"
            onPress={async () => {
              await openRepo(entry().path);
              sheet.set(null);
            }}
          />
        )}
      </Each>
    </Scroll>
  );
}
export async function pickFile() {
  const file = await FileDialog.openFile();
  if (file) await openExternal(file);
}
export function Welcome() {
  return (
    <View class="flex-1 bg-background">
      <TitleBar class="h-12 items-center gap-1 pr-4">
        <Spacer />
        <Action id="search" title={t("搜索", "Search")} icon="Search" compact onPress={() => sheet.set("search")} />
        <Action
          id="settings"
          title={t("设置", "Settings")}
          icon="Settings2"
          compact
          onPress={() => sheet.set("settings")}
        />
      </TitleBar>
      <View class="flex-1 items-center justify-center px-10 pb-16">
        <View class="w-full max-w-[730px] flex-row gap-10">
          <View class="w-[335px] gap-4 py-3">
            <View class="flex-row items-center gap-3">
              <Image src={logo} style={{ width: 62, height: 62 }} />
              <Text class="text-[38px] font-semibold text-foreground">Iris</Text>
            </View>
            <Text class="text-[16px] leading-6 text-secondary-foreground">
              {t("从一个文件夹开始，阅读、批注和编辑文档。", "Read, annotate, and edit the documents in a folder.")}
            </Text>
            <View class="flex-row gap-1">
              <Action
                id="open"
                title={t("打开文件夹", "Open folder")}
                icon="FolderOpen"
                primary
                disabled={!ready() || busy()}
                onPress={picker}
              />
              <Action
                id="demo"
                title={t("体验示例库", "Try demo")}
                icon="BookOpen"
                disabled={!ready() || busy()}
                onPress={demo}
              />
            </View>
            <View class="flex-row items-center">
              <Action
                id="open-file"
                title={t("打开文件…", "Open file…")}
                icon="FileText"
                onPress={pickFile}
                disabled={!ready()}
              />
              <Action
                id="connect"
                title={t("连接数据源", "Connect sources")}
                icon="Plug"
                onPress={() => sheet.set("settings")}
              />
            </View>
            <If when={progress()}>
              <Hint text={progress()} />
            </If>
          </View>
          <View class="w-px bg-border" />
          <View class="h-[272px] flex-1 gap-3 py-4">
            <Text class="text-[14px] font-semibold text-secondary-foreground">{t("最近打开", "Recent folders")}</Text>
            <If
              when={recent().length}
              else={
                <View class="flex-1 items-center justify-center gap-3 rounded-xl bg-muted px-4">
                  <Icon name="Files" size={27} color={token("primary")} />
                  <Hint text={t("将文件或文件夹拖到这里打开", "Drop files or a folder here to open")} />
                </View>
              }
            >
              <Recent />
            </If>
          </View>
        </View>
      </View>
      <View class="h-10 items-center justify-center">
        <Hint text={t("NSH 实验版  ·  更改会保存至原文件", "NSH experiment  ·  Edits save to the original files")} />
      </View>
    </View>
  );
}
