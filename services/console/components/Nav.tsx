"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ComponentType } from "react";
import {
  House,
  Inbox,
  MessageSquareText,
  Activity,
  Bot,
  PenLine,
  Brain,
  Library,
  CalendarDays,
  ListChecks,
  CircleUserRound,
  UserRound,
  IdCard,
  Plug,
  Settings2,
  UsersRound,
  Tags,
  KeyRound,
  Database,
  Clock,
  Route,
  DatabaseBackup,
  RefreshCw,
  ChevronDown,
  ArrowLeft,
  Settings,
  SunMoon,
  LogOut,
} from "@lares/ui/icons";
import { Mark } from "@lares/ui/patterns";
import { Badge } from "@lares/ui/primitives/badge";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@lares/ui/primitives/sidebar";
import { ThemeControl, useConsoleTheme } from "./ThemeControl";
import { InboxDot } from "./InboxDot";
import styles from "./AppShell.module.css";

type Icon = ComponentType<{ "aria-hidden"?: boolean | "true" | "false" }>;
/** Who may open a page. The page decides for itself (lib/auth.ts, requirePage); a test keeps this equal to what it says. */
export type PageLevel = "member" | "admin" | "owner";
/** A page in a menu. Its address reads like its words. */
export type MenuPage = { href: string; label: string; Icon: Icon; level: PageLevel };
/** A page that is announced but not built yet: greyed, with a "Coming" tag, plain text. Shown to the owner only.
    When one ships, delete it here and add it as a MenuPage with an address. */
export type ComingPage = { coming: string; Icon: Icon };
/** A small heading inside a group, for the entries under it. */
export type SubHeading = { heading: string };
export type SettingsItem = MenuPage | ComingPage | SubHeading;
/** A group of settings pages under one label. A folded group opens when clicked. */
export type SettingsGroup = { label: string; folded?: boolean; items: SettingsItem[] };

const isPage = (item: SettingsItem): item is MenuPage => "href" in item;
const isComing = (item: SettingsItem): item is ComingPage => "coming" in item;

/** The main menu, for daily use. */
export const MAIN_MENU: MenuPage[] = [
  { href: "/", label: "Home", Icon: House, level: "admin" },
  { href: "/chat", label: "Chat", Icon: MessageSquareText, level: "member" },
  { href: "/reviews", label: "Reviews", Icon: Inbox, level: "admin" },
  { href: "/activity", label: "Activity", Icon: Activity, level: "admin" },
];

/** Settings: a page of its own, with its own left menu. */
export const SETTINGS_MENU: SettingsGroup[] = [
  { label: "You", items: [
    { href: "/settings/profile", label: "Profile", Icon: IdCard, level: "admin" },
    { href: "/settings/your-accounts", label: "Your accounts", Icon: CircleUserRound, level: "member" },
    { href: "/settings/account", label: "Account", Icon: UserRound, level: "member" },
  ] },
  { label: "Your agent", items: [
    { href: "/settings/personality", label: "Personality", Icon: Bot, level: "admin" },
    { href: "/settings/writing-style", label: "Writing style", Icon: PenLine, level: "admin" },
    { href: "/settings/memory", label: "Memory", Icon: Brain, level: "admin" },
    { coming: "Knowledge", Icon: Library },
    { heading: "What it does" },
    { href: "/settings/deadlines", label: "Deadlines", Icon: CalendarDays, level: "admin" },
    { href: "/settings/meetings", label: "Meetings", Icon: ListChecks, level: "admin" },
  ] },
  { label: "Connections", items: [
    { href: "/settings/connections", label: "Connections", Icon: Plug, level: "admin" },
  ] },
  { label: "Business", items: [
    { href: "/settings/general", label: "General", Icon: Settings2, level: "owner" },
    { href: "/settings/members", label: "Members", Icon: UsersRound, level: "owner" },
    { coming: "Brands", Icon: Tags },
  ] },
  { label: "Advanced", folded: true, items: [
    { href: "/settings/models-and-keys", label: "Models and keys", Icon: KeyRound, level: "owner" },
    { href: "/settings/business-data-and-crm", label: "Business data and CRM", Icon: Database, level: "owner" },
    { href: "/settings/quiet-hours-and-delivery", label: "Quiet hours and delivery", Icon: Clock, level: "admin" },
    { href: "/settings/alert-routing", label: "Alert routing", Icon: Route, level: "admin" },
    { href: "/settings/backups", label: "Backups", Icon: DatabaseBackup, level: "owner" },
    { href: "/settings/updates", label: "Updates", Icon: RefreshCw, level: "owner" },
  ] },
];

/** Which menu a person gets. The console works it out from who is signed in (lib/auth.ts, consoleLevel). */
export type MenuLevel = "owner" | "admin" | "member";
const RANK: Record<PageLevel, number> = { member: 0, admin: 1, owner: 2 };
const may = (level: MenuLevel, page: MenuPage) => RANK[level] >= RANK[page.level];

/** The pages of the main menu a person may open. A member sees Chat. */
export const mainMenuFor = (level: MenuLevel): MenuPage[] => MAIN_MENU.filter((page) => may(level, page));

/** The settings menu a person gets: the pages they may open, in order; a group left without pages is dropped.
    Coming entries show to the owner only. */
export function settingsMenuFor(level: MenuLevel): SettingsGroup[] {
  return SETTINGS_MENU
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => (isPage(item) ? may(level, item) : isComing(item) ? level === "owner" : true)),
    }))
    .map((group) => ({ ...group, items: dropOrphanHeadings(group.items) }))
    .filter((group) => group.items.some(isPage));
}
/** A heading with no page after it is dropped. */
function dropOrphanHeadings(items: SettingsItem[]): SettingsItem[] {
  return items.filter((item, i) => !("heading" in item) || items.slice(i + 1).some((next) => !("heading" in next) && isPage(next)));
}

/** Every page a person may open from Settings: the first of them is where the gear leads. */
export const settingsPagesFor = (level: MenuLevel): MenuPage[] => settingsMenuFor(level).flatMap((group) => group.items.filter(isPage));

/** The pages only the owner may open. An admin's menu is the owner's without them. The pages decide
    for themselves who gets in (lib/auth.ts); a test keeps this list equal to what they say. */
export const OWNER_ONLY_PAGES = SETTINGS_MENU.flatMap((group) => group.items.filter(isPage)).filter((page) => page.level === "owner").map((page) => page.href);

/** The one current menu page for an address: the page whose address is the longest match. */
export function currentHref(pathname: string, pages: MenuPage[]): string | null {
  let best: string | null = null;
  for (const { href } of pages) {
    const match = href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
    if (match && (best === null || href.length > best.length)) best = href;
  }
  return best;
}

export function Nav({ level, person }: { level: MenuLevel; person?: string | null }) {
  const owner = level === "owner";
  const pathname = usePathname();
  const theme = useConsoleTheme();
  const [open, setOpen] = useState(false);
  const inSettings = pathname === "/settings" || pathname.startsWith("/settings/");
  const home = level === "member" ? "/chat" : "/";
  const main = mainMenuFor(level);
  const groups = settingsMenuFor(level);
  const pages = inSettings ? settingsPagesFor(level) : main;
  const current = currentHref(pathname, pages);
  const close = () => setOpen(false);
  const link = ({ href, label, Icon }: MenuPage) => (
    <SidebarMenuItem key={href}>
      <SidebarMenuButton asChild isActive={current === href}>
        <Link href={href} onClick={close} aria-current={current === href ? "page" : undefined}>
          <Icon aria-hidden="true" />
          <span>{label}</span>
          {owner && href === "/chat" && <InboxDot />}
        </Link>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
  const coming = ({ coming: label, Icon }: ComingPage) => (
    <SidebarMenuItem key={label}>
      <SidebarMenuButton disabled>
        <Icon aria-hidden="true" />
        <span>{label}</span>
        <SidebarMenuBadge>Coming</SidebarMenuBadge>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
  const item = (entry: SettingsItem) => isPage(entry) ? link(entry) : isComing(entry) ? coming(entry) : (
    <li key={entry.heading} data-slot="sidebar-subheading" className={styles.subheading}>{entry.heading}</li>
  );
  const body = inSettings ? (
    <nav aria-label="Settings navigation" className={styles.groups}>
      <SidebarGroup>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton asChild>
              <Link href={home} onClick={close}>
                <ArrowLeft aria-hidden="true" />
                <span>Back to Lares</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarGroup>
      {groups.map((group) => group.folded
        ? <FoldedGroup key={group.label} group={group} current={current} render={item} />
        : (
          <SidebarGroup key={group.label}>
            <SidebarGroupLabel asChild><p>{group.label}</p></SidebarGroupLabel>
            <SidebarMenu>{group.items.map(item)}</SidebarMenu>
          </SidebarGroup>
        ))}
    </nav>
  ) : (
    <nav aria-label="Console navigation" className={styles.groups}>
      <SidebarGroup><SidebarMenu>{main.map(link)}</SidebarMenu></SidebarGroup>
    </nav>
  );
  const contents = (
    <>
      <SidebarHeader>
        <Link className={styles.brand} href={home} onClick={close}>
          <Mark />
          lares
        </Link>
        <Link className={styles.alpha} href="/open-alpha" onClick={close} aria-label="Open alpha: who Lares is for, what to expect, how to report a problem">
          <Badge variant="info" dot={false}>Open alpha</Badge>
        </Link>
      </SidebarHeader>
      <SidebarContent>{body}</SidebarContent>
      <SidebarFooter>
        <SidebarGroup>
          <SidebarMenu>
            <SidebarMenuItem className={styles.personRow}>
              <p data-slot="person" className={styles.person}>{person || "Signed in"}</p>
              <Link className={styles.gear} href="/settings" onClick={close} aria-label="Settings">
                <Settings aria-hidden="true" />
              </Link>
            </SidebarMenuItem>
            <SidebarMenuItem className={styles.appearance}>
              <span className={styles.appearanceLabel}>
                <SunMoon aria-hidden="true" />
                Appearance
              </span>
              <ThemeControl {...theme} />
            </SidebarMenuItem>
            <SidebarMenuItem>
              <form action="/api/auth/logout" method="post">
                <SidebarMenuButton type="submit">
                  <LogOut aria-hidden="true" />
                  <span>Sign out</span>
                </SidebarMenuButton>
              </form>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
      </SidebarFooter>
    </>
  );
  return (
    <SidebarProvider openMobile={open} onOpenMobileChange={setOpen}>
      <Sidebar label={inSettings ? "Settings navigation" : "Console navigation"}>{contents}</Sidebar>
      <div className={styles.mobileBar}>
        <Link className={styles.brand} href={home}>
          <Mark />
          lares
        </Link>
        <SidebarTrigger aria-label="Open navigation" />
      </div>
    </SidebarProvider>
  );
}

/** A group that stays folded until clicked. It starts open when the current page is inside it. */
function FoldedGroup({ group, current, render }: { group: SettingsGroup; current: string | null; render: (entry: SettingsItem) => React.ReactNode }) {
  const holdsCurrent = group.items.some((entry) => isPage(entry) && entry.href === current);
  const [open, setOpen] = useState(holdsCurrent);
  // The menu stays mounted while people move between pages, so open the group when the page moves into it.
  const [wasHolding, setWasHolding] = useState(holdsCurrent);
  if (holdsCurrent !== wasHolding) {
    setWasHolding(holdsCurrent);
    if (holdsCurrent) setOpen(true);
  }
  const id = `fold-${group.label.toLowerCase().replace(/\W+/g, "-")}`;
  return (
    <SidebarGroup>
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
            <ChevronDown aria-hidden="true" className={open ? undefined : styles.folded} />
            <span>{group.label}</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
      {open && <SidebarMenu id={id}>{group.items.map(render)}</SidebarMenu>}
    </SidebarGroup>
  );
}
