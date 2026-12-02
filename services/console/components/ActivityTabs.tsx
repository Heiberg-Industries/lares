"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import styles from "./ActivityTabs.module.css";

export const ACTIVITY_TABS = [
  { href: "/activity/permission-checks", label: "Permission checks" },
  { href: "/activity/alerts", label: "Alerts" },
];

export function ActivityTabs() {
  const pathname = usePathname();
  return (
    <nav aria-label="Activity" className={styles.tabs}>
      {ACTIVITY_TABS.map(({ href, label }) => {
        const active = pathname === href || pathname.startsWith(`${href}/`);
        return <Link key={href} href={href} className={styles.tab} aria-current={active ? "page" : undefined}>{label}</Link>;
      })}
    </nav>
  );
}
