import React from "react";
import styles from "./ComingSoonTiles.module.css";

const TILES = [
  { title: "Signals", words: "What your agent is watching" },
  { title: "Cost", words: "This month" },
  { title: "Activity", words: "This week" },
] as const;

/** Greyed places for the dashboard numbers still to come. They show nothing and go nowhere. */
export function ComingSoonTiles() {
  return (
    <ul className={styles.tiles} aria-label="Coming soon">
      {TILES.map((tile) => (
        <li key={tile.title} className={styles.tile} aria-disabled="true">
          <span className={styles.title}>{tile.title}</span>
          <span className="lares-muted">{tile.words}</span>
          <span className={`lares-muted ${styles.soon}`}>Coming soon</span>
        </li>
      ))}
    </ul>
  );
}
