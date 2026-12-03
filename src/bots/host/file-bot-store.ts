import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ENTRY_ID } from "../../agent-entries.js";
import {
  BotStoreError,
  botStoreKeys,
  canonicalJson,
  proposalDigest,
  sdkBotRoot,
  type BotChange,
  type BotSnapshot,
  type BotStore,
  type HistoryRow,
  type ImportedRoutine,
  type Proposal,
  type ProposalKind,
  type StoredBot,
  type WriteOptions,
} from "../core/bot-store.js";
import { cleanSoulText, parseCharter, type Charter } from "../core/charter.js";
import { validateRoutine, type BotRoutine } from "../core/bot-routines.js";

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const PROPOSAL_ID = /^[a-f0-9]{16,64}$/;

interface CharterFile {
  charter: Omit<Charter, "soul">;
  version: number;
  updatedBy: string;
  updatedAt: string;
}

const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
/** Emails compare without regard to case: a verified Slack email may differ in case from the address in the charter. */
const sameEmail = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
const lower = (values: readonly string[]) => values.map((value) => value.toLowerCase());

export interface FileBotStoreOptions {
  /** Emails that may change a bot's `owner` or `senders`, and only through a `factory` change (M4.5). */
  creators?: readonly string[];
  now?: () => Date;
  /** Event names a bot's profile lists (n11); a routine's event must be the bot's own or one of these. */
  profileEvents?: (bot: string) => ReadonlySet<string>;
}

/**
 * The bot store on the SDK host: `<stateRoot>/bots/<id>/host/…` (DESIGN-v4 §5). Files are 0600 and folders 0700, as the
 * Slack store's. A session reaches only `bots/<bot>/state/` (run-state keys; `marshal.bots.state.*`), never this folder.
 *
 * A write is a compare-and-set on the version: `host/history/<version>.json` is created exclusively first (so two writers,
 * even in two processes, cannot both win a version), then the soul and `charter.json` (the commit) are replaced by
 * temp-file-and-rename. A crash between the two leaves a history row ahead of `charter.json`; the next read finishes it
 * from the row's `after`.
 */
export class FileBotStore implements BotStore {
  private readonly creators: ReadonlySet<string>;
  private readonly now: () => Date;
  private readonly profileEvents: (bot: string) => ReadonlySet<string>;

  constructor(
    readonly stateRoot: string,
    options: FileBotStoreOptions = {},
  ) {
    this.creators = new Set(lower(options.creators ?? []));
    this.now = options.now ?? (() => new Date());
    this.profileEvents = options.profileEvents ?? (() => new Set());
  }

  private root(bot: string): string {
    if (!ENTRY_ID.test(bot)) throw new BotStoreError("invalid", `"${bot}" is not a bot id.`);
    return sdkBotRoot(this.stateRoot, bot);
  }

  private file(bot: string, key: string): string {
    return path.join(this.root(bot), ...key.split("/"));
  }

  private readJson<T>(file: string): T | undefined {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new BotStoreError("invalid", `${file}: not readable JSON.`);
    }
  }

  private replace(file: string, text: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
    const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      const handle = fs.openSync(temporary, "w", FILE_MODE);
      try {
        fs.writeFileSync(handle, text, "utf8");
        fs.fsyncSync(handle);
      } finally {
        fs.closeSync(handle);
      }
      fs.renameSync(temporary, file);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
  }

  /**
   * Creates a file that must not exist, whole or not at all: the text goes to a temp file in the same folder and is flushed,
   * then `link` puts it at the final name atomically and fails with EEXIST when another writer got there first (this is
   * what decides a race). A crash leaves at most a stray `.tmp` file, which nothing reads. Returns false when the file exists.
   */
  private create(file: string, text: string): boolean {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
    const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      const handle = fs.openSync(temporary, "wx", FILE_MODE);
      try {
        fs.writeFileSync(handle, text, "utf8");
        fs.fsyncSync(handle);
      } finally {
        fs.closeSync(handle);
      }
      fs.linkSync(temporary, file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  private commit(bot: string, row: HistoryRow): void {
    const keys = botStoreKeys(bot);
    this.replace(this.file(bot, keys.soul), row.after.soul);
    const content: CharterFile = { charter: row.after.charter, version: row.version, updatedBy: row.by, updatedAt: row.at };
    this.replace(this.file(bot, keys.charter), `${JSON.stringify(content, null, 1)}\n`);
  }

  read(bot: string): StoredBot | undefined {
    const keys = botStoreKeys(bot);
    const current = this.readJson<CharterFile>(this.file(bot, keys.charter));
    const version = current?.version ?? 0;
    // A history row one ahead of charter.json is a write that won its version and crashed before the commit: finish it.
    let ahead: HistoryRow | undefined;
    try {
      ahead = this.readJson<HistoryRow>(this.file(bot, keys.history(version + 1)));
    } catch {
      // A row that does not parse never won its version (rows are created whole); it must not make the store unreadable.
      ahead = undefined;
    }
    if (ahead) {
      this.commit(bot, ahead);
      return this.snapshotOf(ahead.after, ahead.version, ahead.by, ahead.at);
    }
    if (!current) return undefined;
    let soul = "";
    try {
      soul = fs.readFileSync(this.file(bot, keys.soul), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return this.snapshotOf({ charter: current.charter, soul }, current.version, current.updatedBy, current.updatedAt);
  }

  private snapshotOf(snapshot: BotSnapshot, version: number, updatedBy: string, updatedAt: string): StoredBot {
    return { charter: snapshot.charter, soul: snapshot.soul, version, updatedBy, updatedAt };
  }

  write(bot: string, change: BotChange, options: WriteOptions): HistoryRow {
    const before = this.read(bot);
    const currentVersion = before?.version ?? 0;
    if (options.expectedVersion !== currentVersion) {
      throw new BotStoreError("conflict", `${bot} is at version ${currentVersion}, not ${options.expectedVersion}: read it again and write on top of that.`);
    }
    const charter = change.charter ? this.checked(bot, change.charter) : before?.charter;
    if (!charter) throw new BotStoreError("invalid", `${bot} has no charter yet: the first write must carry one.`);
    if (charter.id !== bot) throw new BotStoreError("invalid", `The charter is for "${charter.id}", not "${bot}".`);
    let soul = before?.soul ?? "";
    if (change.soul !== undefined) {
      const cleaned = cleanSoulText(change.soul);
      if (!cleaned.ok) throw new BotStoreError("invalid", `soul: ${cleaned.reason}.`);
      soul = cleaned.text;
    }
    if (before && (!sameEmail(before.charter.owner, charter.owner) || !same(lower(before.charter.senders), lower(charter.senders)))) {
      const allowed = options.source.kind === "factory" && this.creators.has(options.by.toLowerCase());
      if (!allowed) throw new BotStoreError("refused", `owner and senders change only through the factory, by an allowlisted creator (not "${options.by}" through ${options.source.kind}).`);
    }
    const version = currentVersion + 1;
    const row: HistoryRow = {
      version,
      by: options.by,
      at: this.now().toISOString(),
      source: options.source,
      before: before ? { charter: before.charter, soul: before.soul } : null,
      after: { charter, soul },
    };
    if (!this.create(this.file(bot, botStoreKeys(bot).history(version)), `${JSON.stringify(row, null, 1)}\n`)) {
      throw new BotStoreError("conflict", `${bot} version ${version} was written by another writer: read it again.`);
    }
    this.commit(bot, row);
    return row;
  }

  /** The charter as the store keeps it: validated, with no soul text of its own. */
  private checked(bot: string, charter: Omit<Charter, "soul"> | Charter): Omit<Charter, "soul"> {
    const parsed = parseCharter({ ...charter, soul: undefined });
    const { soul: _soul, ...rest } = parsed;
    if (rest.id !== bot) throw new BotStoreError("invalid", `The charter is for "${rest.id}", not "${bot}".`);
    return rest;
  }

  history(bot: string): HistoryRow[] {
    const directory = this.file(bot, "host/history");
    let names: string[];
    try {
      names = fs.readdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return names
      .filter((name) => /^\d+\.json$/.test(name))
      .map((name) => Number(name.slice(0, -".json".length)))
      .sort((left, right) => left - right)
      .map((version) => this.readJson<HistoryRow>(this.file(bot, botStoreKeys(bot).history(version)))!)
      .filter((row) => row !== undefined);
  }

  propose(bot: string, input: { kind: ProposalKind; after: unknown; why: string; by: string }): Proposal {
    const current = this.read(bot);
    if (!current) throw new BotStoreError("not-found", `${bot} has no charter.`);
    if (!["soul", "kpi", "charter", "routine"].includes(input.kind)) throw new BotStoreError("invalid", `Unknown proposal kind "${String(input.kind)}".`);
    const after = this.normalized(bot, current, input.kind, input.after);
    const id = randomBytes(12).toString("hex");
    const proposal: Proposal = {
      id,
      kind: input.kind,
      after,
      why: input.why,
      by: input.by,
      digest: proposalDigest(after),
      baseVersion: current.version,
      status: "open",
      createdAt: this.now().toISOString(),
    };
    if (!this.create(this.file(bot, botStoreKeys(bot).proposal(id)), `${JSON.stringify(proposal, null, 1)}\n`)) throw new BotStoreError("conflict", "A proposal with that id exists.");
    return proposal;
  }

  /**
   * The value a proposal pins: cleaned and validated now, so the card shows exactly what Apply writes, and a value that could
   * never apply is refused at propose time (n3).
   */
  private normalized(bot: string, current: StoredBot, kind: ProposalKind, after: unknown): unknown {
    try {
      switch (kind) {
        case "soul": {
          const cleaned = cleanSoulText(after);
          if (!cleaned.ok) throw new BotStoreError("invalid", `soul: ${cleaned.reason}.`);
          return cleaned.text;
        }
        case "kpi":
          return this.checked(bot, { ...current.charter, kpis: after as Charter["kpis"] }).kpis;
        case "charter":
          return this.checked(bot, after as Charter);
        case "routine": {
          const checked = this.checkedRoutine(bot, after);
          return checked;
        }
        default:
          return after;
      }
    } catch (error) {
      if (error instanceof BotStoreError) throw error;
      throw new BotStoreError("invalid", error instanceof Error ? error.message : String(error));
    }
  }

  readProposal(bot: string, id: string): Proposal | undefined {
    if (!PROPOSAL_ID.test(id)) return undefined;
    return this.readJson<Proposal>(this.file(bot, botStoreKeys(bot).proposal(id)));
  }

  /**
   * Writes exactly the stored value of a proposal the owner clicked. The V4 click handler checks the verified Slack email
   * first; `clicker` is checked here again, so a caller that skipped it still cannot apply as someone else.
   */
  apply(bot: string, proposalId: string, digest: string, options: { clicker: string }): HistoryRow {
    const current = this.read(bot);
    if (!current) throw new BotStoreError("not-found", `${bot} has no charter.`);
    const proposal = this.readProposal(bot, proposalId);
    if (!proposal) throw new BotStoreError("not-found", `${bot} has no proposal ${proposalId}.`);
    if (proposal.status !== "open") throw new BotStoreError("refused", `Proposal ${proposalId} is already ${proposal.status}.`);
    if (digest !== proposal.digest || proposalDigest(proposal.after) !== proposal.digest) throw new BotStoreError("refused", `Proposal ${proposalId}: the digest does not match the stored text, so it is not applied.`);
    if (!sameEmail(options.clicker, current.charter.owner)) throw new BotStoreError("refused", `Only the bot's owner applies a proposal (not "${options.clicker}").`);
    if (proposal.kind === "routine") throw new BotStoreError("refused", "A routine proposal is applied with applyRoutine.");
    if (proposal.baseVersion !== current.version) throw new BotStoreError("conflict", `Proposal ${proposalId} was made on version ${proposal.baseVersion}; ${bot} is at ${current.version}.`);
    const change = this.changeOf(current, proposal);
    const row = this.write(bot, change, { expectedVersion: proposal.baseVersion, by: options.clicker, source: { kind: "click", proposalId } });
    this.replace(this.file(bot, botStoreKeys(bot).proposal(proposalId)), `${JSON.stringify({ ...proposal, status: "applied", appliedVersion: row.version }, null, 1)}\n`);
    return row;
  }

  /** The owner's click on a routine card: writes `host/routines/<rid>.json` exactly as pinned. A routine is not a charter version, so the base version is not compared. */
  applyRoutine(bot: string, proposalId: string, digest: string, options: { clicker: string }): BotRoutine {
    const current = this.read(bot);
    if (!current) throw new BotStoreError("not-found", `${bot} has no charter.`);
    const proposal = this.readProposal(bot, proposalId);
    if (!proposal || proposal.kind !== "routine") throw new BotStoreError("not-found", `${bot} has no routine proposal ${proposalId}.`);
    if (proposal.status !== "open") throw new BotStoreError("refused", `Proposal ${proposalId} is already ${proposal.status}.`);
    if (digest !== proposal.digest || proposalDigest(proposal.after) !== proposal.digest) throw new BotStoreError("refused", `Proposal ${proposalId}: the digest does not match the stored text, so it is not applied.`);
    if (!sameEmail(options.clicker, current.charter.owner)) throw new BotStoreError("refused", `Only the bot's owner applies a proposal (not "${options.clicker}").`);
    const routine = this.checkedRoutine(bot, proposal.after);
    this.writeRoutine(bot, routine);
    this.replace(this.file(bot, botStoreKeys(bot).proposal(proposalId)), `${JSON.stringify({ ...proposal, status: "applied", appliedVersion: current.version }, null, 1)}\n`);
    return routine;
  }

  /** A routine record as the store accepts it: the draft rules and limits (count, fires a day, an hour between slots, own events) hold again here. */
  private checkedRoutine(bot: string, value: unknown): BotRoutine {
    const draft = (value && typeof value === "object" ? value : {}) as Partial<BotRoutine>;
    const checked = validateRoutine(draft as never, { bot, profileEvents: this.profileEvents(bot), existingIds: this.readRoutines(bot).map((routine) => routine.id) });
    if (!checked.ok) throw new BotStoreError("invalid", `routine: ${checked.reason}`);
    return { ...checked.routine, ...(draft.paused ? { paused: true } : {}), by: typeof draft.by === "string" ? draft.by : "bot", at: typeof draft.at === "string" ? draft.at : this.now().toISOString(), version: 1 };
  }

  /** Writes (or replaces) one routine file; the record is checked first. */
  writeRoutine(bot: string, routine: BotRoutine): BotRoutine {
    const checked = this.checkedRoutine(bot, routine);
    this.replace(this.file(bot, botStoreKeys(bot).routine(checked.id)), `${JSON.stringify(checked, null, 1)}\n`);
    return checked;
  }

  deleteRoutine(bot: string, id: string): boolean {
    if (!ENTRY_ID.test(id)) return false;
    try {
      fs.unlinkSync(this.file(bot, botStoreKeys(bot).routine(id)));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  /** Every routine of the bot, imported ones included (an imported record gets `by: "import"`). */
  readRoutines(bot: string): BotRoutine[] {
    return this.routines(bot).map((record) => ({ ...(record as unknown as BotRoutine), by: (record as { by?: string }).by ?? "import", at: (record as { at?: string }).at ?? "" }));
  }

  /** The owner's "Not yet": closes an open proposal without writing the bot. Same owner check and digest pin as apply. */
  decline(bot: string, proposalId: string, options: { clicker: string }): Proposal {
    const current = this.read(bot);
    if (!current) throw new BotStoreError("not-found", `${bot} has no charter.`);
    const proposal = this.readProposal(bot, proposalId);
    if (!proposal) throw new BotStoreError("not-found", `${bot} has no proposal ${proposalId}.`);
    if (proposal.status !== "open") throw new BotStoreError("refused", `Proposal ${proposalId} is already ${proposal.status}.`);
    if (!sameEmail(options.clicker, current.charter.owner)) throw new BotStoreError("refused", `Only the bot's owner declines a proposal (not "${options.clicker}").`);
    const declined: Proposal = { ...proposal, status: "declined" };
    this.replace(this.file(bot, botStoreKeys(bot).proposal(proposalId)), `${JSON.stringify(declined, null, 1)}\n`);
    return declined;
  }

  private changeOf(current: StoredBot, proposal: Proposal): BotChange {
    switch (proposal.kind) {
      case "soul":
        if (typeof proposal.after !== "string") throw new BotStoreError("invalid", "A soul proposal holds the new text.");
        return { soul: proposal.after };
      case "kpi":
        if (!Array.isArray(proposal.after)) throw new BotStoreError("invalid", "A KPI proposal holds the new KPI list.");
        return { charter: { ...current.charter, kpis: proposal.after as Charter["kpis"] } };
      case "charter":
        return { charter: proposal.after as Omit<Charter, "soul"> };
      default:
        throw new BotStoreError("refused", `A ${proposal.kind} proposal is applied by a later step (routines are written by V4).`);
    }
  }

  /** The one-time import's routine files (`host/routines/<rid>.json`), created only if absent. Returns false when one exists. */
  putRoutine(bot: string, routine: ImportedRoutine): boolean {
    if (!ENTRY_ID.test(routine.id)) throw new BotStoreError("invalid", `"${routine.id}" is not a routine id.`);
    return this.create(this.file(bot, botStoreKeys(bot).routine(routine.id)), `${JSON.stringify(routine, null, 1)}\n`);
  }

  routines(bot: string): ImportedRoutine[] {
    const directory = this.file(bot, "host/routines");
    let names: string[];
    try {
      names = fs.readdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return names
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => this.readJson<ImportedRoutine>(path.join(directory, name))!)
      .filter((routine) => routine !== undefined);
  }
}
