import { RotateCw } from "lucide-react";
import { Button } from "./ui/button.tsx";
import { MenuItem, MenuLabel } from "./ui/menu.tsx";
import { hardReload } from "../lib/app-reload.ts";
import { loadedMainScript, mainScriptHash } from "../lib/web-update.ts";

export function AppSettingsFrame({
  appName,
  version,
  baseUrl,
  placement = "settings",
  onClose,
}: {
  appName: string;
  version: string;
  baseUrl: string;
  placement?: "settings" | "menu";
  onClose?: () => void;
}) {
  const buildHash = mainScriptHash(loadedMainScript());

  if (placement === "menu") {
    return (
      <>
        <MenuLabel>{appName}</MenuLabel>
        <div className="px-2 pb-2 text-[11px] text-muted-foreground">App {version}<br />Web build {buildHash ?? "dev"}</div>
        <MenuItem onClick={() => { onClose?.(); void hardReload(baseUrl); }}><RotateCw />Reload app</MenuItem>
      </>
    );
  }

  return (
    <div className="space-y-2">
      <div className="space-y-2 rounded-md border border-border p-3 text-[13px]">
        <div className="flex items-center justify-between gap-3"><span className="text-muted-foreground">App version</span><code className="font-mono">{version}</code></div>
        <div className="flex items-center justify-between gap-3"><span className="text-muted-foreground">Web build</span><code className="font-mono">{buildHash ?? "dev"}</code></div>
      </div>
      <Button size="lg" className="min-h-10 w-full justify-start" onClick={() => void hardReload(baseUrl)}><RotateCw />Reload app</Button>
    </div>
  );
}
