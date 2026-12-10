import { BookOpen, LayoutList, Plus, type LucideIcon } from "lucide-react";

export interface NavigationItemSpec {
  label: string;
  active: boolean;
  href: "/" | "/new" | "/docs";
  icon: LucideIcon;
}

export function sandNavigationItems(path: string): NavigationItemSpec[] {
  return [
    { label: "Sessions", active: path === "/" || path.startsWith("/s/"), href: "/", icon: LayoutList },
    { label: "New chat", active: path === "/new", href: "/new", icon: Plus },
    { label: "Docs", active: path === "/docs" || path.startsWith("/docs/"), href: "/docs", icon: BookOpen },
  ];
}
