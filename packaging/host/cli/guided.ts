/**
 * `prism setup` with a person at the terminal: the steps are the same (setup.ts), but where one
 * waits for the person, the question is asked here, what they agree to is run here, and the run
 * goes on by itself. Only then: with --json, --dry-run or without a terminal nothing asks anything.
 *
 * What it never does: choose between two Parachutes, or see a password (Parachute's own command
 * asks for it, with this terminal as its own).
 */
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { onlyNeedsApp, type AppStatus } from "./apps";
import { APP_IDS, parseAnswer, type AppId } from "./choice";
import { isEmail } from "./hostenv";

/** The person at the terminal (main.ts makes it; tests answer for them). */
export interface Person {
  say(text: string): void;
  /** One line typed by the person; null when they pressed Ctrl-C or Ctrl-D. */
  ask(question: string): Promise<string | null>;
  /** Run a shell command they can see and answer, with this terminal as its input and output. */
  run(command: string): Promise<number>;
  /** Until the returned function is called: Ctrl-C says this and ends the program. */
  atInterrupt?(text: string): () => void;
}

/** What a waiting step needs, when that is something the guided setup can ask for. */
export type Ask = "owner-email" | "install-parachute" | "admin-password" | "sign-in";

/** The words for a person (never part of --json): "you", not "ask the person". */
export interface ForReader {
  detail?: string;
  next?: string;
  ask?: Ask;
}

export function terminalPerson(): Person {
  let child = false;
  return {
    say: (text) => void process.stderr.write(text + "\n"),
    ask: (question) =>
      new Promise((done) => {
        const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true, historySize: 0 });
        let answer: string | null = null;
        rl.on("SIGINT", () => rl.close());
        rl.on("close", () => {
          if (answer === null) process.stderr.write("\n");
          done(answer);
        });
        rl.question(question, (a) => {
          answer = a.trim();
          rl.close();
        });
      }),
    run: (command) =>
      new Promise((done) => {
        // Ctrl-C reaches the command too: it stops that, not the setup.
        const ignore = () => {};
        process.on("SIGINT", ignore);
        child = true;
        const over = (code: number) => {
          child = false;
          process.off("SIGINT", ignore);
          done(code);
        };
        const end = (code: number) => {
          if (code === 0) return over(0);
          // A password question that was cut off can leave the terminal without echo.
          spawnSync("/bin/stty", ["sane"], { stdio: "inherit" });
          // One Ctrl-C reaches both programs, and ours can come after the command has ended:
          // it is still the same key press, not one that stops the setup.
          setTimeout(() => over(code), 250);
        };
        // pipefail: `curl … | bash` with no network must not look like success.
        const c = spawn("/bin/bash", ["-o", "pipefail", "-c", command], { stdio: ["inherit", process.stderr.fd, process.stderr.fd] });
        c.on("error", () => end(127));
        c.on("close", (code) => end(code ?? 130));
      }),
    atInterrupt(text) {
      const stop = () => {
        if (child) return;
        process.stderr.write("\n" + text + "\n");
        process.exit(130);
      };
      process.on("SIGINT", stop);
      return () => void process.off("SIGINT", stop);
    },
  };
}

/** The first question of a new install. Null = Ctrl-C, or three answers that were not one. */
export async function askApps(person: Person): Promise<AppId[] | null> {
  person.say(
    [
      "",
      "What do you want to use?",
      "",
      ...APP_IDS.map((id, i) => `  ${i + 1}  ${APP_NAMES[id].padEnd(9)}${APP_LINKS[id]!.what}`),
      "",
      "Prism, Comms and Omni share one server, which this sets up on this Mac. Minutes works on its",
      "own. You can add another app later.",
      "",
    ].join("\n"),
  );
  for (let i = 0; i < 3; i++) {
    const a = await person.ask("Type the numbers, like 2 or 2 3, or press Return for all four: ");
    if (a === null) return null;
    const apps = parseAnswer(a);
    if (apps) return apps;
    person.say("Please type numbers from 1 to 4.");
  }
  return null;
}

const yes = (a: string | null) => a !== null && /^y(es)?$/i.test(a);

export interface GuideOptions {
  person: Person;
  /** The pinned install commands and versions (setup.ts keeps them; they are said and run as they are). */
  versions: { hub: string; vault: string };
  setEmail(email: string): void;
  /** Forget the sign-in page that was opened, so that the owner step opens a new one. */
  newSignin(): void;
}

/** Handles a waiting step; true = look at the step again. */
export function guide(o: GuideOptions): (out: { human?: ForReader; commands?: Array<{ run: string }> }) => Promise<boolean> {
  const { person } = o;
  const seen = new Set<Ask>();
  let left = false; // Ctrl-C at a question: nothing more is asked in this run.
  return async (out) => {
    const ask = out.human?.ask;
    if (!ask || left) return false;
    const again = seen.has(ask);
    seen.add(ask);
    const commands = (out.commands ?? []).map((c) => c.run);

    if (ask === "owner-email") {
      person.say("\nYour email address is your sign-in name on your own server. It is not sent to us.");
      for (let i = 0; i < 3; i++) {
        const email = await person.ask("Your email address: ");
        if (!email) break;
        if (isEmail(email)) return o.setEmail(email), true;
        person.say("That does not look like an email address.");
      }
      return false;
    }

    if (ask === "install-parachute") {
      if (again) {
        person.say("\nThe install ended, but Parachute is still not there. What it printed above may say why.");
        return false;
      }
      person.say(
        [
          "",
          "Prism keeps your notes in Parachute, a separate, open-source program that runs on this",
          "Mac. It is not installed yet. This would install, for your user only and without sudo:",
          "",
          "  bun, which runs Parachute: the newest version, from bun.sh",
          `  Parachute: @openparachute/hub ${o.versions.hub} and @openparachute/vault ${o.versions.vault}, from npm`,
          "",
          "Both go in the folder .bun in your home folder. The commands:",
          "",
          ...commands.map((c) => `  ${c}`),
          "",
        ].join("\n"),
      );
      const a = await person.ask("Install it now? [y/N] ");
      if (!yes(a)) {
        left = a === null;
        person.say("Nothing was installed.");
        return false;
      }
      for (const c of commands) {
        person.say("");
        if ((await person.run(c)) !== 0) {
          person.say("\nThat did not work; what it printed above may say why. Is this Mac online?");
          return false;
        }
      }
      person.say("");
      return true;
    }

    if (ask === "admin-password") {
      if (again) {
        const a = await person.ask("\nThe password is not set yet. Try again? [y/N] ");
        if (!yes(a)) {
          left = a === null;
          return false;
        }
      } else {
        person.say(
          [
            "",
            "Parachute needs an admin password of its own. Its own program asks for it now: type a new",
            'password twice, then answer y when it asks whether to create the admin "owner". Prism does',
            "not see or keep the password, so write it down where you keep your passwords.",
            "",
          ].join("\n"),
        );
      }
      for (const c of commands) if ((await person.run(c)) === 0) person.say("\nStarting Parachute. This can take a minute.");
      return true;
    }

    // sign-in
    if (!again) person.say(`\n${out.human?.next ?? ""}`);
    const a = await person.ask(
      again
        ? "You have no password yet. Press Return to check again, or type new for a new page, or later: "
        : "Press Return here when you have signed in: ",
    );
    if (a === null || /^l(ater)?$/i.test(a)) return false;
    if (/^n(ew)?$/i.test(a)) {
      o.newSignin();
      seen.delete(ask);
    }
    return true;
  };
}

/** The steps in the guided setup's words (those after `owner` are in the summary instead). */
export const GUIDED_TITLES: Record<string, string> = {
  machine: "This Mac can run Prism",
  install: "Prism is installed",
  vault: "Parachute is running",
  secrets: "Your server has its own keys",
  "vault-token": "Prism can use Parachute",
  schemas: "Parachute knows Prism's kinds of notes",
  server: "Your server is running",
  owner: "You have a password",
};

/** Where each app comes from (the same links as site/download/index.html). */
export const APP_LINKS: Record<string, { what: string; mac?: string; iphone?: string }> = {
  prism: { what: "your workspace", mac: "https://github.com/omniharmonic/prism/releases/latest/download/Prism-Client.dmg", iphone: "https://testflight.apple.com/join/nY74zHwC" },
  comms: { what: "your messages in one app", mac: "https://github.com/omniharmonic/comms-oss/releases/latest/download/Comms.dmg", iphone: "https://testflight.apple.com/join/vVw4K48q" },
  omni: { what: "your personal agent", mac: "https://github.com/omniharmonic/omni-oss/releases/latest/download/Omni.dmg", iphone: "https://testflight.apple.com/join/BXNUvYJd" },
  minutes: { what: "meeting notes", mac: "https://github.com/omniharmonic/minutes-releases/releases/latest/download/Minutes.zip", iphone: "https://testflight.apple.com/join/jWJ68SJV" },
};
export const APP_NAMES: Record<AppId, string> = { prism: "Prism", comms: "Comms", omni: "Omni", minutes: "Minutes" };
export const DOWNLOAD_PAGE = "https://prism.pub/download/";

export interface GuidedEnd {
  /** The step the run stopped at (blocking), if any. */
  stopped: { title: string; failed: boolean; human?: ForReader; next?: string; commands?: Array<{ run: string }> } | null;
  /** The owner step, when it still waits. */
  owner?: { human?: ForReader; next?: string };
  apps?: AppStatus[];
  /** The apps the person chose; none = all of them are listed. */
  chosen?: readonly AppId[];
  address: string;
  macClientUrl?: string;
  /** `"<prefix>/bin/prism" <words>`, ready to paste. */
  command(words: string): string;
}

/** What the guided setup says at the end. */
export function guidedEnd(e: GuidedEnd): string {
  if (e.stopped) {
    // A step that was asked about has explained itself already.
    const why = e.stopped.human?.ask ? [] : [e.stopped.human?.next ?? e.stopped.next ?? "", ...(e.stopped.commands ?? []).map((c) => `  ${c.run}`), ""];
    return [
      "",
      ...why,
      "The setup is not finished. Nothing is lost: this goes on where it stopped.",
      "",
      `  ${e.command("setup")}`,
      ...(e.stopped.failed ? ["", `What the server wrote: ${e.command("logs")}`] : []),
    ].join("\n");
  }
  const prismReady = e.apps?.find((a) => a.app === "prism")?.ready === true;
  const head =
    e.owner || !prismReady
      ? [`Your Prism Server is installed: ${e.address}`, "Still to do: sign in and choose a password. This opens the sign-in page:", "", `  ${e.command("signin")}`]
      : [`Your Prism Server is ready: ${e.address}`];
  if (e.chosen?.length) return ["", ...head, ...chosenSteps(e, e.chosen)].join("\n");
  const apps = (e.apps ?? []).flatMap((a) => {
    const l = APP_LINKS[a.app];
    const mac = a.app === "prism" ? e.macClientUrl ?? l?.mac : l?.mac;
    return [
      "",
      `  ${a.name}${l ? `, ${l.what}` : ""}`,
      ...(a.app === "prism" ? [`    Browser: ${e.address}`] : a.ready && a.app !== "minutes" ? [] : [`    ${a.says[0]!.toUpperCase()}${a.says.slice(1)}`]),
      ...(mac ? [`    Mac:     ${mac}`] : []),
      ...(l?.iphone ? [`    iPhone:  ${l.iphone}`] : []),
    ];
  });
  return [
    "",
    ...head,
    ...(apps.length ? ["", "The apps: install the ones you want, in any order.", ...apps] : []),
    ...(e.address.startsWith("https://") ? [] : ["", "A phone needs an https address for your server. This sets one up with Tailscale:", "", `  ${e.command("reach tailscale")}`]),
    "",
    "Optional, whenever you like: mail, calendar and messages, in Prism under Workspace settings",
    `→ Connections. What each app needs: ${DOWNLOAD_PAGE}`,
  ].join("\n");
}

/** Only what the chosen apps still need, numbered in the order that works. */
function chosenSteps(e: GuidedEnd, chosen: readonly AppId[]): string[] {
  const status = (id: AppId) => e.apps?.find((a) => a.app === id);
  const waiting = chosen.filter((id) => id === "prism" || id === "minutes" || !status(id)?.ready);
  const ready = chosen.filter((id) => !waiting.includes(id));
  const more = APP_IDS.filter((id) => !chosen.includes(id));
  const steps: string[][] = [];
  const comms = status("comms");
  if (waiting.includes("comms") && !(comms && onlyNeedsApp(comms))) {
    steps.push(
      /messaging is off/.test(comms?.says ?? "")
        ? ["Turn messaging on (it only reads; sending stays off):", `  ${e.command("config set COMMS_ENABLED=true")}`]
        : ["Connect your messages, for Comms", `Open ${e.address} in your browser on this Mac, then Workspace settings → Connections.`, 'Or ask Claude Code to "set up Comms".'],
    );
  }
  const omni = status("omni");
  if (waiting.includes("omni") && omni && !onlyNeedsApp(omni)) steps.push(["Give Omni its agent", `Omni ${omni.says}`, ...(omni.next ? [`${omni.next[0]!.toUpperCase()}${omni.next.slice(1)}.`] : [])]);
  if (!e.address.startsWith("https://") && chosen.some((id) => id !== "minutes")) {
    steps.push(["Only for an iPhone or another Mac: give your server an https address, with Tailscale", `  ${e.command("reach tailscale")}`]);
  }
  for (const id of waiting) {
    const l = APP_LINKS[id]!;
    const mac = id === "prism" ? e.macClientUrl ?? l.mac : l.mac;
    steps.push([
      id === "minutes" ? "Install Minutes. It works on its own" : `Install ${APP_NAMES[id]}, and sign in to ${e.address}`,
      ...(id === "prism" ? [`Browser: ${e.address}`] : []),
      `Mac:     ${mac}`,
      `iPhone:  ${l.iphone}`,
      ...(id === "comms" || id === "omni" ? ["It needs macOS 26 or iOS 26."] : []),
    ]);
  }
  return [
    ...(ready.length ? ["", `Ready to use: ${ready.map((id) => APP_NAMES[id]).join(", ")}.`] : []),
    ...(steps.length ? ["", `What is left for ${chosen.map((id) => APP_NAMES[id]).join(", ")}, in this order:`] : []),
    ...steps.flatMap(([title, ...rest], i) => ["", `  ${i + 1}. ${title}`, ...rest.map((r) => `     ${r}`)]),
    ...(more.length ? ["", `To add another app later (${more.join(", ")}), run this with its name:`, "", `  ${e.command(`setup --for ${more[0]}`)}`] : []),
  ];
}
