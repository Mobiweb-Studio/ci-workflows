import { spawn, spawnSync, ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(__dirname, "..", "..");
const script = join(__dirname, "android-leftovers.sh");

// Real processes stand in for the leftovers, named so that only this test's ones match: a run-maestro.sh and a
// "Maestro CLI" under a fake runner's work folder, an emulator of a random AVD name, and the same kinds under
// another runner's folder, which must survive. No real emulator or Maestro is ever matched.
describe("android-leftovers.sh", () => {
  let dir: string;
  let children: ChildProcess[];
  let avd: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "android-leftovers-"));
    children = [];
    avd = `leftover-test-${process.pid}-${Date.now()}`;
    for (const runner of ["android", "ios"]) {
      mkdirSync(join(dir, runner, "_work", "_temp"), { recursive: true });
      mkdirSync(join(dir, runner, "_work", "_actions", "scripts", "ci"), { recursive: true });
      writeFileSync(join(dir, runner, "_work", "_actions", "scripts", "ci", "run-maestro.sh"), "sleep 60\n");
    }
    mkdirSync(join(dir, "home", ".maestro"), { recursive: true });
    writeFileSync(join(dir, "qemu-system-aarch64-headless"), "#!/bin/sh\nsleep 60\n");
    chmodSync(join(dir, "qemu-system-aarch64-headless"), 0o755);
  });

  afterEach(() => {
    for (const child of children) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  const start = (command: string, args: string[]) => {
    const child = spawn(command, args, { stdio: "ignore" });
    children.push(child);
    return child;
  };

  const alive = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

  const env = () => ({
    ...process.env,
    HOME: join(dir, "home"),
    RUNNER_TEMP: join(dir, "android", "_work", "_temp"),
    ANDROID_AVD_NAME: avd,
  });

  const run = () => spawnSync("bash", [script], { encoding: "utf8", env: env() });

  // Async, so this process keeps reaping its stopped children: on a runner a leftover's parent is long gone and
  // launchd or init reaps it, but here a stopped child would stay a zombie that `kill -0` still finds.
  const runAsync = () =>
    new Promise<{ status: number | null; stdout: string }>((resolve) => {
      const child = spawn("bash", [script], { env: env() });
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.on("close", (status) => resolve({ status, stdout }));
    });

  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

  it("stops this runner's leftover Maestro loops, CLIs and emulators, and keeps the rest", async () => {
    const loop = start("bash", [join(dir, "android", "_work", "_actions", "scripts", "ci", "run-maestro.sh")]);
    const cli = start("bash", ["-c", "sleep 60; true", `${join(dir, "android", "_work", "_temp")}/maestro-cli`, "maestro.cli.AppKt"]);
    const emulator = start(join(dir, "qemu-system-aarch64-headless"), ["-port", "5554", "-avd", avd, "-no-window"]);
    const otherLoop = start("bash", [join(dir, "ios", "_work", "_actions", "scripts", "ci", "run-maestro.sh")]);
    const otherEmulator = start(join(dir, "qemu-system-aarch64-headless"), ["-avd", `${avd}-other`]);
    await settle();

    const result = await runAsync();
    await settle();

    expect(result.status).toBe(0);
    expect(alive(loop)).toBe(false);
    expect(alive(cli)).toBe(false);
    expect(alive(emulator)).toBe(false);
    expect(alive(otherLoop)).toBe(true);
    expect(alive(otherEmulator)).toBe(true);
    expect(result.stdout).toContain("Stopping Maestro runs left by an earlier job");
  });

  it("removes the Android session lines and keeps the iOS ones", () => {
    const sessions = join(dir, "home", ".maestro", "sessions");
    writeFileSync(sessions, "ANDROID_emulator-5554_a=1797873652637\nIOS_ABC_b=1797873652000\nANDROID_emulator-5556_c=1\n");

    const result = run();

    expect(result.status).toBe(0);
    expect(readFileSync(sessions, "utf8")).toBe("IOS_ABC_b=1797873652000\n");
    expect(result.stdout).toContain("ANDROID_emulator-5554_a");
  });

  it("leaves an empty file when only Android lines were there, and does nothing without the file", () => {
    const sessions = join(dir, "home", ".maestro", "sessions");
    expect(run().status).toBe(0);
    expect(existsSync(sessions)).toBe(false);

    writeFileSync(sessions, "ANDROID_emulator-5554_a=1\n");
    expect(run().status).toBe(0);
    expect(readFileSync(sessions, "utf8")).toBe("");
  });

  it.each(["device-checks.yml", "android-regression.yml"])("%s runs it before each Android emulator", (name) => {
    const text = readFileSync(join(root, ".github", "workflows", name), "utf8");
    const emulators = text.split("uses: reactivecircus/android-emulator-runner@").length - 1;
    const cleanups = text.split('run: bash "$CI_WORKFLOWS_DIR/scripts/ci/android-leftovers.sh"').length - 1;
    expect(emulators).toBeGreaterThan(0);
    expect(cleanups).toBe(emulators);
  });
});
