import { LogOut, Monitor, Moon, Settings, Sun, UserRound } from "lucide-react";
import { AppSettingsFrame } from "./app-settings.tsx";
import { Button } from "./ui/button.tsx";
import { Menu, MenuItem, MenuLabel } from "./ui/menu.tsx";
import { setTheme, useTheme, type ThemeChoice } from "../lib/theme.ts";

const THEMES: [ThemeChoice, typeof Monitor, string][] = [
  ["system", Monitor, "System"],
  ["light", Sun, "Light"],
  ["dark", Moon, "Dark"],
];

export function AppMenu({ appName, version, baseUrl, onSettings, onSignOut, accountName }: {
  appName: string;
  version: string;
  baseUrl: string;
  onSettings: () => void;
  onSignOut?: () => void;
  accountName?: string;
}) {
  const { choice } = useTheme();
  return (
    <Menu trigger={({ toggle }) => (
      <Button variant="ghost" size="icon" className="size-11" aria-label={accountName ? `Account menu for ${accountName}` : "Account menu"} title={accountName ?? "Account menu"} onClick={toggle}>
        <UserRound />
      </Button>
    )}>
      {(close) => <>
        <MenuLabel>Theme</MenuLabel>
        {THEMES.map(([value, Icon, label]) => (
          <MenuItem key={value} onClick={() => { close(); setTheme(value); }} hint={choice === value ? "Current" : undefined}>
            <Icon />{label}
          </MenuItem>
        ))}
        <MenuItem onClick={() => { close(); onSettings(); }}><Settings />Settings</MenuItem>
        <AppSettingsFrame appName={appName} version={version} baseUrl={baseUrl} placement="menu" onClose={close} />
        {onSignOut && <MenuItem onClick={() => { close(); onSignOut(); }}><LogOut />Sign out</MenuItem>}
      </>}
    </Menu>
  );
}
