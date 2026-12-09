// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const code = (file: string) => read(file).replace(/^\s*#.*$/gm, "").replace(/\s+#.*$/gm, "");

describe("testing instance deploy files", () => {
  it(".deploys.yml: testing owns the domain and its own loopback port in the testing range", () => {
    const manifest = code(".deploys.yml");
    // manage_repos treats the first entry as the default instance and rejects the testing branch there.
    const names = [...manifest.matchAll(/- name: (\S+)/g)].map((match) => match[1]);
    expect(names).toEqual(["main", "testing"]);
    expect(manifest).toMatch(/- name: main\n\s+branch: main\n\s+- name: testing/);
    expect(manifest).toMatch(/- name: testing\n\s+branch: testing\n\s+domain: opencalory\.pilarj\.cz\n\s+port: 21180\n/);
  });

  it("compose: loopback only, project-scoped volume, no production or external-service settings", () => {
    const compose = code("docker-compose.testing.yml");
    expect(compose).toContain('"127.0.0.1:${INSTANCE_PORT:?');
    expect(compose).toContain("- data:/app/data");
    expect(compose).toMatch(/^\s+LOCAL_ONLY: "true"$/m);
    expect(compose).toContain("container_name: ${INSTANCE_CONTAINER:?");
    expect(compose).not.toMatch(/external:|env_file|\.\/data|opencalory-web|container_name: opencalory\s*$/m);
    expect(compose).not.toMatch(/AI_|TURSO_AUTH|SYNC_ACCESS_KEY|SHORTCUT_API_KEY|TELEGRAM|SMTP|USDA|EDAMAM|FATSECRET/);
  });

  it("install.sh and update.sh are executable regular files (manage_repos refuses anything else)", () => {
    for (const file of ["install.sh", "update.sh"]) {
      expect(statSync(path.join(root, file)).mode & 0o111).not.toBe(0);
    }
  });

  it("update.sh refuses main and a foreign compose project before any docker call", () => {
    const run = (env: Record<string, string>) =>
      spawnSync("bash", [path.join(root, "update.sh")], {
        env: { ...process.env, PATH: "/usr/bin:/bin", INSTANCE_NAME: "", COMPOSE_PROJECT_NAME: "", INSTANCE_CONTAINER: "", INSTANCE_PORT: "", ...env }, // docker is not on PATH: reaching it would fail differently
        encoding: "utf8",
      });
    const main = run({ INSTANCE_NAME: "main", COMPOSE_PROJECT_NAME: "opencalory-main", INSTANCE_PORT: "1" });
    expect(main.status).toBe(1);
    expect(main.stderr).toContain("refusing to deploy instance 'main'");
    const wrongProject = run({ INSTANCE_NAME: "testing", COMPOSE_PROJECT_NAME: "opencalory", INSTANCE_PORT: "1" });
    expect(wrongProject.status).toBe(1);
    expect(wrongProject.stderr).toContain("must be exactly opencalory-testing");
    const wrongContainer = run({ INSTANCE_NAME: "testing", COMPOSE_PROJECT_NAME: "openCalory-testing", INSTANCE_CONTAINER: "opencalory-web", INSTANCE_PORT: "1" });
    expect(wrongContainer.status).toBe(1);
    expect(wrongContainer.stderr).toContain("must be exactly opencalory-web-testing");
    const noPort = run({ INSTANCE_NAME: "testing", COMPOSE_PROJECT_NAME: "openCalory-testing", INSTANCE_CONTAINER: "openCalory-web-testing" });
    expect(noPort.status).toBe(1);
    expect(noPort.stderr).toContain("INSTANCE_PORT");
  });

  it("scripts have valid bash syntax and contain no destructive docker commands", () => {
    for (const file of ["install.sh", "update.sh"]) {
      execFileSync("bash", ["-n", path.join(root, file)]);
      expect(code(file)).not.toMatch(/\b(prune|rm|down|volume|rmi)\b/);
    }
  });

  it(".env.testing.example carries only the Basic Auth keys and the public origin", () => {
    const keys = code(".env.testing.example")
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => line.split("=")[0]);
    expect(keys).toEqual(["BASIC_AUTH_USER", "BASIC_AUTH_PASSWORD", "OPENCALORY_PUBLIC_ORIGIN"]);
  });

  // manage_repos names things after the repo (openCalory): project openCalory-testing, container openCalory-web-testing.
  it("update.sh accepts the real dispatcher names and passes Compose a lowercase project", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "oc-bin-"));
    const log = path.join(bin, "calls.log");
    writeFileSync(path.join(bin, "docker"), `#!/bin/sh\necho "$INSTANCE_CONTAINER $@" >> "${log}"\n`);
    chmodSync(path.join(bin, "docker"), 0o755);
    for (const [project, container] of [["openCalory-testing", "openCalory-web-testing"], ["opencalory-testing", "opencalory-web-testing"]]) {
      const res = spawnSync("bash", [path.join(root, "update.sh")], {
        env: { NODE_ENV: "test", PATH: `${bin}:/usr/bin:/bin`, INGRESS_CTL: path.join(bin, "ingress.sh"), INSTANCE_NAME: "testing", COMPOSE_PROJECT_NAME: project, INSTANCE_CONTAINER: container, INSTANCE_PORT: "21180" },
        encoding: "utf8",
      });
      expect(res.status, res.stderr).toBe(0);
      const calls = readFileSync(log, "utf8");
      expect(calls).toContain(`${container} compose --project-name opencalory-testing`);
      expect(calls).not.toContain("openCalory-testing");
    }
  });

  it("install.sh registers opencalory.pilarj.cz for testing (a testing domain) and proxies to the dispatcher container", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "oc-bin-"));
    const log = path.join(bin, "proxy.log");
    writeFileSync(path.join(bin, "ingress.sh"), "#!/bin/sh\nexit 0\n"); // empty ingress: the hostname is free
    chmodSync(path.join(bin, "ingress.sh"), 0o755);
    for (const cmd of ["docker", "add-nginx-host"]) {
      writeFileSync(path.join(bin, cmd), `#!/bin/sh\n[ "${cmd}" = add-nginx-host ] && echo "$@" >> "${log}"\nexit 0\n`);
      chmodSync(path.join(bin, cmd), 0o755);
    }
    const run = (domain: string, foreign = "") =>
      spawnSync("bash", [path.join(root, "install.sh")], {
        env: { NODE_ENV: "test", PATH: `${bin}:/usr/bin:/bin`, INGRESS_CTL: path.join(bin, "ingress.sh"), INSTANCE_NAME: "testing", COMPOSE_PROJECT_NAME: "openCalory-testing", INSTANCE_CONTAINER: "openCalory-web-testing", INSTANCE_PORT: "21180", INSTANCE_DOMAIN: domain, INSTANCE_FOREIGN_DOMAINS: foreign },
        encoding: "utf8",
      });
    const testing = run("opencalory.pilarj.cz");
    expect(testing.status, testing.stderr).toBe(0);
    expect(testing.stderr).not.toContain("production origin");
    expect(readFileSync(log, "utf8")).toContain("-h opencalory.pilarj.cz -c openCalory-web-testing -p 3000");
    const held = run("opencalory.pilarj.cz", "opencalory.pilarj.cz");
    expect(held.status, held.stderr).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("install.sh leaves an ingress that points at another service untouched and fails closed", () => {
    const run = (listOutput: string, listExit = 0) => {
      const dir = mkdtempSync(path.join(tmpdir(), "oc-ingress-"));
      const log = path.join(dir, "proxy.log");
      writeFileSync(path.join(dir, "ingress.sh"), `#!/bin/sh\nprintf '%s\\n' "${listOutput}"\nexit ${listExit}\n`);
      for (const cmd of ["docker", "add-nginx-host"]) {
        writeFileSync(path.join(dir, cmd), `#!/bin/sh\n[ "${cmd}" = add-nginx-host ] && echo "$@" >> "${log}"\nexit 0\n`);
      }
      for (const cmd of ["docker", "add-nginx-host", "ingress.sh"]) chmodSync(path.join(dir, cmd), 0o755);
      const res = spawnSync("bash", [path.join(root, "install.sh")], {
        env: { NODE_ENV: "test", PATH: `${dir}:/usr/bin:/bin`, INGRESS_CTL: path.join(dir, "ingress.sh"), INSTANCE_NAME: "testing", COMPOSE_PROJECT_NAME: "openCalory-testing", INSTANCE_CONTAINER: "openCalory-web-testing", INSTANCE_PORT: "21180", INSTANCE_DOMAIN: "opencalory.pilarj.cz" },
        encoding: "utf8",
      });
      let registered = "";
      try { registered = readFileSync(log, "utf8"); } catch { /* never called */ }
      return { res, registered };
    };
    const legacy = run("opencalory.pilarj.cz http://127.0.0.1:21050");
    expect(legacy.res.status, legacy.res.stderr).toBe(0);
    expect(legacy.registered).toBe("");
    expect(legacy.res.stderr).toContain("already points at http://127.0.0.1:21050");
    const unreadable = run("", 1);
    expect(unreadable.res.status, unreadable.res.stderr).toBe(0);
    expect(unreadable.registered).toBe("");
    const free = run("other.pilarj.cz http://127.0.0.1:21001");
    expect(free.registered).toContain("-h opencalory.pilarj.cz");
    const own = run("opencalory.pilarj.cz http://127.0.0.1:21180");
    expect(own.registered).toContain("-h opencalory.pilarj.cz");
  });

  it("README cutover runbook covers browser-local data (IndexedDB, service worker) with export and verified restore", () => {
    const readme = read("README.md");
    expect(readme).toMatch(/IndexedDB[\s\S]*service-worker scope/);
    expect(readme).toMatch(/export[\s\S]*restore[\s\S]*verify/i);
  });

  it("install.sh and update.sh never delete or overwrite the instance data (only build and up -d)", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "oc-bin-"));
    const log = path.join(bin, "docker.log");
    writeFileSync(path.join(bin, "docker"), `#!/bin/sh\necho "$@" >> "${log}"\nexit 0\n`);
    writeFileSync(path.join(bin, "add-nginx-host"), "#!/bin/sh\nexit 0\n");
    writeFileSync(path.join(bin, "ingress.sh"), "#!/bin/sh\nexit 0\n");
    chmodSync(path.join(bin, "ingress.sh"), 0o755);
    chmodSync(path.join(bin, "docker"), 0o755);
    chmodSync(path.join(bin, "add-nginx-host"), 0o755);
    const result = spawnSync("bash", [path.join(root, "install.sh")], {
      env: { NODE_ENV: "test", PATH: `${bin}:/usr/bin:/bin`, INGRESS_CTL: path.join(bin, "ingress.sh"), INSTANCE_NAME: "testing", COMPOSE_PROJECT_NAME: "openCalory-testing", INSTANCE_CONTAINER: "openCalory-web-testing", INSTANCE_PORT: "21180", INSTANCE_DOMAIN: "opencalory.pilarj.cz" },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatch(/ build$/);
    expect(calls[1]).toMatch(/ up -d$/);
    expect(calls.join("\n")).not.toMatch(/\b(down|rm|volume|prune|rmi)\b|--force-recreate|--renew-anon-volumes|\s-v\b/);
  });

  it("docs say opencalory.pilarj.cz is a testing domain and the existing instance data must not be deleted", () => {
    for (const file of [".deploys.yml", "README.md"]) {
      expect(read(file)).toMatch(/testing domain/);
      expect(read(file)).toMatch(/must not be (deleted|wiped)[\s\S]*(overwritten)/);
      expect(read(file)).toContain("server-tools/pull/315");
    }
  });
});
