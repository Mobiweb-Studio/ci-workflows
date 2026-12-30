import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { jobs } from "./workflow-jobs";

const root = join(__dirname, "..", "..");
const workflow = readFileSync(
  join(root, ".github", "workflows", "device-checks.yml"),
  "utf8",
);

const blocks = jobs(workflow);

describe("device-checks.yml", () => {
  it("replaces the two workflows it was merged from", () => {
    for (const old of ["maestro-android.yml", "qa-agent.yml"]) {
      expect(existsSync(join(root, ".github", "workflows", old))).toBe(false);
    }
  });

  it("has the eight jobs, with the check names unchanged and jira-evidence last", () => {
    expect(Object.keys(blocks)).toEqual([
      "changes",
      "gate",
      "apk",
      "maestro-android",
      "maestro-ios",
      "ios-app-link",
      "qa-agent",
      "jira-evidence",
    ]);
  });

  it("is only called, and refuses an event that gives fork code the secrets", () => {
    const triggers = workflow.slice(
      workflow.indexOf("\non:\n"),
      workflow.indexOf("\njobs:\n"),
    );
    expect(triggers).toContain("  workflow_call:");
    expect(triggers).not.toMatch(/\n {2}(pull_request|push|workflow_dispatch):/);
    expect(workflow).not.toMatch(/^ *pull_request_target:/m);
    expect(workflow).not.toMatch(/^ *workflow_run:/m);
    // The first job stops any event but pull_request, so a project that changes its trigger cannot hand fork code the token.
    const guard = blocks.changes.indexOf('"$EVENT_NAME" != "pull_request"');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(blocks.changes.indexOf("actions/checkout@v7"));
  });

  it("leaves the concurrency group to the caller", () => {
    expect(workflow).not.toContain("concurrency:");
  });

  it("takes the runners as inputs and hard-codes none: the device jobs on runner, the light ones on light-runner", () => {
    const light = ["changes", "gate", "ios-app-link", "jira-evidence"];
    for (const [name, text] of Object.entries(blocks)) {
      if (name === "maestro-ios") continue;
      const input = light.includes(name) ? "light-runner" : "runner";
      expect(text).toMatch(new RegExp(`^ {4}runs-on: \\$\\{\\{ inputs\\.${input} \\}\\}$`, "m"));
    }
    expect(workflow).toMatch(/light-runner:\n {8}type: string\n {8}default: ubuntu-latest\n/);
    expect(workflow).toMatch(/ {6}runner:\n {8}type: string\n {8}default: ubuntu-latest\n/);
    expect(workflow).not.toMatch(/blacksmith/i);
  });

  it("reads no repository variable and refers to no local action", () => {
    const code = workflow.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
    expect(code).not.toMatch(/\bvars\./);
    expect(code).not.toContain("./.github/actions");
  });

  it("has no EAS path left", () => {
    expect(workflow).not.toMatch(/\beas\b|EXPO_TOKEN|DEVICE_BUILD_SOURCE/i);
  });

  it("gives the QA environment to the QA job alone", () => {
    for (const [name, text] of Object.entries(blocks)) {
      expect(/^ {4}environment: qa-agent$/m.test(text)).toBe(
        name === "qa-agent",
      );
    }
  });

  it("lets a project that declined a device check switch it off, and runs both by default", () => {
    expect(workflow).toMatch(/maestro:\n {8}type: boolean\n {8}default: true\n/);
    expect(workflow).toMatch(/qa-agent:\n {8}type: boolean\n {8}default: true\n/);
    expect(blocks.changes).toContain(
      "run_maestro: ${{ steps.maestro.outputs.run == 'true' && inputs.maestro }}",
    );
    expect(blocks.changes).toContain(
      "run_qa: ${{ steps.qa.outputs.run == 'true' && inputs.qa-agent }}",
    );
  });

  it("asks the gate once for each check", () => {
    expect(blocks.changes).toMatch(/check: maestro/);
    expect(blocks.changes).toMatch(/check: qa/);
  });

  it("waits in a gate job for the four checks before it, and for nothing else", () => {
    expect(blocks.gate).toMatch(/^ {4}needs: changes$/m);
    expect(blocks.gate).toMatch(
      /permissions:\n {6}contents: read\n {6}checks: read/,
    );
    const checkout = blocks.gate.indexOf("actions/checkout@v7");
    const wait = blocks.gate.indexOf("ci-workflows/actions/wait-for-checks@");
    expect(checkout).toBeGreaterThan(-1);
    expect(wait).toBeGreaterThan(checkout);
    // The names come from an input, whose default is what the shared ci and docs-check workflows report
    // when their caller jobs are named ci and docs-check.
    expect(blocks.gate).toContain("checks: ${{ inputs.earlier-checks }}");
    const names = /earlier-checks:\n {8}type: string\n {8}default: \|\n((?: {10}.+\n)+)/.exec(
      workflow,
    );
    expect(
      names?.[1]
        .split("\n")
        .map((n) => n.trim())
        .filter(Boolean),
    ).toEqual([
      "ci / commits",
      "docs-check / docs-check",
      "ci / secret-scan",
      "ci / checks",
    ]);
    expect(blocks.gate).toContain("github-token: ${{ github.token }}");
    expect(blocks.gate).not.toMatch(/secrets\./);
  });

  it("runs the gate only when a device check runs, as the apk job does", () => {
    const condition =
      "if: ${{ needs.changes.outputs.run_maestro == 'true' || needs.changes.outputs.run_qa == 'true' }}";
    expect(blocks.gate).toContain(condition);
    expect(blocks.apk).toContain(condition);
  });

  it("starts the apk job only after the gate passed", () => {
    expect(blocks.apk).toMatch(/^ {4}needs: \[changes, gate\]$/m);
    expect(blocks.apk).not.toContain("!cancelled()");
  });

  it("makes the one APK with the device-apk action and holds no secret but the optional npm token", () => {
    expect(blocks.apk).toContain("ci-workflows/actions/device-apk@");
    // Through the Actions cache, keyed by the run: a full artifact storage quota does not block it.
    expect(blocks.apk).toMatch(
      /actions\/cache\/save@v6\s+with:\s+path: android\/app\/build\/outputs\/apk\/release\/app-release\.apk\n\s+key: device-apk-\$\{\{ github\.run_id \}\}\n/,
    );
    expect(blocks.apk).not.toContain("upload-artifact");
    expect(blocks.apk.match(/secrets\.[A-Z_]+/g)).toEqual(["secrets.NPM_AUTH_TOKEN"]);
    expect(blocks.apk).not.toMatch(/^ {4}environment:/m);
  });

  it.each(["maestro-android", "qa-agent"])(
    "%s still runs when the gate or the apk job fails, and then fails on its own",
    (name) => {
      const text = blocks[name];
      expect(text).toMatch(/needs: \[changes, gate, apk\]/);
      expect(text).toMatch(/^ {4}if: \$\{\{ !cancelled\(\) && /m);
      // The guard is the first step after the checkout and reads the gate's and the apk job's results.
      const guard = text.indexOf(
        "needs.gate.result != 'success' || needs.apk.result != 'success'",
      );
      expect(guard).toBeGreaterThan(-1);
      expect(text.indexOf("actions/checkout@v7")).toBeLessThan(guard);
      expect(guard).toBeLessThan(text.indexOf("actions/cache/restore"));
      expect(text).toContain("exit 1");
    },
  );

  it.each(["maestro-android", "qa-agent"])(
    "%s installs the shared APK from the build output path",
    (name) => {
      const text = blocks[name];
      expect(text).toMatch(
        /actions\/cache\/restore@v6\s+with:\s+path: android\/app\/build\/outputs\/apk\/release\/app-release\.apk\n\s+key: device-apk-\$\{\{ github\.run_id \}\}\n\s+fail-on-cache-miss: true\n/,
      );
      expect(text).toContain("ci-workflows/actions/device-check-env@");
      expect(text).not.toContain("build-android-apk");
      expect(text).toContain(
        "adb install android/app/build/outputs/apk/release/app-release.apk",
      );
    },
  );

  it.each([
    ["qa-agent", "qa-agent"],
    ["qa-agent", "qa-report"],
  ])("%s keeps its %s upload for 15 days", (job, artifact) => {
    expect(blocks[job]).toMatch(
      new RegExp(`name: ${artifact}\\n[\\s\\S]*?retention-days: 15\\n`),
    );
    expect(blocks[job]).not.toMatch(/retention-days: (?!15\n)/);
  });

  it("maestro-android keeps its report for android-retention-days, 5 by default", () => {
    expect(workflow).toMatch(/\n      android-retention-days:\n        type: number\n        default: 5\n/);
    expect(blocks["maestro-android"]).toMatch(
      /name: maestro-android\n[\s\S]*?retention-days: \$\{\{ inputs\.android-retention-days \}\}\n/,
    );
  });

  it.each(["maestro-android", "qa-agent", "qa-report"])(
    "replaces the %s artifact of an earlier attempt when a failed job is re-run",
    (artifact) => {
      const start = workflow.indexOf(`name: ${artifact}\n`);
      expect(start).toBeGreaterThan(-1);
      const step = workflow.slice(
        start,
        workflow.indexOf("\n      - name:", start),
      );
      expect(step).toContain("overwrite: true");
    },
  );

  it("never fails a check on an upload: the reports are evidence, and the storage quota can be full", () => {
    const uploads = workflow.split("uses: actions/upload-artifact@v7\n").slice(1);
    expect(uploads).toHaveLength(5);
    for (const rest of uploads) {
      expect(rest.slice(0, rest.indexOf("with:"))).toContain("continue-on-error: true\n");
    }
  });

  it("uses one major of upload-artifact", () => {
    const versions = workflow.match(/actions\/upload-artifact@v\d+/g) ?? [];
    expect(versions).toHaveLength(5);
    expect(new Set(versions)).toEqual(new Set(["actions/upload-artifact@v7"]));
  });

  it("uploads qa-report.json and qa-status.txt as qa-report after the report step", () => {
    const text = blocks["qa-agent"];
    const report = text.indexOf("- name: Write the report");
    const upload = text.indexOf("name: qa-report\n");
    expect(report).toBeGreaterThan(-1);
    expect(upload).toBeGreaterThan(report);
    const step = text.slice(text.lastIndexOf("- name:", upload), upload);
    expect(step).toContain("if: ${{ !cancelled() }}");
    expect(text.slice(upload)).toMatch(
      /path: \|\n\s+qa-report\.json\n\s+qa-status\.txt\n/,
    );
  });

  describe("maestro-ios", () => {
    const text = blocks["maestro-ios"];

    it("is off unless the caller names an iOS runner, and runs on that runner alone", () => {
      expect(workflow).toMatch(/ios-runner:\n {8}type: string\n {8}default: ""\n/);
      expect(text).toContain("inputs.ios-runner != ''");
      expect(text).toContain(
        "runs-on: ${{ startsWith(inputs.ios-runner, '[') && fromJSON(inputs.ios-runner) || inputs.ios-runner }}",
      );
    });

    it("runs when Maestro runs, after the gate, and fails on its own when the gate did not pass", () => {
      expect(text).toMatch(/^ {4}needs: \[changes, gate\]$/m);
      expect(text).toMatch(/^ {4}if: \$\{\{ !cancelled\(\) && /m);
      expect(text).toContain("needs.changes.outputs.run_maestro == 'true'");
      const guard = text.indexOf("if: ${{ needs.gate.result != 'success' }}");
      expect(guard).toBeGreaterThan(-1);
      expect(guard).toBeLessThan(text.indexOf("device-ios-app@"));
    });

    // MAESTRO_ENV holds only the flows' test values (test accounts on a dev backend), and maestro-env.sh redacts them
    // from Maestro's output, so none stays on the shared Mac's disk.
    it("keeps fork code and every secret but the optional npm token and the flows' variables off the runner, which can be a shared Mac", () => {
      expect(text).toContain(
        "github.event.pull_request.head.repo.full_name == github.repository",
      );
      expect([...new Set(text.match(/secrets\.[A-Z_]+/g))]).toEqual(["secrets.NPM_AUTH_TOKEN", "secrets.MAESTRO_ENV"]);
      expect(text).not.toMatch(/^ {4}environment:/m);
    });

    it("gets the app itself, repacked by fingerprint or built, for the app environment's iOS bundle id", () => {
      expect(text).not.toContain("actions/device-apk@");
      expect(text).toMatch(/device-check-env@main\n\s+with:\n\s+reference-vendor: .+\n\s+app-env: \$\{\{ inputs\.app-env \}\}\n\s+platform: ios\n/);
      expect(text).toContain("ci-workflows/actions/device-ios-app@");
      expect(text).toContain("app-source: ${{ steps.app.outputs.source }}");
    });

    it("runs the flows on a simulator of its own and deletes it whatever happened", () => {
      expect(text).toContain("MAESTRO_PLATFORM: ios");
      expect(text).toContain('ios-simulator.sh" create "$APP_PATH"');
      expect(text).toContain('scripts/ci/run-maestro.sh"');
      const last = text.slice(text.lastIndexOf("- name:"));
      expect(last).toContain("if: always()");
      expect(last).toContain('ios-simulator.sh" delete');
    });

    it("keeps its report for ios-retention-days (3 by default) and the simulator app for 7, also when a flow failed", () => {
      expect(workflow).toMatch(/\n      ios-retention-days:\n        type: number\n        default: 3\n/);
      expect(text).toMatch(/name: maestro-ios\n[\s\S]*?retention-days: \$\{\{ inputs\.ios-retention-days \}\}\n/);
      expect(text).toMatch(/name: ios-simulator-app\n[\s\S]*?retention-days: 7\n/);
      expect(text.match(/if: \$\{\{ !cancelled\(\) && steps\.app\.outputs\.app-path != '' \}\}/g)).toHaveLength(2);
    });
  });

  describe("ios-app-link", () => {
    const text = blocks["ios-app-link"];

    it("comments the simulator app's link from the light runner, never from the iOS one", () => {
      expect(text).toMatch(/^ {4}needs: maestro-ios$/m);
      expect(text).toContain("if: ${{ !cancelled() && needs.maestro-ios.outputs.app-url != '' }}");
      expect(text).toMatch(/^ {4}runs-on: \$\{\{ inputs\.light-runner \}\}$/m);
      expect(blocks["maestro-ios"]).not.toContain("pull-requests: write");
      expect(blocks["maestro-ios"]).not.toContain("github.token");
    });

    it("keeps one comment up to date by its marker, with the token and nothing else", () => {
      expect(text).toMatch(/permissions:\n {6}contents: read\n {6}pull-requests: write\n/);
      expect(text).toContain('upsert-pr-comment.sh" ios-simulator-app "$PR_NUMBER" ios-app-comment.md');
      expect(text).toContain("APP_URL: ${{ needs.maestro-ios.outputs.app-url }}");
      expect(text).not.toMatch(/secrets\./);
    });
  });

  it("keeps the QA agent to PRs from this repository", () => {
    expect(blocks["qa-agent"]).toContain(
      "github.event.pull_request.head.repo.full_name == github.repository",
    );
  });

  describe("jira-evidence", () => {
    const text = blocks["jira-evidence"] ?? "";

    it("needs the gate, the apk job and both device jobs", () => {
      expect(text).toMatch(
        /^ {4}needs: \[changes, gate, apk, maestro-android, maestro-ios, qa-agent\]$/m,
      );
    });

    it("starts with !cancelled(), runs only when opted in, a device check ran and the PR is from this repository", () => {
      expect(text).toContain(
        "if: ${{ !cancelled() && inputs.jira-evidence && (needs.changes.outputs.run_maestro == 'true' || needs.changes.outputs.run_qa == 'true') && github.event.pull_request.head.repo.full_name == github.repository }}",
      );
    });

    it("uses the jira-evidence environment and reads only", () => {
      expect(text).toMatch(/^ {4}environment: jira-evidence$/m);
      expect(text).toMatch(/^ {4}permissions:\n {6}contents: read\n(?! {6})/m);
    });

    it("downloads the three artifacts of this run into one folder each, tolerating a missing one", () => {
      for (const name of ["qa-agent", "qa-report", "maestro-android", "maestro-ios"]) {
        expect(text).toMatch(
          new RegExp(
            `continue-on-error: true\\n\\s+with:\\n\\s+name: ${name}\\n\\s+path: evidence/${name}\\n`,
          ),
        );
      }
    });

    it("runs the poster in run mode with the job results, the branch and the run link", () => {
      expect(text).toContain('node "$CI_WORKFLOWS_DIR/scripts/ci/jira-evidence.mjs" run');
      for (const line of [
        "MAESTRO_RESULT: ${{ needs.maestro-android.result }}",
        "MAESTRO_IOS_RESULT: ${{ needs.maestro-ios.result }}",
        "GATE_RESULT: ${{ needs.gate.result }}",
        "APK_RESULT: ${{ needs.apk.result }}",
        "BRANCH: ${{ github.head_ref }}",
        "PR_URL: ${{ github.event.pull_request.html_url }}",
        "RUN_URL: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}",
        "EVIDENCE_DIR: evidence",
        "JIRA_API_TOKEN: ${{ secrets.JIRA_API_TOKEN }}",
      ]) {
        expect(text).toContain(line);
      }
    });

    it("gives the Jira token and the Microsoft secrets to the poster step alone", () => {
      const poster = text.slice(text.lastIndexOf("- name:"));
      const secrets = ["JIRA_API_TOKEN", "MS_TENANT_ID", "MS_CLIENT_ID", "MS_CLIENT_SECRET"];
      expect(text.match(/secrets\./g)).toHaveLength(secrets.length);
      for (const secret of secrets) {
        expect(poster).toContain(`${secret}: \${{ secrets.${secret} }}`);
      }
    });

    it("takes the evidence storage and the OneDrive library as optional inputs whose default keeps Jira attachments", () => {
      expect(workflow).toMatch(
        /\n {6}jira-evidence-storage:\n {8}type: string\n {8}default: jira\n/,
      );
      for (const input of ["onedrive-drive-id", "onedrive-folder"]) {
        expect(workflow).toMatch(
          new RegExp(`\\n {6}${input}:\\n {8}type: string\\n {8}default: ""\\n`),
        );
      }
      for (const secret of ["MS_TENANT_ID", "MS_CLIENT_ID", "MS_CLIENT_SECRET"]) {
        expect(workflow).toMatch(
          new RegExp(`\\n {6}${secret}:\\n {8}required: false\\n`),
        );
      }
      const poster = text.slice(text.lastIndexOf("- name:"));
      for (const line of [
        "JIRA_EVIDENCE_STORAGE: ${{ inputs.jira-evidence-storage }}",
        "MS_DRIVE_ID: ${{ inputs.onedrive-drive-id }}",
        "ONEDRIVE_FOLDER: ${{ inputs.onedrive-folder }}",
        "PR_NUMBER: ${{ github.event.pull_request.number }}",
      "RUN_ID: ${{ github.run_id }}",
      "RUN_ATTEMPT: ${{ github.run_attempt }}",
      ]) {
        expect(poster).toContain(line);
      }
    });

    it("takes the evidence target and QA label as optional inputs whose defaults keep the branch's ticket", () => {
      expect(workflow).toMatch(
        /\n {6}jira-evidence-target:\n {8}type: string\n {8}default: branch-ticket\n/,
      );
      expect(workflow).toMatch(
        /\n {6}jira-qa-label:\n {8}type: string\n {8}default: qa\n/,
      );
      const poster = text.slice(text.lastIndexOf("- name:"));
      expect(poster).toContain(
        "JIRA_EVIDENCE_TARGET: ${{ inputs.jira-evidence-target }}",
      );
      expect(poster).toContain("JIRA_QA_LABEL: ${{ inputs.jira-qa-label }}");
      expect(poster).not.toContain("continue-on-error");
    });
  });
});
