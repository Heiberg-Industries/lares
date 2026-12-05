// services/box/bin/export-person.ts — the read-only twin of bin/erase-person.ts.
//
// THERE IS NO `--apply`. An export changes nothing: it reads the database, reads the vaults, and
// writes files into a directory of its own. So unlike the erase next to it, this command always
// runs for real — a "practice export" would be a report about files nobody can read, which is
// less useful than the files themselves.
//
// Run with:
//   pnpm -C services/box run export-person -- <who> --out /var/tmp/their-export
//   pnpm -C services/box run export-person -- <who> --out <dir> --vault /srv/brain --vault /srv/atlas
//
// <who> is whatever you have: the person's id in the register, an old chat handle, an email
// address. Anybody the register does not hold is refused — this exports what an installation
// holds about its MEMBERS, never about a third party somebody's notes happen to mention.
//
// WHY THIS TALKS IN FULL SENTENCES, like erase-person.ts and migrate.ts next to it: whoever reads
// this output is handing somebody a copy of everything about them, and is not necessarily a
// developer. `main` never throws.

import { operatorPoolFromFile } from "../lib/db.js";
import { exportPerson, renderExportReport } from "../lib/export-person.js";
import { exportRoomSpeaker, renderRoomSpeakerExport, ROOM_SPEAKER_HELP } from "../lib/room-speaker.js";
import type { Pool } from "pg";

export interface ParsedExportArgs {
  person?: string;
  outDir?: string;
  help: boolean;
  vaults: string[];
  operatorPasswordFile?: string;
  /** `<door>:<workspace>:<id>`: someone who is not a member and spoke in a shared room. */
  roomSpeaker?: string;
}

const HELP_TEXT = [
  "pnpm -C services/box run export-person -- <who> --out <dir> --operator-password-file <path> [--vault <path> ...] [--help]",
  "",
  "Writes out everything this installation holds about one of its members: one file per place in",
  "the database, plus their notes from every vault given, plus a manifest. Saved sign-ins are",
  "never written — they are secrets, and the report says where one was held back.",
  "",
  "  <who>          The person: their id in the register, an old chat handle, or an email address.",
  "  --out <dir>    Where to write the export. Created for you, readable only by you, and it must",
  "                 not already have anything in it.",
  "  --vault <path> A vault to also read, on this filesystem. Repeatable. Without at least one, no",
  "                 notes are read at all, and the report says so.",
  "  --operator-password-file <path>  Required absolute path to the protected host-only database",
  "                 operator credential. It is used only for this offline export command.",
  "  --room-speaker <door:workspace:id>  Export, instead, what someone who is NOT a member said in a shared",
  "                 room (for example slack:T0WORKSPACE:U0PERSON). Takes no <who> and no --vault.",
  "  --help         Show this message.",
  "",
  "Exit codes:",
  "  0   written.",
  "  1   refused. Nothing was written. The message above says what to fix.",
].join("\n");

/** Refuses an unknown flag rather than ignoring it, the same rule erase-person.ts follows: a
 *  misread flag here is an export written somewhere nobody meant it to go. */
export function parseArgs(argv: readonly string[]): ParsedExportArgs {
  let person: string | undefined;
  let outDir: string | undefined;
  let help = false;
  const vaults: string[] = [];
  let operatorPasswordFile: string | undefined;
  let roomSpeaker: string | undefined;

  const valueAfter = (argv_: readonly string[], i: number, flag: string, example: string): string => {
    const value = argv_[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`export-person: ${flag} needs a path, e.g. ${flag} ${example}`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    // `pnpm run <script> -- <args>` hands the bare separator through; it carries no meaning.
    if (arg === "--") continue;
    if (arg === "--help") help = true;
    else if (arg === "--room-speaker") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`export-person: --room-speaker needs a name. ${ROOM_SPEAKER_HELP}`);
      roomSpeaker = value;
      i += 1;
    } else if (arg === "--out") {
      outDir = valueAfter(argv, i, "--out", "/var/tmp/their-export");
      i += 1;
    } else if (arg === "--vault") {
      vaults.push(valueAfter(argv, i, "--vault", "/srv/brain"));
      i += 1;
    } else if (arg === "--operator-password-file") {
      const value = valueAfter(argv, i, "--operator-password-file", "/etc/lares/operator/database-password");
      if (!value.startsWith("/")) throw new Error("export-person: --operator-password-file must be an absolute path");
      operatorPasswordFile = value;
      i += 1;
    } else if (arg.startsWith("--")) {
      throw new Error(
        `export-person: unknown flag "${arg}". Known flags: --out · --vault · --operator-password-file · --room-speaker · --help`,
      );
    } else if (person === undefined) person = arg;
    else {
      throw new Error(
        `export-person: this command exports one person at a time, and "${person}" was already ` +
          `given. Run it again for "${arg}" separately.`,
      );
    }
  }

  if (roomSpeaker !== undefined && (person !== undefined || vaults.length > 0)) {
    throw new Error("export-person: --room-speaker exports someone who is not a member and takes no <who> and no --vault. Run the member export separately.");
  }
  return {
    ...(roomSpeaker !== undefined ? { roomSpeaker } : {}),
    ...(person !== undefined ? { person } : {}),
    ...(outDir !== undefined ? { outDir } : {}),
    help,
    vaults,
    ...(operatorPasswordFile !== undefined ? { operatorPasswordFile } : {}),
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Exported so a test can drive it without spawning a process — erase-person.ts's shape. */
export async function main(
  argv: readonly string[],
  deps: { db: Pool; out: (s: string) => void },
): Promise<number> {
  let args: ParsedExportArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    deps.out(messageOf(err));
    return 1;
  }

  if (args.help) {
    deps.out(HELP_TEXT);
    return 0;
  }
  if (args.roomSpeaker !== undefined) {
    if (!args.outDir) {
      deps.out("export-person: say where to write it, with --out <dir>. \n\n" + HELP_TEXT);
      return 1;
    }
    try {
      const report = await exportRoomSpeaker(deps.db, { speaker: args.roomSpeaker, outDir: args.outDir });
      deps.out(renderRoomSpeakerExport(report));
      return report.refusals.length > 0 ? 1 : 0;
    } catch (err) {
      deps.out(`This export stopped, because the database could not be reached or answered unexpectedly: ${messageOf(err)}`);
      return 1;
    }
  }
  if (!args.person) {
    deps.out("export-person: say who. \n\n" + HELP_TEXT);
    return 1;
  }
  if (!args.outDir) {
    deps.out("export-person: say where to write it, with --out <dir>. \n\n" + HELP_TEXT);
    return 1;
  }

  let report;
  try {
    report = await exportPerson(deps.db, {
      person: args.person,
      outDir: args.outDir,
      vaults: args.vaults,
    });
  } catch (err) {
    deps.out(
      "This export stopped, because the database could not be reached or answered " +
        `unexpectedly: ${messageOf(err)}`,
    );
    return 1;
  }

  deps.out(renderExportReport(report));
  return report.refusals.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const argv=process.argv.slice(2);
  let parsed:ParsedExportArgs;
  try { parsed=parseArgs(argv); }
  catch(err) { process.stdout.write(messageOf(err)+"\n");process.exit(1); }
  if(parsed.help){
    main(argv,{db:{} as Pool,out:(s)=>process.stdout.write(s+"\n")}).then(code=>process.exit(code));
  }else if(!parsed.operatorPasswordFile){
    process.stdout.write("export-person: --operator-password-file <absolute-path> is required for offline database access. Nothing was written.\n");
    process.exit(1);
  }else{
    void (async()=>{
      let db:Pool|undefined;
      try{
        const {loadKeeperConfig}=await import('../../keeper/lib/config.js');
        const config=loadKeeperConfig();
        db=await operatorPoolFromFile(parsed.operatorPasswordFile!,config.db);
        process.exitCode=await main(argv,{db,out:(s)=>process.stdout.write(s+"\n")});
      }catch(err){process.stdout.write(messageOf(err)+"\n");process.exitCode=1;}
      finally{await db?.end().catch(()=>undefined);}
    })();
  }
}
